import { describe, expect, vi, test } from 'bun:test';
import { Buffer } from 'node:buffer';

import { withDeadline, withFakeTimers } from '@fokink/mud-test-support';

import type { ConnectionLayer } from '../../src/portal/connection-layer.ts';
import type { EventWrite } from '../../src/portal/event-write.ts';
import {
  EMPTY_BACKLOG,
  dropLines,
  eventFrames,
  framesOf,
  roomEvent,
  sendFailures,
  sessionEvent,
} from '../support/connection-layer.events.ts';
import type { FrameSource } from '../support/connection-layer.events.ts';
import { sessionHarness } from '../support/connection-layer.ts';
import {
  flushMicrotasks,
  sessionQueuesOf,
} from './connection-layer.events.support.ts';

function inHandWriteOf(layer: ConnectionLayer): EventWrite {
  const write = sessionQueuesOf(layer).get('s1')?.inHand?.write;
  if (write === undefined) {
    throw new Error('expected a Session event write in hand');
  }
  return write;
}

describe('ConnectionLayer server events', () => {
  test('writes an event frame to the target connection', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');

    h.deliver(roomEvent('req-1:0'));
    await flushMicrotasks();

    expect(framesOf(h.transport, 'c1')).toEqual([
      {
        kind: 'event',
        eventId: 'req-1:0',
        event: 'room.description',
        payload: { text: 'a cave' },
      },
    ]);
  });

  test('routes a session target to the connection that holds it', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind-1","method":"bind"}');

    h.deliver(sessionEvent('req-1:0', 'hi'));
    await flushMicrotasks();

    const frames = framesOf(h.transport, 'c1');
    expect(frames.at(-1)).toEqual({
      kind: 'event',
      eventId: 'req-1:0',
      event: 'room.description',
      payload: 'hi',
    });
  });

  test('a write in flight keeps the serial slot across a takeover and is not dropped', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');

    // E1 starts writing on c1 and its send stays pending: the frame is on the
    // wire, but the transport has not settled it.
    const write = h.transport.holdSends('c1');
    h.deliver(sessionEvent('req-1:0', 'first'));
    await write.entered;

    // c1 drops while E1 is writing, then c2 takes the Session over.
    await h.transport.disconnect('c1');
    h.transport.connect('c2');
    await h.transport.receive('c2', '{"id":"3","method":"bind"}');

    // E2 must not start: E1 has not settled, so its serial slot is still held.
    h.deliver(sessionEvent('req-2:0', 'second'));
    await flushMicrotasks();
    expect(eventFrames(h.transport, 'c2')).toEqual([]);

    write.release();
    await flushMicrotasks();
    await flushMicrotasks();

    // E1 was written, so it is not a drop; E2 follows it on the new holder.
    expect(dropLines(h.logs())).toEqual([]);
    expect(
      eventFrames(h.transport, 'c2').map((frame) => frame.payload),
    ).toEqual(['second']);
    expect(
      eventFrames(h.transport, 'c1').map((frame) => frame.payload),
    ).toEqual(['first']);
  });

  test('a failed write is a transport failure, not a drop, and releases the slot', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');

    const write = h.transport.holdSends('c1');
    h.deliver(sessionEvent('req-1:0', 'first'));
    await write.entered;
    await h.transport.disconnect('c1');

    // The socket breaks while the write is in flight. The disconnect must not
    // have released the slot, so the failure is what ends E1.
    write.fail(new Error('socket closed mid-write'));
    await flushMicrotasks();
    await flushMicrotasks();

    const failures = sendFailures(h.logs());
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      eventId: 'req-1:0',
      connectionId: 'c1',
      stage: 'send',
      reason: 'socket closed mid-write',
    });
    expect(dropLines(h.logs())).toEqual([]);

    // The slot is free again, so a later event reaches the new holder.
    h.transport.connect('c2');
    await h.transport.receive('c2', '{"id":"3","method":"bind"}');
    h.deliver(sessionEvent('req-2:0', 'second'));
    await flushMicrotasks();

    expect(
      eventFrames(h.transport, 'c2').map((frame) => frame.payload),
    ).toEqual(['second']);
  });

  test('a timed-out write keeps its Session slot until late settlement', async () => {
    await withFakeTimers(async () => {
      const h = sessionHarness({ eventSendTimeoutMs: 10 });
      await h.layer.start();
      h.transport.connect('c1');
      await h.transport.receive('c1', '{"id":"1","method":"bind"}');

      const write = h.transport.holdSends('c1');
      h.deliver(sessionEvent('req-1:0', 'stuck'));
      await write.entered;
      vi.advanceTimersByTime(10);
      await flushMicrotasks();

      const failures = sendFailures(h.logs());
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        eventId: 'req-1:0',
        connectionId: 'c1',
        stage: 'send',
        reason: expect.stringContaining('did not settle'),
      });

      h.deliver(sessionEvent('req-2:0', 'next'));
      await flushMicrotasks();
      expect(
        eventFrames(h.transport, 'c1').map((frame) => frame.payload),
      ).toEqual(['stuck']);
      write.release();
      await flushMicrotasks();
      expect(
        eventFrames(h.transport, 'c1').map((frame) => frame.payload),
      ).toEqual(['stuck', 'next']);
    });
  });
});

/** Correlates the frames written to one connection: reply id or event id. */
function frameLabels(source: FrameSource, connectionId: string): string[] {
  return framesOf(source, connectionId).map((frame) => {
    if (typeof frame.id === 'string') {
      return frame.id;
    }
    return String(frame.eventId);
  });
}

