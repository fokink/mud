import { describe, expect, test } from 'bun:test';

import {
  EMPTY_BACKLOG,
  dropLines,
  eventFrames,
  framesOf,
  roomEvent,
  sendFailures,
  sessionEvent,
} from '../support/connection-layer.events.ts';
import { sessionHarness } from '../support/connection-layer.ts';
import {
  flushMicrotasks,
  sessionQueuesOf,
} from './connection-layer.events.support.ts';

describe('ConnectionLayer server events', () => {
  test('a queued session event follows a takeover instead of the old holder', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');
    const hanging = h.transport.receive('c1', '{"id":"2","method":"hang"}');
    await flushMicrotasks();

    // Both events wait behind c1's hanging request. The Session-addressed one
    // must be re-resolved, not written to the connection that queued it; the
    // connection-addressed one stays pinned to c1.
    h.deliver(sessionEvent('req-1:0', 'follow'));
    h.deliver(roomEvent('req-1:1', { payload: 'pinned' }));
    await flushMicrotasks();

    // c2 takes s1 over while c1's request queue is still blocked. Its next request
    // waits on the Session barrier, so it occupies c2's request queue ahead of the
    // re-addressed event.
    h.transport.connect('c2');
    await h.transport.receive('c2', '{"id":"3","method":"bind"}');
    const next = h.transport.receive('c2', '{"id":"4","method":"next"}');

    h.controlled.release();
    await Promise.all([hanging, next]);
    await flushMicrotasks();

    expect(framesOf(h.transport, 'c1')).toEqual([
      { id: '1', ok: true, result: 'bind' },
      { id: '2', ok: true, result: 'hang' },
      {
        kind: 'event',
        eventId: 'req-1:1',
        event: 'room.description',
        payload: 'pinned',
      },
    ]);
    expect(framesOf(h.transport, 'c2')).toEqual([
      { id: '3', ok: true, result: 'bind' },
      { id: '4', ok: true, result: 'next' },
      {
        kind: 'event',
        eventId: 'req-1:0',
        event: 'room.description',
        payload: 'follow',
      },
    ]);
    expect(
      h.logs().filter((line) => line.code === 'EVENT_DROPPED'),
    ).toHaveLength(0);
  });

  test('a takeover does not reorder two events addressed to the same session', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');
    const hanging = h.transport.receive('c1', '{"id":"2","method":"hang"}');
    await flushMicrotasks();

    // The first event waits behind c1's hung request queue. The second arrives after
    // c2 took the Session over; it must still wait for the first one, or c2
    // would see the events in reverse emission order.
    h.deliver(sessionEvent('req-1:0', 'first'));
    await flushMicrotasks();

    h.transport.connect('c2');
    await h.transport.receive('c2', '{"id":"3","method":"bind"}');
    h.deliver(sessionEvent('req-2:0', 'second'));
    await flushMicrotasks();

    // c2 is idle, but writing the second event now would overtake the first.
    expect(eventFrames(h.transport, 'c2')).toEqual([]);

    h.controlled.release();
    await hanging;
    await flushMicrotasks();

    expect(eventFrames(h.transport, 'c1')).toEqual([]);
    expect(
      eventFrames(h.transport, 'c2').map((frame) => frame.payload),
    ).toEqual(['first', 'second']);
    expect(h.logs().filter((line) => line.code === 'EVENT_DROPPED')).toEqual(
      [],
    );
  });

  test('drops an event waiting on a disconnected holder and delivers the next one', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');
    const hanging = h.transport.receive('c1', '{"id":"2","method":"hang"}');
    await flushMicrotasks();

    h.deliver(sessionEvent('req-1:0', 'lost'));
    await flushMicrotasks();

    // c1's request queue never reaches the queued event: dropping it on abort is what
    // releases the Session queue so a later event can still be delivered.
    await h.transport.disconnect('c1');
    await flushMicrotasks();
    const dropped = h.logs().filter((line) => line.code === 'EVENT_DROPPED');
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({
      eventId: 'req-1:0',
      event: 'room.description',
      targetKind: 'session',
      sessionId: 's1',
      connectionId: 'c1',
      reason: 'the target connection closed before the event was written',
    });

    h.transport.connect('c2');
    await h.transport.receive('c2', '{"id":"3","method":"bind"}');
    h.deliver(sessionEvent('req-2:0', 'next'));
    await flushMicrotasks();

    expect(
      eventFrames(h.transport, 'c2').map((frame) => frame.payload),
    ).toEqual(['next']);

    h.controlled.release();
    await hanging;
    await flushMicrotasks();
    expect(eventFrames(h.transport, 'c1')).toEqual([]);
  });

  test('a blocked session queue does not hold up other sessions or connection targets', async () => {
    const h = sessionHarness({
      sessionOf: (method) =>
        method === 'bind1' ? 's1' : method === 'bind2' ? 's2' : undefined,
    });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind1"}');
    const hanging = h.transport.receive('c1', '{"id":"2","method":"hang"}');
    await flushMicrotasks();

    h.deliver(sessionEvent('req-1:0', 'blocked'));
    await flushMicrotasks();

    h.transport.connect('c2');
    await h.transport.receive('c2', '{"id":"3","method":"bind2"}');
    h.deliver(sessionEvent('req-2:0', 'other session', 's2'));
    h.deliver(
      roomEvent('req-3:0', {
        targets: [{ kind: 'connection', connectionId: 'c2' }],
        payload: 'pinned',
      }),
    );
    await flushMicrotasks();

    expect(
      eventFrames(h.transport, 'c2').map((frame) => frame.payload),
    ).toEqual(['other session', 'pinned']);

    h.controlled.release();
    await hanging;
    await flushMicrotasks();
    expect(
      eventFrames(h.transport, 'c1').map((frame) => frame.payload),
    ).toEqual(['blocked']);
  });

  test('drops a queued session event when its holder leaves before the write', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');
    const hanging = h.transport.receive('c1', '{"id":"2","method":"hang"}');
    await flushMicrotasks();

    h.deliver(
      roomEvent('req-1:0', {
        targets: [{ kind: 'session', sessionId: 's1' }],
      }),
    );
    await flushMicrotasks();

    await h.transport.disconnect('c1');
    h.controlled.release();
    await hanging;
    await flushMicrotasks();

    expect(framesOf(h.transport, 'c1')).not.toContainEqual(
      expect.objectContaining({ kind: 'event' }),
    );
    const dropped = h.logs().filter((line) => line.code === 'EVENT_DROPPED');
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({
      eventId: 'req-1:0',
      event: 'room.description',
      targetKind: 'session',
      sessionId: 's1',
      reason: 'the target connection closed before the event was written',
    });
  });

  test('clears the session queues on stop, so a restarted layer holds no stale entry', async () => {
    const h = sessionHarness({ shutdownTimeoutMs: 20 });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');

    // Hold the write: the delivery cannot finish, so its Session queue stays in
    // the map until the layer drops it. Without an explicit clear the entry
    // would outlive the layer.
    const write = h.transport.holdSends('c1');
    h.deliver(sessionEvent('req-1:0', 'stuck'));
    await write.entered;

    const queues = sessionQueuesOf(h.layer);
    expect(queues.size).toBe(1);

    await h.layer.stop();

    expect(queues.size).toBe(0);
    write.release();
  });
});

