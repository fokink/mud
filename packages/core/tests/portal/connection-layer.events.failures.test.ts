import { describe, expect, vi, test } from 'bun:test';

import {
  advanceTimersByTime,
  parseFrame,
  withFakeTimers,
} from '@fokink/mud-test-support';

import { createJsonLogger } from '../../src/logging/json-logger.ts';
import { EVENT_SEND_SLACK_MS } from '../../src/portal/connection-layer-options.ts';
import { ConnectionLayer } from '../../src/portal/connection-layer.ts';
import type {
  Transport,
  TransportConnection,
  TransportHandlers,
} from '../../src/transport/types.ts';
import {
  dropLines,
  eventFrames,
  roomEvent,
  sendFailures,
  sessionEvent,
} from '../support/connection-layer.events.ts';
import { deliverEvent, sessionHarness } from '../support/connection-layer.ts';
import { flushMicrotasks } from './connection-layer.events.support.ts';

/**
 * A transport that bounds its own sends the way `WsTransport` does: the write
 * rejects when its timer expires, and the timer is armed one microtask after
 * the layer registered its own — the ordering any implementation has when it
 * queues the frame before arming. That ordering is what makes an equal bound
 * lose to the layer's fallback.
 */
class TransportWithOwnSendTimeout implements Transport {
  readonly sendTimeoutMs: number;
  private handlers: TransportHandlers | undefined;

  constructor(sendTimeoutMs: number) {
    this.sendTimeoutMs = sendTimeoutMs;
  }

  start(handlers: TransportHandlers): Promise<void> {
    this.handlers = handlers;
    return Promise.resolve();
  }

  stop(): Promise<void> {
    return Promise.resolve();
  }

  connect(id: string): void {
    const connection: TransportConnection = {
      id,
      send: () =>
        Promise.resolve().then(
          () =>
            new Promise<void>((_resolve, reject) => {
              setTimeout(() => {
                reject(
                  new Error(`send timed out after ${this.sendTimeoutMs}ms`),
                );
              }, this.sendTimeoutMs);
            }),
        ),
      close: () => Promise.resolve(),
    };
    void this.handlers?.onConnect(connection);
  }
}

