import { afterEach, beforeEach, describe, expect, vi, test } from 'bun:test';

import { nextTurn } from '@fokink/mud-test-support';

import {
  EMPTY_BACKLOG,
  dropLines,
  eventFrames,
  framesOf,
  roomEvent,
  sendFailures,
  sessionEvent,
} from '../support/connection-layer.events.ts';
import {
  type SessionHarness,
  sessionHarness,
} from '../support/connection-layer.ts';

function expectSuccessorAfterTimeout(h: SessionHarness) {
  expect(eventFrames(h.transport, 'c1').map((frame) => frame.eventId)).toEqual([
    'e:0',
    'e:1',
  ]);
  expect(sendFailures(h.logs())).toHaveLength(1);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('ConnectionLayer event dispatch under load', () => {
  test('drops every queued frame when its connection closes and keeps the accounting exact', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');

    // e:0 is on the wire, e:1..e:3 wait in the connection's event queue.
    const held = h.transport.holdSends('c1');
    h.deliver(roomEvent('e:0'));
    h.deliver(roomEvent('e:1'));
    h.deliver(roomEvent('e:2'));
    h.deliver(roomEvent('e:3'));
    await held.entered;
    await nextTurn();
    expect(h.layer.health().eventBacklog).toMatchObject({ frames: 4 });

    // The queued frames die with the connection; the writing frame is not
    // interrupted (it may already be on the wire).
    await h.transport.disconnect('c1');
    await nextTurn();

    expect(
      eventFrames(h.transport, 'c1').map((frame) => frame.eventId),
    ).toEqual(['e:0']);
    expect(h.layer.health().eventBacklog).toMatchObject({ frames: 1 });
    const drops = dropLines(h.logs());
    // Three drops of one reason and target fold into aggregated lines in queue
    // order: the first two flush (the doubling rule), the third folds into the
    // next line, so its release shows up in the accounting below instead.
    expect(drops).toHaveLength(2);
    expect(drops[0]).toMatchObject({
      eventId: 'e:1',
      count: 1,
      droppedTotal: 1,
      reason: 'the target connection closed before the event was written',
    });
    expect(drops[1]).toMatchObject({
      eventId: 'e:2',
      count: 1,
      droppedTotal: 2,
      reason: 'the target connection closed before the event was written',
    });

    held.release();
    await nextTurn();
    await nextTurn();
    // One frame accounted for exactly once, released exactly once.
    expect(h.layer.health().eventBacklog).toEqual(EMPTY_BACKLOG);

    // The closed queue left no state behind: a fresh connection delivers.
    h.transport.connect('c2');
    h.deliver(
      roomEvent('e:9', {
        targets: [{ kind: 'connection', connectionId: 'c2' }],
      }),
    );
    await nextTurn();
    expect(
      eventFrames(h.transport, 'c2').map((frame) => frame.eventId),
    ).toEqual(['e:9']);
  });

  test('releases the session serial slot when queued session events die with their holder', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');
    const hanging = h.transport.receive('c1', '{"id":"2","method":"hang"}');
    await nextTurn();

    // se:0 parks in c1's connection queue behind the hung request and holds
    // the Session's serial slot; se:1 waits in the Session queue behind it.
    h.deliver(sessionEvent('se:0', 'first'));
    h.deliver(sessionEvent('se:1', 'second'));
    await nextTurn();
    expect(h.layer.health().eventBacklog).toMatchObject({ frames: 2 });

    await h.transport.disconnect('c1');
    await nextTurn();

    const drops = dropLines(h.logs());
    expect(drops).toHaveLength(2);
    expect(drops[0]).toMatchObject({
      eventId: 'se:0',
      targetKind: 'session',
      sessionId: 's1',
      reason: 'the target connection closed before the event was written',
    });
    expect(drops[1]).toMatchObject({
      eventId: 'se:1',
      targetKind: 'session',
      sessionId: 's1',
      reason: 'no connection holds the session',
    });

    // The abort released the slot, so the next event reaches the new holder
    // instead of hanging behind frames nobody will ever write.
    h.transport.connect('c2');
    await h.transport.receive('c2', '{"id":"3","method":"bind"}');
    h.deliver(sessionEvent('se:2', 'next'));
    await nextTurn();
    expect(
      eventFrames(h.transport, 'c2').map((frame) => frame.eventId),
    ).toEqual(['se:2']);

    h.controlled.release();
    await hanging;
    await nextTurn();
  });

  test.each(['success', 'failure'])(
    'takeover cannot overtake a timed-out Session send before late %s',
    async (outcome) => {
      const h = sessionHarness({ eventSendTimeoutMs: 10 });
      await h.layer.start();
      h.transport.connect('c1');
      await h.transport.receive('c1', '{"id":"1","method":"bind"}');
      const old = h.transport.holdSends('c1');
      h.deliver(sessionEvent('e:1', 'first'));
      await old.entered;
      const writing = h.layer.health().eventBacklog;
      expect(writing.frames).toBe(1);
      expect(writing.bytes).toBeGreaterThan(0);
      h.transport.connect('c2');
      await h.transport.receive('c2', '{"id":"2","method":"bind"}');
      vi.advanceTimersByTime(10);
      await nextTurn();
      expect(sendFailures(h.logs())).toMatchObject([{ eventId: 'e:1' }]);
      h.deliver(sessionEvent('e:2', 'second'));
      await nextTurn();
      expect(eventFrames(h.transport, 'c2')).toEqual([]);
      expect(h.layer.health().eventBacklog.frames).toBe(2);
      expect(h.layer.health().eventBacklog.bytes).toBeGreaterThan(
        writing.bytes,
      );

      if (outcome === 'success') old.release();
      else old.fail(new Error('late failure'));
      await nextTurn();
      expect(
        eventFrames(h.transport, 'c2').map((frame) => frame.payload),
      ).toEqual(['second']);
      expect(sendFailures(h.logs())).toHaveLength(1);
      expect(h.layer.health().eventBacklog).toMatchObject({
        frames: 0,
        bytes: 0,
        connections: 0,
      });
      await h.layer.stop();
    },
  );

  test('a non-settling send fences the writer and Session without retaining successors', async () => {
    const h = sessionHarness({ eventSendTimeoutMs: 10 });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');
    const old = h.transport.holdSends('c1');
    h.deliver(sessionEvent('e:1', 'first'));
    await old.entered;
    const writing = h.layer.health().eventBacklog;
    h.transport.connect('c2');
    await h.transport.receive('c2', '{"id":"2","method":"bind"}');
    h.deliver(sessionEvent('e:2', 'waiting'));
    vi.advanceTimersByTime(10);
    await nextTurn();
    vi.advanceTimersByTime(10);
    await nextTurn();
    expect(h.layer.health().eventBacklog).toEqual(writing);
    expect(dropLines(h.logs())).toMatchObject([{ eventId: 'e:2' }]);

    // No waiting on the transport, even on the old connection. The request
    // still succeeds; only its reply fails, without starting another send.
    await h.transport.receive('c1', '{"id":"3","method":"work"}');
    await h.transport.receive('c1', 'invalid');
    h.deliver(roomEvent('pinned'));
    await nextTurn();
    expect(h.controlled.finished).toContain('work');
    expect(h.transport.sentTo('c1')).toHaveLength(2);
    expect(sendFailures(h.logs())).toHaveLength(4);
    await h.transport.disconnect('c1');
    h.deliver(sessionEvent('e:3', 'still blocked'));
    await h.transport.receive('c2', '{"id":"4","method":"next"}');
    expect(eventFrames(h.transport, 'c2')).toEqual([]);
    expect(h.layer.health().eventBacklog).toEqual(writing);

    old.release();
    await nextTurn();
    h.deliver(sessionEvent('e:4', 'recovered'));
    await nextTurn();
    expect(
      eventFrames(h.transport, 'c2').map((frame) => frame.payload),
    ).toEqual(['recovered']);
    expect(h.layer.health().eventBacklog.frames).toBe(0);
    await h.layer.stop();
  });

  test('a timed-out event remains charged after backlog close and bounded shutdown', async () => {
    const h = sessionHarness({ eventSendTimeoutMs: 10, maxQueuedEvents: 1 });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');
    const old = h.transport.holdSends('c1');
    h.deliver(sessionEvent('e:1', 'first'));
    await old.entered;
    const writing = h.layer.health().eventBacklog;
    vi.advanceTimersByTime(10);
    await nextTurn();
    h.deliver(roomEvent('pinned'));
    expect(h.transport.closedWith('c1')).toEqual({ reason: 'event-backlog' });
    h.transport.connect('c2');
    await h.transport.receive('c2', '{"id":"2","method":"bind"}');
    h.deliver(sessionEvent('e:2', 'second'));
    await nextTurn();
    expect(eventFrames(h.transport, 'c2')).toEqual([]);
    await h.layer.stop();
    expect(h.layer.health().eventBacklog).toEqual({
      ...writing,
      backlogDisconnects: 1,
    });
    expect(
      h.logs().filter((line) => line.code === 'EVENT_BACKLOG_DISCARDED'),
    ).toMatchObject([{ frames: 1 }]);
    old.fail(new Error('late failure after shutdown'));
    await nextTurn();
    expect(h.layer.health().eventBacklog).toMatchObject({
      frames: 0,
      bytes: 0,
      connections: 0,
    });
    expect(sendFailures(h.logs())).toHaveLength(1);
  });

  test('bounds each stuck write at its own deadline across an idle gap', async () => {
    const h = sessionHarness({ eventSendTimeoutMs: 30 });
    await h.layer.start();
    h.transport.connect('c1');

    const first = h.transport.holdSends('c1');
    h.deliver(roomEvent('e:0'));
    await first.entered;
    vi.advanceTimersByTime(45);
    await nextTurn();
    expect(sendFailures(h.logs())).toHaveLength(1);
    expect(h.layer.health().eventBacklog.frames).toBe(1);
    first.release();
    await nextTurn();
    // Only a real settlement creates an idle gap between these two writes.
    expect(h.layer.health().eventBacklog.frames).toBe(0);

    const second = h.transport.holdSends('c1');
    h.deliver(roomEvent('e:1'));
    await second.entered;
    vi.advanceTimersByTime(45);
    await nextTurn();

    const failures = sendFailures(h.logs());
    expect(failures).toHaveLength(2);
    for (const failure of failures) {
      expect(failure).toMatchObject({
        stage: 'send',
        reason: 'the transport did not settle the write within 30ms',
      });
    }
    expect(
      failures
        .map((line) => String(line.eventId))
        .toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(['e:0', 'e:1']);
    second.release();
  });

  test('bounds a stuck write behind a slower predecessor at the successor deadline', async () => {
    const h = sessionHarness({ eventSendTimeoutMs: 80 });
    await h.layer.start();
    h.transport.connect('c1');

    // e:0 holds the wire for 50ms; e:1 (queued behind it) then hangs. The one
    // armed deadline from e:0's turn must not end e:1's write early: e:1's
    // verdict lands at its own bound, 80ms after ITS write started.
    const first = h.transport.holdSends('c1');
    h.deliver(roomEvent('e:0'));
    h.deliver(roomEvent('e:1'));
    await first.entered;
    const second = h.transport.holdSends('c1');
    vi.advanceTimersByTime(50);
    await nextTurn();
    first.release();
    await second.entered;
    h.deliver(roomEvent('e:2'));
    await nextTurn();

    // 40ms into e:1's own 80ms bound: no verdict yet, so e:2 must not have
    // started. An implementation that lets the stale deadline fire here ends
    // e:1 early and writes e:2 within this window. The fake clock crosses
    // e:0's stale deadline without reaching e:1's own verdict.
    vi.advanceTimersByTime(40);
    await nextTurn();
    expect(
      eventFrames(h.transport, 'c1').map((frame) => frame.eventId),
    ).toEqual(['e:0', 'e:1']);
    expect(sendFailures(h.logs())).toEqual([]);

    vi.advanceTimersByTime(50);
    await nextTurn();
    const failures = sendFailures(h.logs());
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      eventId: 'e:1',
      reason: 'the transport did not settle the write within 80ms',
    });
    expect(
      eventFrames(h.transport, 'c1').map((frame) => frame.eventId),
    ).toEqual(['e:0', 'e:1']);
    second.release();
    await nextTurn();
    expect(
      eventFrames(h.transport, 'c1').map((frame) => frame.eventId),
    ).toEqual(['e:0', 'e:1', 'e:2']);
  });

  test('a timed-out event keeps its charge without reading then again', async () => {
    const h = sessionHarness({ eventSendTimeoutMs: 10 });
    await h.layer.start();
    const connection = h.transport.connect('c1');
    const gate = Promise.withResolvers<void>();
    const then = gate.promise.then.bind(gate.promise);
    let reads = 0;
    // oxlint-disable-next-line unicorn/no-thenable -- expose a second subscription to the original send
    Reflect.defineProperty(gate.promise, 'then', {
      get() {
        if (++reads > 1) throw new Error('then read twice');
        return then;
      },
    });
    connection.send = () => gate.promise;
    h.deliver(roomEvent('e:0'));
    await nextTurn();
    vi.advanceTimersByTime(10);
    await nextTurn();
    expect(reads).toBe(1);
    expect(h.layer.health().eventBacklog.frames).toBe(1);
    expect(sendFailures(h.logs())).toMatchObject([
      { reason: 'the transport did not settle the write within 10ms' },
    ]);

    gate.reject(new Error('late failure'));
    await nextTurn();
    expect(reads).toBe(1);
    expect(sendFailures(h.logs())).toHaveLength(1);
    expect(h.layer.health().eventBacklog).toEqual(EMPTY_BACKLOG);
    await h.layer.stop();
  });

  test.each([
    { outcome: 'success', sameStack: true },
    { outcome: 'success', sameStack: false },
    { outcome: 'failure', sameStack: true },
    { outcome: 'failure', sameStack: false },
  ] as const)(
    'a late $outcome after recovery $sameStack lets the next frame through',
    async ({ outcome, sameStack }) => {
      const h = sessionHarness({ eventSendTimeoutMs: 10 });
      await h.layer.start();
      h.transport.connect('c1');
      const held = h.transport.holdSends('c1');
      h.deliver(roomEvent('e:0'));
      await held.entered;

      // Let the original bound and the separate recovery window both expire,
      // leaving the writer idle while the transport still owns e:0's promise.
      vi.advanceTimersByTime(10);
      await nextTurn();
      vi.advanceTimersByTime(10);
      await nextTurn();
      expect(sendFailures(h.logs())).toHaveLength(1);

      if (outcome === 'failure') held.fail(new Error('late socket death'));
      else held.release();
      if (!sameStack) await nextTurn();
      h.deliver(roomEvent('e:1'));
      await nextTurn();

      // A successor is written once, even when it is queued in the same stack
      // that settles the old transport promise.
      expectSuccessorAfterTimeout(h);
      await h.layer.stop();
    },
  );

  test('a late send settle after the verdict is consumed, not reported twice', async () => {
    const h = sessionHarness({ eventSendTimeoutMs: 20 });
    await h.layer.start();
    h.transport.connect('c1');

    const held = h.transport.holdSends('c1');
    h.deliver(roomEvent('e:0'));
    await held.entered;
    vi.advanceTimersByTime(40);
    await nextTurn();
    expect(sendFailures(h.logs())).toHaveLength(1);

    // The socket reports failure only after the layer already ended the write:
    // a late rejection belongs to a frame the layer stopped waiting for.
    held.fail(new Error('late socket death'));
    await nextTurn();
    await nextTurn();
    expect(sendFailures(h.logs())).toHaveLength(1);

    // The late rejection released the slot, so the queue keeps moving.
    h.deliver(roomEvent('e:1'));
    await nextTurn();
    expectSuccessorAfterTimeout(h);
  });

  test('a stuck reply write is bounded and the writer keeps serving the connection', async () => {
    const h = sessionHarness({ eventSendTimeoutMs: 20 });
    await h.layer.start();
    h.transport.connect('c1');

    const held = h.transport.holdSends('c1');
    const first = h.transport.receive('c1', '{"id":"r1","method":"work"}');
    await held.entered;
    vi.advanceTimersByTime(40);
    await nextTurn();

    // The response write failed at the same bound an event frame uses; the
    // failure names no eventId because a response frame has none.
    const failures = sendFailures(h.logs());
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      connectionId: 'c1',
      reason: 'the transport did not settle the write within 20ms',
    });
    expect(failures[0]?.eventId).toBeUndefined();
    await first;

    held.release();
    const second = h.transport.receive('c1', '{"id":"r2","method":"work"}');
    await second;
    expect(
      framesOf(h.transport, 'c1').filter((frame) => frame.id === 'r2'),
    ).toHaveLength(1);
  });

  test('writes connection-target events in emission order across separate turns', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');

    h.deliver(roomEvent('e:0'));
    await nextTurn();
    h.deliver(roomEvent('e:1'));
    await nextTurn();
    h.deliver(roomEvent('e:2'));
    await nextTurn();

    expect(
      eventFrames(h.transport, 'c1').map((frame) => frame.eventId),
    ).toEqual(['e:0', 'e:1', 'e:2']);
    expect(dropLines(h.logs())).toEqual([]);
  });

  test('defers dispatch but arms no timer for an already fulfilled send', async () => {
    const h = sessionHarness();
    await h.layer.start();
    const connection = h.transport.connect('c1');
    const send = connection.send.bind(connection);
    let calls = 0;
    let timers: number | undefined;
    connection.send = (payload) => {
      calls += 1;
      // Observe the deadline before an idle drain can disarm it.
      queueMicrotask(() => {
        timers = vi.getTimerCount();
      });
      return send(payload);
    };

    h.deliver(roomEvent('e:0'));
    expect(calls).toBe(0);
    await nextTurn();
    expect(calls).toBe(1);
    expect(timers).toBe(0);
    expect(eventFrames(h.transport, 'c1')).toMatchObject([{ eventId: 'e:0' }]);
    expect(h.layer.health().eventBacklog.frames).toBe(0);
    await h.layer.stop();
  });

  test('a proxied send still fences the next event until it settles', async () => {
    const h = sessionHarness();
    await h.layer.start();
    const connection = h.transport.connect('c1');
    const send = connection.send.bind(connection);
    connection.send = (payload) => {
      const pending = send(payload);
      return new Proxy(pending, {
        get: (p, key) =>
          key === 'then' ? p.then.bind(p) : Reflect.get(p, key),
      });
    };
    const held = h.transport.holdSends('c1');
    h.deliver(roomEvent('e:0'));
    h.deliver(roomEvent('e:1'));
    await held.entered;
    await nextTurn();
    expect(h.transport.sentTo('c1')).toHaveLength(1);
    expect(h.layer.health().eventBacklog.frames).toBe(2);
    held.release();
    await nextTurn();
    expect(eventFrames(h.transport, 'c1').map((f) => f.eventId)).toEqual([
      'e:0',
      'e:1',
    ]);
    expect(h.layer.health().eventBacklog.frames).toBe(0);
    await h.layer.stop();
  });
});