/**
 * A layer whose successful `unbind` request removes the route. `hang` is a
 * request still running when the event arrives: it declares the unbind, so the
 * route is gone by the time the queued event's write turn comes, while the
 * connection itself stays open (a disconnect would abort the frame instead and
 * take the `'aborted'` path).
 */
function unbindingHarness() {
  return sessionHarness({
    changeOf: (method) =>
      method === 'bind'
        ? { type: 'bind', sessionId: 's1' }
        : method === 'hang'
          ? { type: 'unbind' }
          : undefined,
  });
}

describe('deliverServerEvent session re-resolution', () => {
  test('drops after one redelivery instead of following a second takeover', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');

    // c1's writer is held by the bind reply, so the Session event that follows
    // is accepted into c1's connection queue without running. Holding the reply
    // is how the test catches the "queued, not started" window a real writer
    // closes on its next microtask.
    const heldC1 = h.transport.holdSends('c1');
    const bindingC1 = h.transport.receive('c1', '{"id":"1","method":"bind"}');
    await heldC1.entered;
    h.deliver(sessionEvent('req-1:0', 'chase'));
    await flushMicrotasks();
    expect(h.layer.health().eventBacklog).toMatchObject({
      connections: 1,
      frames: 1,
    });

    // c2 takes the Session over, and its writer is held the same way: the
    // redelivered frame will stop in c2's queue instead of running.
    h.transport.connect('c2');
    const heldC2 = h.transport.holdSends('c2');
    const bindingC2 = h.transport.receive('c2', '{"id":"2","method":"bind"}');
    await heldC2.entered;

    // Releasing c1 lets the queued frame's turn arrive: it re-resolves the
    // holder, sees c2, and is redelivered rather than written to c1.
    heldC1.release();
    await bindingC1;
    await flushMicrotasks();
    expect(eventFrames(h.transport, 'c1')).toEqual([]);
    expect(dropLines(h.logs())).toEqual([]);
    // Exactly one frame is outstanding and only c2's buffer can hold it: c1's
    // write already ran and re-resolved. That is the single redelivery, seen
    // through public health rather than a private queue.
    expect(h.layer.health().eventBacklog).toMatchObject({
      connections: 1,
      frames: 1,
    });

    // Back to c1 before the redelivered write runs: chasing again would let two
    // connections hand the event back and forth, so the retry is bounded. c1's
    // writer is idle now, so a third attempt would write the frame there and be
    // caught by the empty frame list below.
    await h.transport.receive('c1', '{"id":"3","method":"bind"}');
    heldC2.release();
    await bindingC2;
    await flushMicrotasks();
    expect(dropLines(h.logs())).toHaveLength(1);
    expect(sessionQueuesOf(h.layer).size).toBe(0);
    expect(h.layer.health().eventBacklog.frames).toBe(0);

    expect(eventFrames(h.transport, 'c1')).toEqual([]);
    expect(eventFrames(h.transport, 'c2')).toEqual([]);
    const dropped = dropLines(h.logs());
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({
      eventId: 'req-1:0',
      event: 'room.description',
      targetKind: 'session',
      sessionId: 's1',
      reason: 'the session holder changed again while redelivering',
    });
    // The drop released the Session's serial slot, leaving no queue behind.
    expect(sessionQueuesOf(h.layer).size).toBe(0);
    expect(h.layer.health().eventBacklog).toEqual(EMPTY_BACKLOG);
  });

  test('writes one session event at a time and clears the queue when idle', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');

    // c1's writer is busy with the first frame: its send stays pending, so the
    // second event cannot start writing.
    const held = h.transport.holdSends('c1');
    h.deliver(sessionEvent('req-1:0', 'first'));
    await held.entered;
    h.deliver(sessionEvent('req-2:0', 'second'));
    await flushMicrotasks();

    // Only the first frame reached the transport; the second still waits in the
    // Session's own queue, which is why that queue has an entry. Two accepted
    // frames are outstanding — one in the connection queue, one in the Session
    // queue — so the second was not dropped.
    expect(
      eventFrames(h.transport, 'c1').map((frame) => frame.payload),
    ).toEqual(['first']);
    expect(sessionQueuesOf(h.layer).size).toBe(1);
    expect(h.layer.health().eventBacklog.frames).toBe(2);

    held.release();
    await flushMicrotasks();
    await flushMicrotasks();

    // Serialized in emission order, and the idle Session leaves no entry.
    expect(
      eventFrames(h.transport, 'c1').map((frame) => frame.payload),
    ).toEqual(['first', 'second']);
    expect(sessionQueuesOf(h.layer).size).toBe(0);
  });

  test('drops a queued event whose holder left before the write ran', async () => {
    const h = unbindingHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');

    // The running request holds c1's writer, so the event cannot write yet: its
    // frame waits in c1's connection queue and the Session's serial slot stays
    // held.
    const unbind = h.transport.receive('c1', '{"id":"2","method":"hang"}');
    await flushMicrotasks();
    h.deliver(sessionEvent('req-1:0', 'lost'));
    await flushMicrotasks();
    expect(sessionQueuesOf(h.layer).size).toBe(1);

    // The request succeeds and declares the unbind, removing the route while
    // the event waits. The write-time resolution must see the missing holder
    // rather than write to the connection that queued it.
    h.controlled.release();
    await unbind;
    await flushMicrotasks();
    await flushMicrotasks();

    expect(eventFrames(h.transport, 'c1')).toEqual([]);
    const dropped = dropLines(h.logs());
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({
      eventId: 'req-1:0',
      targetKind: 'session',
      sessionId: 's1',
      reason: 'no connection holds the session',
    });
    // The drop released the Session's serial slot, leaving no queue behind.
    expect(sessionQueuesOf(h.layer).size).toBe(0);
  });

  test('clears the queue after a failed write', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');

    // The frame reaches the socket and the socket breaks: the write is a
    // transport failure rather than a drop, and it must still free the Session's
    // serial slot.
    const write = h.transport.holdSends('c1');
    h.deliver(sessionEvent('req-1:0', 'first'));
    await write.entered;
    write.fail(new Error('socket closed'));
    await flushMicrotasks();
    await flushMicrotasks();

    expect(sendFailures(h.logs())).toHaveLength(1);
    expect(sessionQueuesOf(h.layer).size).toBe(0);
  });

  test('one session queue does not hold up another session', async () => {
    const h = sessionHarness({
      sessionOf: (method) =>
        method === 'bind1' ? 's1' : method === 'bind2' ? 's2' : undefined,
    });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind1"}');
    h.transport.connect('c2');
    await h.transport.receive('c2', '{"id":"2","method":"bind2"}');

    // s1's frame is handed to c1 and held there, so s1's serial slot stays
    // taken for the whole test.
    const held = h.transport.holdSends('c1');
    h.deliver(sessionEvent('req-1:0', 'blocked', 's1'));
    await held.entered;

    // s2 shares no queue with s1, so its frame must be written while s1's is
    // still in flight.
    h.deliver(sessionEvent('req-2:0', 'other session', 's2'));
    await flushMicrotasks();

    expect(
      eventFrames(h.transport, 'c2').map((frame) => frame.payload),
    ).toEqual(['other session']);
    // Only s1 is still queued; s2's queue was released as soon as it settled.
    expect(sessionQueuesOf(h.layer).size).toBe(1);

    held.release();
    await flushMicrotasks();
    await flushMicrotasks();

    expect(
      eventFrames(h.transport, 'c1').map((frame) => frame.payload),
    ).toEqual(['blocked']);
    expect(sessionQueuesOf(h.layer).size).toBe(0);
  });
});
