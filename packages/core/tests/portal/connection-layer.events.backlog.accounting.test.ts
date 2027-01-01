import { describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';

import { parseFrame } from '@fokink/mud-test-support';

import {
  EMPTY_BACKLOG,
  dropLines,
} from '../support/connection-layer.events.ts';
import {
  connectionEvent,
  sessionEvent,
  sessionHarness,
} from './connection-layer.events.backlog.support.ts';

describe('ConnectionLayer event backlog bounds', () => {
  test('reports every event buffer and counts only backlog disconnects', async () => {
    const payload = { text: 'held' };
    const frameBytes = Buffer.byteLength(
      JSON.stringify({
        kind: 'event',
        eventId: 'e:0',
        event: 'note',
        payload,
      }),
      'utf8',
    );
    const h = sessionHarness({
      maxQueuedEvents: 2,
      maxQueuedEventBytes: 1_000_000,
    });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    expect(h.layer.health().eventBacklog).toEqual(EMPTY_BACKLOG);

    const held = h.transport.holdSends('c1');
    void h.deliver(sessionEvent('e:0', payload));
    await held.entered;
    void h.deliver(sessionEvent('e:1', payload));
    void h.deliver(sessionEvent('e:2', payload));

    // e:0 is in c1's connection queue (one writing frame), e:1 and e:2 are
    // still in the Session's own queue: the Session contributes frames and
    // bytes but cannot make a connection's queue look non-empty.
    expect(h.layer.health().eventBacklog).toEqual({
      connections: 1,
      frames: 3,
      bytes: frameBytes * 3,
      backlogDisconnects: 0,
    });

    // The Session queue is full, so its holder is closed: the counter counts
    // connections closed for backlog, not events discarded.
    await h.deliver(sessionEvent('e:3', payload));
    expect(h.layer.health().eventBacklog.backlogDisconnects).toBe(1);

    // A target that is simply gone is not backpressure: it must not move the
    // counter a probe watches.
    void h.deliver({
      eventId: 'e:lost',
      targets: [{ kind: 'connection', connectionId: 'nobody' }],
      event: 'note',
      payload,
    });
    expect(h.layer.health().eventBacklog.backlogDisconnects).toBe(1);

    held.release();
    await h.eventsSettled();
    expect(h.layer.health().eventBacklog).toEqual({
      connections: 0,
      frames: 0,
      bytes: 0,
      backlogDisconnects: 1,
    });
  });

  test('keeps counting a queue whose connection was already removed', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    const held = h.transport.holdSends('c1');
    void h.deliver(connectionEvent('e:0'));
    await held.entered;
    await h.transport.disconnect('c1');

    // The connection is gone from the admission table, but a frame it accepted
    // is still in flight: dropping it from the total would under-report the
    // memory the layer still holds.
    expect(h.layer.health().eventBacklog).toMatchObject({
      connections: 1,
      frames: 1,
      backlogDisconnects: 0,
    });

    held.release();
    await h.eventsSettled();
    expect(h.layer.health().eventBacklog).toEqual(EMPTY_BACKLOG);
  });

  test('reports one discard summary at shutdown without counting backlog disconnects', async () => {
    const payload = { text: 'held' };
    const frameBytes = Buffer.byteLength(
      JSON.stringify({ kind: 'event', eventId: 'e:1', event: 'note', payload }),
      'utf8',
    );
    const h = sessionHarness({ maxQueuedEvents: 100 });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    // e:0 is being written, e:1 waits in the Session queue and e:2 waits in
    // c1's connection queue: two of the three buffers hold unwritten frames.
    const held = h.transport.holdSends('c1');
    void h.deliver(sessionEvent('e:0', payload));
    void h.deliver(sessionEvent('e:1', payload));
    void h.deliver(connectionEvent('e:2', payload));
    await held.entered;

    await h.layer.stop();

    const summary = h
      .logs()
      .filter((line) => line.code === 'EVENT_BACKLOG_DISCARDED');
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({
      reason: 'shutdown',
      count: 2,
      connections: 1,
      frames: 2,
      bytes: frameBytes * 2,
    });
    expect(dropLines(h.logs())).toEqual([]);
    // A rolling restart must not look like runtime backpressure to a probe.
    expect(h.layer.health().eventBacklog.backlogDisconnects).toBe(0);

    held.release();
    await h.eventsSettled();
    expect(h.layer.health().eventBacklog).toEqual(EMPTY_BACKLOG);
  });

  test('a frame dropped on disconnect does not reach the shutdown summary', async () => {
    const h = sessionHarness({ maxQueuedEvents: 100 });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    // e:0 is on the wire; e:1 is still queued when the client leaves. The
    // queued frame is a disconnect drop, so by the time the layer stops there
    // is nothing left for the shutdown discard to report: one frame is
    // accounted for exactly once.
    const held = h.transport.holdSends('c1');
    void h.deliver(connectionEvent('e:0'));
    const queued = h.deliver(connectionEvent('e:1'));
    await held.entered;
    await h.transport.disconnect('c1');
    await queued;

    expect(dropLines(h.logs()).map((line) => line.eventId)).toEqual(['e:1']);

    await h.layer.stop();

    expect(
      h.logs().filter((line) => line.code === 'EVENT_BACKLOG_DISCARDED'),
    ).toEqual([]);
    // A disconnect drop is not backpressure either.
    expect(h.layer.health().eventBacklog.backlogDisconnects).toBe(0);

    held.release();
    await h.eventsSettled();
  });

  test('drops a queued connection event when its connection closes before the write', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    // e:0 is handed to the transport; e:1 waits behind it in the queue.
    const held = h.transport.holdSends('c1');
    void h.deliver(connectionEvent('e:0'));
    void h.deliver(connectionEvent('e:1'));
    await held.entered;

    await h.transport.disconnect('c1');
    held.release();
    await h.eventsSettled();

    // The queued frame targets a closed connection, so it is a drop, exactly
    // as for a Session target; only the frame already on the wire can fail as
    // a transport failure.
    expect(
      h.logs().filter((line) => line.code === 'TRANSPORT_SEND_FAILED'),
    ).toEqual([]);
    const drops = dropLines(h.logs());
    expect(drops).toHaveLength(1);
    expect(drops[0]).toMatchObject({
      eventId: 'e:1',
      event: 'note',
      targetKind: 'connection',
      connectionId: 'c1',
      reason: 'the target connection closed before the event was written',
    });
  });

  test('silently drops an emission delivered after shutdown began', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    const before = h.layer.health().eventBacklog;
    const stopping = h.layer.stop();
    void h.deliver(connectionEvent('e:late'));
    void h.deliver(sessionEvent('e:late', 'x'));
    await stopping;
    await h.eventsSettled();

    expect(h.layer.health().eventBacklog).toEqual(before);
    expect(
      h
        .logs()
        .filter(
          (line) =>
            typeof line.code === 'string' && line.code.startsWith('EVENT'),
        ),
    ).toEqual([]);
    expect(
      h.logs().filter((line) => line.code === 'TRANSPORT_SEND_FAILED'),
    ).toEqual([]);
  });

  test('counts a redelivered Session event once and clears it after settlement', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');

    // A hanging request occupies c1's writer, so the Session event that follows
    // stays queued and has not started writing.
    const hanging = h.transport.receive('c1', '{"id":"2","method":"hang"}');
    await h.executing;
    void h.deliver(sessionEvent('e:0', 'first'));

    const accepted = h.layer.health().eventBacklog;
    expect(accepted.frames).toBe(1);
    expect(accepted.connections).toBe(1);
    // Nothing was written: the frame is queued, not in flight.
    expect(
      h.transport
        .sentTo('c1')
        .map(parseFrame)
        .filter((frame) => frame.kind === 'event'),
    ).toEqual([]);

    // c2 takes the Session over while e:0 still waits in c1's queue. The frame
    // moves between buffers, so the totals must not grow.
    h.transport.connect('c2');
    await h.transport.receive('c2', '{"id":"3","method":"bind"}');
    const afterTakeover = h.layer.health().eventBacklog;
    expect(afterTakeover.frames).toBe(accepted.frames);
    expect(afterTakeover.bytes).toBe(accepted.bytes);

    // Releasing the request lets the queued frame's turn arrive: it re-resolves
    // the holder, sees c2, and is redelivered there rather than written to c1.
    h.controlled.release();
    await hanging;
    await h.eventsSettled();

    expect(
      h.transport
        .sentTo('c2')
        .map(parseFrame)
        .filter((frame) => frame.kind === 'event')
        .map((frame) => frame.payload),
    ).toEqual(['first']);
    expect(
      h.transport
        .sentTo('c1')
        .map(parseFrame)
        .filter((frame) => frame.kind === 'event'),
    ).toEqual([]);
    expect(dropLines(h.logs())).toEqual([]);
    expect(h.layer.health().eventBacklog).toEqual(EMPTY_BACKLOG);
  });
});
