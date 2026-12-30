import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';

import { advanceTimersByTime } from 'mud-framework-test-support';

import {
  expectHandshake,
  failureOf,
  flushMicrotasks,
  harness,
  readyMessage,
  request,
  requestIds,
  requestMessages,
  serverAt,
  started,
  successMessage,
} from '../../support/ipc-executor.ts';

describe('IpcExecutor replay', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('restarts after a crash and replays the unacknowledged request', async () => {
    const h = harness({ timeoutMs: 5000 });
    const first = await started(h);

    const outcomePromise = h.executor.execute(
      request({ requestId: 'req-1', sessionId: 's1' }),
    );
    expect(requestIds(first)).toEqual(['req-1']);

    first.crash();
    await advanceTimersByTime(1);

    expect(h.servers).toHaveLength(2);
    const second = serverAt(h, 1);
    expectHandshake(second);

    second.send(readyMessage());
    await flushMicrotasks();

    // Same id, incremented replay count: the replay is the same
    // Request, not a new one.
    const [replay] = requestMessages(second);
    expect(replay?.requestId).toBe('req-1');
    expect(replay?.attemptId).toBeDefined();
    expect(replay?.attemptId).toBe(requestMessages(first)[0]?.attemptId);
    expect(replay?.replayCount).toBe(1);
    // The client correlation key is part of the same identity: when present it
    // survives the replay unchanged.
    expect(replay?.clientRequestId).toBe('client-1');
    expect(
      h
        .logs()
        .some(
          (line) =>
            line.msg === 'request replayed' &&
            line.replayCount === 1 &&
            line.sessionId === 's1',
        ),
    ).toBe(true);

    second.send(
      successMessage(replay.requestId, replay.attemptId, 'after restart'),
    );
    expect(await outcomePromise).toEqual({
      ok: true,
      result: 'after restart',
    });
    await h.executor.close();
  });

  test('an old generation can settle its replayed attempt but not a new one sent elsewhere', async () => {
    const h = harness();
    const old = await started(h);
    const original = h.executor.execute(request());
    old.crash();
    await advanceTimersByTime(1);
    const current = serverAt(h, 1);
    current.send(readyMessage());
    expect(requestIds(current)).toEqual(['req-1']);
    old.send(successMessage('req-1', 1, 'original'));
    current.send(successMessage('req-1', 1, 'replay'));
    expect(await original).toEqual({ ok: true, result: 'original' });

    const fresh = h.executor.execute(request());
    old.send(
      successMessage('req-1', 2, 'not delivered', {
        type: 'bind',
        sessionId: 'other',
      }),
    );
    current.send(successMessage('req-1', 2, 'current'));
    expect(await fresh).toEqual({ ok: true, result: 'current' });
    await h.executor.close();
  });

  test('a serving generation cannot settle an attempt buffered during a switch', async () => {
    const h = harness();
    const old = await started(h);
    const switching = h.executor.switchTo({
      spawn: () => h.makeServer({ readyOnActivate: true }),
    });
    const pending = h.executor.execute(request());
    old.send(successMessage('req-1', 1, 'not sent'));
    await switching;
    const current = serverAt(h, 1);
    expect(requestIds(old)).toEqual([]);
    expect(requestIds(current)).toEqual(['req-1']);
    current.send(successMessage('req-1', 1, 'delivered'));
    expect(await pending).toEqual({ ok: true, result: 'delivered' });
    expect(
      h.logs().filter((line) => line.msg === 'ipc message rejected'),
    ).toMatchObject([{ level: 'warn', reason: 'result without delivery' }]);
    await h.executor.close();
  });

  test('accepts a synchronous result before the request send returns', async () => {
    const h = harness();
    const server = await started(h);
    const channel = server.handle.channel;
    const send = channel.send.bind(channel);
    channel.send = (message) => {
      send(message);
      if (message.type === 'request')
        server.send(
          successMessage(message.requestId, message.attemptId, 'sync'),
        );
    };
    const pending = h.executor.execute(request());
    server.send(successMessage('req-1', 1, 'late'));
    expect(await pending).toEqual({ ok: true, result: 'sync' });
    await h.executor.close();
  });

  test('gives up with FRAMEWORK_REPLAY_EXHAUSTED after maxReplays', async () => {
    const h = harness({ timeoutMs: 5000, maxReplays: 1 });
    const first = await started(h);

    const outcomePromise = h.executor.execute(
      request({ requestId: 'req-1', sessionId: 's1' }),
    );

    first.crash();
    // The second restart pays the base backoff: `ready` no longer resets
    // the crash streak, so the first restart is immediate and later ones are not.
    await advanceTimersByTime(1);
    const second = serverAt(h, 1);
    second.send(readyMessage());
    await flushMicrotasks();
    expect(requestMessages(second)).toHaveLength(1);
    expect(requestMessages(second)[0]?.replayCount).toBe(1);

    second.crash();
    await advanceTimersByTime(100);
    const third = serverAt(h, 2);
    third.send(readyMessage());
    await flushMicrotasks();

    // Budget spent: no third delivery, a terminal state instead.
    expect(requestMessages(third)).toHaveLength(0);
    const outcome = await outcomePromise;
    expect(failureOf(outcome).code).toBe('FRAMEWORK_REPLAY_EXHAUSTED');
    expect(
      h
        .logs()
        .some(
          (line) =>
            line.msg === 'request replay exhausted' &&
            line.level === 'error' &&
            line.sessionId === 's1',
        ),
    ).toBe(true);
    await h.executor.close();
  });

  test('replays one connection in its original order', async () => {
    const h = harness({ timeoutMs: 5000 });
    const first = await started(h);

    // Two requests on c1 with a c2 request between them: the interleaving is
    // what a timed-out chain produces (the chain releases at the timeout, so
    // several unacknowledged requests can coexist on one connection).
    void h.executor.execute(request({ requestId: 'a1', connectionId: 'c1' }));
    void h.executor.execute(request({ requestId: 'b1', connectionId: 'c2' }));
    void h.executor.execute(request({ requestId: 'a2', connectionId: 'c1' }));
    expect(requestIds(first)).toEqual(['a1', 'b1', 'a2']);

    first.crash();
    await advanceTimersByTime(1);
    const second = serverAt(h, 1);
    second.send(readyMessage());
    await flushMicrotasks();

    // Grouped by connection, ascending per-connection sequence inside a group.
    expect(requestIds(second)).toEqual(['a1', 'a2', 'b1']);
    for (const message of requestMessages(second)) {
      expect(message.replayCount).toBe(1);
    }

    expect(requestMessages(second).map((message) => message.attemptId)).toEqual(
      [1, 3, 2],
    );
    for (const { requestId, attemptId } of requestMessages(second)) {
      second.send(successMessage(requestId, attemptId, null));
    }
    await h.executor.close();
  });

  test('orders a replay before a request queued during the restart', async () => {
    const h = harness({ timeoutMs: 5000 });
    const first = await started(h);

    const firstOutcome = h.executor.execute(
      request({ requestId: 'A', connectionId: 'c1' }),
    );
    expect(requestIds(first)).toEqual(['A']);

    first.crash();
    await advanceTimersByTime(1);
    const second = serverAt(h, 1);
    // Queued while the replacement is still starting: a fresh request with a
    // higher per-connection sequence than the replay.
    const secondOutcome = h.executor.execute(
      request({ requestId: 'B', connectionId: 'c1' }),
    );

    second.send(readyMessage());
    await flushMicrotasks();

    const messages = requestMessages(second);
    expect(messages.map((message) => message.requestId)).toEqual(['A', 'B']);
    expect(messages.map((message) => message.replayCount)).toEqual([1, 0]);

    second.send(successMessage('A', 1, null));
    second.send(successMessage('B', 2, null));
    expect(await Promise.all([firstOutcome, secondOutcome])).toEqual([
      { ok: true, result: null },
      { ok: true, result: null },
    ]);
    await h.executor.close();
  });

  test('logs the original receive time with the replay count', async () => {
    const h = harness({ timeoutMs: 5000, maxReplays: 2 });
    const before = Date.now();
    const first = await started(h);

    const outcomePromise = h.executor.execute(
      request({ requestId: 'req-1', sessionId: 's1' }),
    );

    first.crash();
    await advanceTimersByTime(1);
    const second = serverAt(h, 1);
    second.send(readyMessage());
    await flushMicrotasks();

    // Crash again so the same request is replayed a second time: two replay
    // lines for one request is the only way to tell "stamped once at receipt"
    // from "stamped at each replay", which a single line cannot distinguish.
    expect(h.logs().some((line) => line.msg === 'request replayed')).toBe(true);
    second.crash();
    await advanceTimersByTime(100);
    const third = serverAt(h, 2);
    third.send(readyMessage());
    await flushMicrotasks();

    const replays = h.logs().filter((line) => line.msg === 'request replayed');
    expect(replays.map((line) => line.replayCount)).toEqual([1, 2]);

    // Absolute epoch milliseconds, not the relative `durationMs`: it falls in
    // the window the request was accepted in, which is what lets the two
    // processes align their logs on the original receipt.
    const receivedAt = replays.map((line) => line.receivedAt);
    for (const stamp of receivedAt) {
      if (typeof stamp !== 'number') {
        throw new Error(
          'expected the replay log to carry a numeric receivedAt',
        );
      }
      expect(stamp).toBeGreaterThan(1_000_000_000_000);
      expect(stamp).toBeGreaterThanOrEqual(before);
      expect(stamp).toBeLessThanOrEqual(Date.now());
    }
    // The same request, stamped once: a value re-read at each replay would
    // drift forward with the restarts and break cross-process alignment.
    expect(receivedAt[0]).toBe(receivedAt[1]);

    third.send(successMessage('req-1', 1, 'after restart'));
    expect(await outcomePromise).toEqual({
      ok: true,
      result: 'after restart',
    });
    await h.executor.close();
  });

  test('resumes the flush after a mid-flush delivery failure', async () => {
    const h = harness({ timeoutMs: 5000 });
    const startPromise = h.executor.start(h.receive);
    const first = serverAt(h, 0);
    // The second delivery kills the link: the flush must stop, then replay
    // everything unsent on the replacement without dropping or duplicating.
    first.closeOnRequest(2);

    const outcomes = ['A', 'B', 'C'].map((requestId) =>
      h.executor.execute(request({ requestId, connectionId: 'c1' })),
    );

    first.send(readyMessage());
    await startPromise;
    await advanceTimersByTime(1);

    expect(requestIds(first)).toEqual(['A', 'B']);
    expect(h.servers).toHaveLength(2);

    const second = serverAt(h, 1);
    second.send(readyMessage());
    await flushMicrotasks();

    const replayed = requestMessages(second);
    expect(replayed.map((message) => message.requestId)).toEqual([
      'A',
      'B',
      'C',
    ]);
    // A and B reached the first Server (its close ran inside B's send), so both
    // are replays; C never left the Portal.
    expect(replayed.map((message) => message.replayCount)).toEqual([1, 1, 0]);

    expect(replayed.map((message) => message.attemptId)).toEqual([1, 2, 3]);
    for (const { requestId, attemptId } of replayed) {
      second.send(successMessage(requestId, attemptId, null));
    }
    const settled = await Promise.all(outcomes);
    expect(settled.every((outcome) => outcome.ok)).toBe(true);
    await h.executor.close();
  });
});