describe('ConnectionLayer server events', () => {
  test('derives the send bound from the transport declaration, wider by the slack', async () => {
    await withFakeTimers(async () => {
      const h = sessionHarness({ transportSendTimeoutMs: 30 });
      await h.layer.start();
      h.transport.connect('c1');
      await h.transport.receive('c1', '{"id":"1","method":"bind"}');

      const write = h.transport.holdSends('c1');
      h.deliver(sessionEvent('req-1:0', 'stuck'));
      await write.entered;
      vi.advanceTimersByTime(60);
      await flushMicrotasks();
      expect(sendFailures(h.logs())).toEqual([]);

      vi.advanceTimersByTime(30 + EVENT_SEND_SLACK_MS);
      await flushMicrotasks();
      const failures = sendFailures(h.logs());
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        eventId: 'req-1:0',
        stage: 'send',
        reason: `the transport did not settle the write within ${30 + EVENT_SEND_SLACK_MS}ms`,
      });
      write.release();
    });
  });

  test('the transport own timeout is the verdict that gets logged', async () => {
    await withFakeTimers(async () => {
      const lines: string[] = [];
      const logger = createJsonLogger({ sink: (line) => lines.push(line) });
      const transport = new TransportWithOwnSendTimeout(30);
      const layer = new ConnectionLayer({
        transport,
        logger,
        executor: {
          start: () => Promise.resolve(),
          execute: () => Promise.resolve({ ok: true, result: null }),
          cancel: () => Promise.resolve(),
          close: () => Promise.resolve(),
          health: () => ({ state: 'ready', ready: true }),
        },
      });
      await layer.start();
      transport.connect('c1');

      deliverEvent(layer, roomEvent('req-1:0'));
      await advanceTimersByTime(30);

      const failures = sendFailures(lines.map(parseFrame));
      expect(failures).toHaveLength(1);
      expect(failures[0]?.reason).toBe('send timed out after 30ms');
      await layer.stop();
    });
  });

  test('an explicit layer option outranks the transport declared bound', async () => {
    await withFakeTimers(async () => {
      const h = sessionHarness({
        transportSendTimeoutMs: 50,
        eventSendTimeoutMs: 30,
      });
      await h.layer.start();
      h.transport.connect('c1');
      await h.transport.receive('c1', '{"id":"1","method":"bind"}');

      const write = h.transport.holdSends('c1');
      h.deliver(sessionEvent('req-1:0', 'stuck'));
      await write.entered;
      vi.advanceTimersByTime(40);
      await flushMicrotasks();

      const failures = sendFailures(h.logs());
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        eventId: 'req-1:0',
        stage: 'send',
        reason: 'the transport did not settle the write within 30ms',
      });
      write.release();
    });
  });

  test('a send that throws synchronously is recorded, not thrown at the caller', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');

    // The interface forbids it, but nothing awaits this delivery, so an
    // escaping throw would become an unhandled rejection instead of a log line.
    h.transport.throwOnSend('c1', new Error('send exploded'));

    h.deliver(sessionEvent('req-1:0', 'boom'));
    await flushMicrotasks();

    const failures = sendFailures(h.logs());
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      eventId: 'req-1:0',
      stage: 'send',
      reason: 'send exploded',
    });
  });

  test('drops a session target with no current holder', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');

    h.deliver(
      roomEvent('req-1:0', {
        targets: [{ kind: 'session', sessionId: 'nobody' }],
      }),
    );
    await flushMicrotasks();

    expect(h.transport.sentTo('c1')).toEqual([]);
    const dropped = h.logs().filter((line) => line.code === 'EVENT_DROPPED');
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({
      eventId: 'req-1:0',
      targetKind: 'session',
      sessionId: 'nobody',
      reason: 'no connection holds the session',
    });
  });

  test('stop writes the drops still folded when the batch ends', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');

    // Three drops end between doubling points; the third is only folded.
    for (let i = 0; i < 3; i += 1) {
      h.deliver(
        roomEvent(`req-1:${i}`, {
          targets: [{ kind: 'session', sessionId: 'nobody' }],
        }),
      );
    }
    await flushMicrotasks();
    await h.layer.stop();

    const dropped = dropLines(h.logs());
    expect(dropped.map((line) => line.droppedTotal)).toEqual([1, 2, 3]);
    expect(dropped.reduce((sum, line) => sum + (line.count as number), 0)).toBe(
      3,
    );
  });

  test('an event emitted while a disconnect is still cancelling sees the route already released', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');
    // An executing request gives the disconnect a cancellation to wait on.
    const hanging = h.transport.receive('c1', '{"id":"2","method":"hang"}');
    await flushMicrotasks();
    const releaseCancel = h.controlled.holdCancels();
    let disconnected = false;
    const disconnecting = h.transport.disconnect('c1').then(() => {
      disconnected = true;
      return undefined;
    });

    try {
      // The route must be gone before the asynchronous part of the disconnect,
      // not after it: otherwise this event would resolve the closed holder and
      // reach the "holder is not tracked" branch, which has no reachable path.
      h.deliver(sessionEvent('req-1:0', 'during disconnect'));
      await flushMicrotasks();

      expect(h.controlled.cancelled).toHaveLength(1);
      expect(disconnected).toBe(false);
      expect(eventFrames(h.transport, 'c1')).toEqual([]);
      const dropped = dropLines(h.logs());
      expect(dropped).toHaveLength(1);
      expect(dropped[0]).toMatchObject({
        eventId: 'req-1:0',
        targetKind: 'session',
        sessionId: 's1',
        reason: 'no connection holds the session',
      });
      expect(
        h
          .logs()
          .filter(
            (line) => line.reason === 'the session holder is not tracked',
          ),
      ).toEqual([]);
    } finally {
      releaseCancel();
      h.controlled.release();
      await disconnecting;
      await hanging;
    }
  });

  test('drops a connection target that is gone', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.disconnect('c1');

    h.deliver(roomEvent('req-1:0'));
    await flushMicrotasks();

    const dropped = h.logs().filter((line) => line.code === 'EVENT_DROPPED');
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({
      targetKind: 'connection',
      connectionId: 'c1',
      reason: 'target connection is not available',
    });
  });

  test('keeps same-named Connection and Session drop buckets separate', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('s1');
    await h.transport.receive('s1', '{"id":"bind","method":"bind"}');
    const held = h.transport.holdSends('s1');
    try {
      h.deliver(
        roomEvent('writing', {
          targets: [{ kind: 'connection', connectionId: 's1' }],
        }),
      );
      await held.entered;
      h.deliver(
        roomEvent('connection:0', {
          targets: [{ kind: 'connection', connectionId: 's1' }],
        }),
      );
      h.deliver(sessionEvent('session:0', 'queued', 's1'));
      await flushMicrotasks();
      await h.transport.disconnect('s1');
      await flushMicrotasks();

      const dropped = dropLines(h.logs());
      expect(dropped).toHaveLength(2);
      expect(dropped).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            eventId: 'connection:0',
            targetKind: 'connection',
            connectionId: 's1',
            reason: 'the target connection closed before the event was written',
            count: 1,
            droppedTotal: 1,
          }),
          expect.objectContaining({
            eventId: 'session:0',
            targetKind: 'session',
            sessionId: 's1',
            reason: 'the target connection closed before the event was written',
            count: 1,
            droppedTotal: 1,
          }),
        ]),
      );
    } finally {
      held.release();
      await h.layer.stop();
    }
  });

  test('drops an event that cannot be encoded without throwing', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');

    expect(() =>
      h.deliver(roomEvent('req-1:0', { payload: 1n })),
    ).not.toThrow();
    await flushMicrotasks();

    expect(h.transport.sentTo('c1')).toEqual([]);
    const failed = h
      .logs()
      .filter((line) => line.code === 'TRANSPORT_SEND_FAILED');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      eventId: 'req-1:0',
      stage: 'encode',
      reason: expect.stringContaining('BigInt'),
    });
  });

  test('drops an event whose transport write fails without throwing', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');

    // The frame must already be handed to the transport for this to be a send
    // failure: a frame still queued when its connection closes is a drop,
    // not a transport failure.
    const write = h.transport.holdSends('c1');
    h.deliver(roomEvent('req-1:0'));
    await write.entered;
    write.fail(new Error('socket closed mid-write'));
    await flushMicrotasks();

    const failed = h
      .logs()
      .filter((line) => line.code === 'TRANSPORT_SEND_FAILED');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      connectionId: 'c1',
      eventId: 'req-1:0',
      stage: 'send',
      reason: 'socket closed mid-write',
    });
    expect(h.logs().filter((line) => line.code === 'EVENT_DROPPED')).toEqual(
      [],
    );
  });
});
