import { describe, expect, vi, test } from 'bun:test';

import { nextTurn, tick } from 'mud-framework-test-support';

import { startRunner } from '../support/request-runner.ts';
import { requestMessage } from '../support/server-process.ts';

describe('RequestRunner requestId reuse', () => {
  test.each([
    ['a new attempt', 2, 0, 'new'],
    ['a replay after settlement', 1, 1, 'old'],
  ] as const)(
    'accepts %s from a synchronous result callback',
    async (_case, attemptId, replayCount, payload) => {
      const harness = startRunner(1000, undefined, {
        send: () => {
          if (harness.sent.length === 1) {
            harness.runner.accept(
              requestMessage({ attemptId, replayCount, payload }),
            );
          }
          return true;
        },
      });
      harness.register('echo', async (_ctx, value) => value, {
        access: 'public',
      });

      harness.runner.accept(requestMessage({ attemptId: 1, payload: 'old' }));
      await tick();

      expect(harness.sent).toEqual([
        {
          type: 'result',
          requestId: 'req-1',
          attemptId: 1,
          ok: true,
          result: 'old',
        },
        {
          type: 'result',
          requestId: 'req-1',
          attemptId,
          ok: true,
          result: payload,
        },
      ]);
      expect(harness.backend.stats()).toEqual({ committed: 2, rolledBack: 0 });
      expect(harness.runner.pending).toBe(0);
      expect(harness.dispatcher.execution.pending.pendingRequests).toBe(0);
    },
  );

  test('a new admission can overtake the old cancel without stealing it or replaying either attempt', async () => {
    const harness = startRunner();
    const gate = Promise.withResolvers<void>();
    const started: unknown[] = [];
    const aborted: unknown[] = [];
    harness.register(
      'echo',
      async (ctx, payload) => {
        started.push(payload);
        ctx.signal.addEventListener('abort', () => aborted.push(payload));
        await gate.promise;
        return payload;
      },
      { access: 'public' },
    );
    const old = requestMessage({ attemptId: 1, payload: 'old' });
    const fresh = requestMessage({ attemptId: 2, payload: 'new' });
    harness.runner.accept(old);
    await tick();
    // Portal settled the old request locally. A synchronous send can deliver
    // its replacement before forwarding the old cancel to this Server.
    harness.runner.accept(fresh);
    await tick();
    const pending = harness.dispatcher.execution.pending.requestIds;
    for (const message of [old, fresh]) {
      harness.runner.accept({ ...message, replayCount: 1 });
      harness.runner.accept({ ...message, replayCount: 2 });
    }
    harness.runner.cancel({
      type: 'cancel',
      requestId: 'req-1',
      attemptId: 1,
      code: 'TRANSPORT_CLOSED',
    });
    await tick();
    const remaining = harness.runner.pending;
    gate.resolve();
    await tick();

    expect(started).toEqual(['old', 'new']);
    expect(aborted).toEqual(['old']);
    expect(pending).toEqual(['req-1', 'req-1']);
    expect(remaining).toBe(1);
    expect(harness.runner.pending).toBe(0);
    expect(
      harness
        .logs()
        .filter((line) => line.code === 'DUPLICATE_REQUEST')
        .map((line) => line.replayCount),
    ).toEqual([1, 1]);
    expect(harness.sent).toEqual([
      {
        type: 'result',
        requestId: 'req-1',
        attemptId: 2,
        ok: true,
        result: 'new',
      },
    ]);
    expect(harness.backend.stats()).toEqual({ committed: 1, rolledBack: 1 });
  });

  test('after the old deadline only an exact cancel can abort the new attempt', async () => {
    const harness = startRunner();
    const gate = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    harness.register(
      'echo',
      async (ctx) => {
        signals.push(ctx.signal);
        await gate.promise;
      },
      { access: 'public' },
    );
    const cancel = {
      type: 'cancel',
      requestId: 'req-1',
      attemptId: 1,
      code: 'TRANSPORT_CLOSED',
    } as const;
    vi.useFakeTimers();
    try {
      harness.runner.accept(requestMessage({ attemptId: 1, timeoutMs: 10 }));
      harness.runner.accept(requestMessage({ attemptId: 2 }));
      await nextTurn();
      harness.runner.cancel({ ...cancel, attemptId: 3 });
      expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);

      vi.advanceTimersByTime(10);
      await nextTurn();
      harness.runner.cancel(cancel);
      expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
      expect(harness.runner.pending).toBe(1);
      harness.runner.cancel({ ...cancel, attemptId: 2 });
    } finally {
      gate.resolve();
      vi.useRealTimers();
    }
    await tick();

    expect(signals.map((signal) => signal.reason)).toEqual([
      'timeout',
      'TRANSPORT_CLOSED',
    ]);
    expect(harness.sent).toHaveLength(1);
    expect(harness.sent[0]).toMatchObject({
      type: 'result',
      requestId: 'req-1',
      attemptId: 1,
      ok: false,
      error: { code: 'FRAMEWORK_TIMEOUT' },
    });
    expect(harness.backend.stats()).toEqual({ committed: 0, rolledBack: 2 });
  });

  test('same-batch cancellation skips only the old request and leaves the new one cancellable', async () => {
    const harness = startRunner();
    const gate = Promise.withResolvers<void>();
    const started: unknown[] = [];
    harness.register(
      'echo',
      async (_ctx, payload) => {
        started.push(payload);
        await gate.promise;
        return payload;
      },
      { access: 'public' },
    );
    const cancel = {
      type: 'cancel',
      requestId: 'req-1',
      attemptId: 1,
      code: 'FRAMEWORK_TIMEOUT',
    } as const;

    harness.runner.accept(requestMessage({ attemptId: 1, payload: 'old' }));
    harness.runner.cancel(cancel);
    harness.runner.accept(requestMessage({ attemptId: 2, payload: 'new' }));
    await tick();
    harness.runner.cancel({ ...cancel, attemptId: 2 });
    gate.resolve();
    await tick();

    expect(started).toEqual(['new']);
    expect(harness.sent).toEqual([]);
    expect(harness.backend.stats()).toEqual({ committed: 0, rolledBack: 1 });
  });

  test('accepts a new attempt immediately after cancel while the old handler is still running', async () => {
    const harness = startRunner();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    harness.register(
      'echo',
      async (_ctx, payload) => {
        if (payload === 'old') {
          entered.resolve();
          await gate.promise;
        }
        return payload;
      },
      { access: 'public' },
    );

    harness.runner.accept(requestMessage({ attemptId: 1, payload: 'old' }));
    await entered.promise;
    harness.runner.cancel({
      type: 'cancel',
      requestId: 'req-1',
      attemptId: 1,
      code: 'TRANSPORT_CLOSED',
    });
    harness.runner.accept(requestMessage({ attemptId: 2, payload: 'new' }));
    await tick();
    const beforeRelease = [...harness.sent];
    gate.resolve();
    await tick();

    expect(
      harness.logs().filter((line) => line.code === 'DUPLICATE_REQUEST'),
    ).toEqual([]);
    expect(beforeRelease).toEqual([
      {
        type: 'result',
        requestId: 'req-1',
        attemptId: 2,
        ok: true,
        result: 'new',
      },
    ]);
    expect(harness.sent).toEqual(beforeRelease);
    expect(harness.backend.stats()).toEqual({ committed: 1, rolledBack: 1 });
  });
});