describe('ConnectionLayer event write scheduling', () => {
  test('a request result overtakes an event still waiting and the event follows', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    // The first event is handed to the transport and held there; the second
    // stays in the connection's event queue.
    const held = h.transport.holdSends('c1');
    h.deliver(roomEvent('e:0'));
    h.deliver(roomEvent('e:1'));
    await held.entered;

    const request = h.transport.receive('c1', '{"id":"r1","method":"work"}');
    await flushMicrotasks();
    // A frame already handed to the transport cannot be preempted, and the
    // result must not wait for the event that is still queued.
    expect(frameLabels(h.transport, 'c1')).toEqual(['bind', 'e:0']);

    held.release();
    await request;
    await flushMicrotasks();

    expect(frameLabels(h.transport, 'c1')).toEqual([
      'bind',
      'e:0',
      'r1',
      'e:1',
    ]);
  });

  test('gives the event queue one turn between request completions', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    const held = h.transport.holdSends('c1');
    h.deliver(roomEvent('e:0'));
    h.deliver(roomEvent('e:1'));
    await held.entered;

    const first = h.transport.receive('c1', '{"id":"r1","method":"work"}');
    const second = h.transport.receive('c1', '{"id":"r2","method":"work"}');
    await flushMicrotasks();

    held.release();
    await Promise.all([first, second]);
    await flushMicrotasks();

    // Request work wins whenever both are ready, and each completion hands the
    // queue head one turn. This exact interleaving pins the current
    // one-turn-per-request policy rather than a contract; retuning that policy
    // changes this expectation.
    expect(frameLabels(h.transport, 'c1')).toEqual([
      'bind',
      'e:0',
      'r1',
      'e:1',
      'r2',
    ]);
  });

  test('stop discards a queued event instead of waiting for the transport', async () => {
    // A budget far beyond the test deadline: only an implementation that
    // drained events at shutdown could take this long.
    const h = sessionHarness({ shutdownTimeoutMs: 60_000 });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    const held = h.transport.holdSends('c1');
    h.deliver(roomEvent('e:0'));
    h.deliver(roomEvent('e:1'));
    await held.entered;
    // The transport cannot be read once stopped, so the frames written so far
    // are captured here: e:0 is on the wire, e:1 is still in the queue.
    expect(frameLabels(h.transport, 'c1')).toEqual(['bind', 'e:0']);

    await withDeadline(
      h.layer.stop(),
      1000,
      'stop with an event write in flight',
    );

    held.release();
    await flushMicrotasks();
    await flushMicrotasks();

    // e:1 was still queued and must not be attempted after the layer stopped.
    // Attempting it would fail inside the stopped transport and leave a
    // send-failure line behind.
    expect(
      h.logs().filter((line) => line.code === 'TRANSPORT_SEND_FAILED'),
    ).toEqual([]);
  });

  test('stop during a takeover hand-off counts the in-hand frame in the shutdown summary', async () => {
    await withFakeTimers(async () => {
      const payload = 'first';
      const frameBytes = Buffer.byteLength(
        JSON.stringify({
          kind: 'event',
          eventId: 'e:0',
          event: 'room.description',
          payload,
        }),
        'utf8',
      );
      const h = sessionHarness({ shutdownTimeoutMs: 30 });
      await h.layer.start();
      h.transport.connect('c1');
      await h.transport.receive('c1', '{"id":"1","method":"bind"}');
      const hanging = h.transport.receive('c1', '{"id":"2","method":"hang"}');
      await flushMicrotasks();

      // E1 is queued for s1 on c1, behind the hanging request.
      h.deliver(sessionEvent('e:0', payload));
      const write = inHandWriteOf(h.layer);
      await flushMicrotasks();

      // c2 takes s1 over while E1 waits, so E1's write will observe a moved
      // holder and earn exactly one redelivery.
      h.transport.connect('c2');
      await h.transport.receive('c2', '{"id":"3","method":"bind"}');
      await flushMicrotasks();

      const stopping = write.outcome.then((outcome) => {
        expect(outcome).toBe('moved');
        const frames = framesOf(h.transport, 'c2');
        return h.layer.stop().then(() => frames);
      });
      h.controlled.release();
      const [, c2Frames] = await Promise.all([hanging, stopping]);
      await flushMicrotasks();
      await flushMicrotasks();

      // The redelivery must not join c2's queue after shutdown started: the only
      // guard is the accepting-events check at the head of the redelivery loop.
      // Without it the frame is queued, immediately aborted by the shutdown and
      // reported as an EVENT_DROPPED, which the shutdown contract forbids.
      expect(c2Frames).toEqual([{ id: '3', ok: true, result: 'bind' }]);
      expect(h.logs().filter((line) => line.code === 'EVENT_DROPPED')).toEqual(
        [],
      );
      expect(
        h.logs().filter((line) => line.code === 'TRANSPORT_SEND_FAILED'),
      ).toEqual([]);
      // The frame was between buffers when shutdown ran: out of the Session
      // queue, not yet in c2's connection queue. This in-hand frame must appear
      // in the single summary line. It is not a connection queue's frame, so
      // `connections` stays 0 (Session queues and in-hand frames are excluded
      // from that count).
      const summary = h
        .logs()
        .filter((line) => line.code === 'EVENT_BACKLOG_DISCARDED');
      expect(summary).toHaveLength(1);
      expect(summary[0]).toMatchObject({
        reason: 'shutdown',
        count: 1,
        connections: 0,
        frames: 1,
        bytes: frameBytes,
      });
      // Nothing is left counted once the frame is accounted for.
      expect(h.layer.health().eventBacklog).toEqual(EMPTY_BACKLOG);
    });
  });
});
