import { describe, expect, vi, test } from 'bun:test';

import { nextTurn, rejectionOf, silentLogger } from '@fokink/mud-test-support';

import {
  Dispatcher,
  type DispatchResult,
} from '../../src/server/dispatcher.ts';
import {
  FrameworkTimeoutError,
  RequestCancelledError,
} from '../../src/shared/wire-codes.ts';
import { localExecutor } from '../fixtures/local-executor.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import {
  HookedCommitBackend,
  afterMicrotasks,
  deferred,
  parseLines,
  quietDispatcher,
} from '../support/dispatcher.ts';

/** A dispatch's settlement as one comparable value. */
async function settlementOf(
  pending: Promise<DispatchResult>,
): Promise<unknown> {
  try {
    return await pending;
  } catch (error) {
    return error instanceof RequestCancelledError
      ? { cancelled: error.code }
      : { failed: String(error) };
  }
}

describe('Dispatcher.cancel', () => {
  test('a local cancel releases its id without letting old cleanup hide the next attempt', async () => {
    const backend = new MemoryStorageBackend();
    const { dispatcher } = quietDispatcher({ backend, timeoutMs: 1000 });
    const executor = localExecutor(dispatcher);
    const request = {
      requestId: 'same:id',
      connectionId: 'c1',
      method: 'slow',
      payload: null,
    };
    const gate = deferred<void>();
    const signals: AbortSignal[] = [];
    dispatcher.register(
      'slow',
      async (ctx) => {
        signals.push(ctx.signal);
        await gate.promise;
      },
      { access: 'public' },
    );
    await executor.start(() => undefined);
    try {
      const old = executor.execute(request);
      await nextTurn();
      const cancelled = executor.cancel(request.requestId, 'TRANSPORT_CLOSED');
      const fresh = executor.execute(request);
      await cancelled;
      expect(await old).toMatchObject({
        ok: false,
        error: { code: 'TRANSPORT_CLOSED' },
      });
      await nextTurn();
      expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
      await executor.cancel(request.requestId, 'FRAMEWORK_TIMEOUT');
      expect(await fresh).toMatchObject({
        ok: false,
        error: { code: 'FRAMEWORK_TIMEOUT' },
      });
      expect(signals.map((signal) => signal.reason)).toEqual([
        'TRANSPORT_CLOSED',
        'FRAMEWORK_TIMEOUT',
      ]);
    } finally {
      gate.resolve();
      await nextTurn();
      await executor.close();
    }
    expect(backend.stats()).toEqual({ committed: 0, rolledBack: 2 });
  });

  test('direct dispatch accepts an exact cancel from its logger before authorization', async () => {
    const backend = new MemoryStorageBackend();
    const logger = silentLogger();
    const accepted: boolean[] = [];
    let authorized = false;
    logger.child = (fields) => {
      if (fields.requestId === 'r') {
        accepted.push(dispatcher.cancel('r', 'TRANSPORT_CLOSED', 1));
        accepted.push(dispatcher.cancel('r', 'FRAMEWORK_TIMEOUT', 1));
      }
      return logger;
    };
    const dispatcher = new Dispatcher({
      backend,
      logger,
      timeoutMs: 1000,
      authorize: () => {
        authorized = true;
        return true;
      },
    });
    dispatcher.register('echo', async () => 'ok', { access: 'public' });
    const result = await settlementOf(
      dispatcher.dispatch('echo', null, { requestId: 'r', attemptId: 1 }),
    );
    expect(accepted).toEqual([true, false]);
    expect(result).toEqual({ cancelled: 'TRANSPORT_CLOSED' });
    expect(authorized).toBe(false);
    expect(backend.stats()).toEqual({ committed: 0, rolledBack: 0 });
    expect(dispatcher.execution.pending.pendingRequests).toBe(0);
  });

  test.each(['missing session', 'unknown method', 'throwing capabilities'])(
    'an accepted cancel wins over %s before execution starts',
    async (failure) => {
      const backend = new MemoryStorageBackend();
      const logger = silentLogger();
      const dispatcher = new Dispatcher({ backend, logger, timeoutMs: 1000 });
      const accepted: boolean[] = [];
      const cancel = () => {
        accepted.push(dispatcher.cancel('r', 'TRANSPORT_CLOSED', 1));
      };
      if (failure === 'throwing capabilities') {
        backend.capabilities = () => {
          cancel();
          throw new Error('capabilities failed');
        };
      } else {
        logger.child = (fields) => {
          if (fields.requestId === 'r') cancel();
          return logger;
        };
      }
      let ran = false;
      dispatcher.register('private', async () => {
        ran = true;
      });
      const method = failure === 'unknown method' ? 'unknown' : 'private';
      const result = await settlementOf(
        dispatcher.dispatch(method, null, {
          requestId: 'r',
          attemptId: 1,
          sessionId: failure === 'throwing capabilities' ? 's' : undefined,
        }),
      );
      expect(accepted).toEqual([true]);
      expect(result).toEqual({ cancelled: 'TRANSPORT_CLOSED' });
      expect(ran).toBe(false);
      expect(backend.stats()).toEqual({ committed: 0, rolledBack: 0 });
      expect(dispatcher.execution.pending.pendingRequests).toBe(0);
    },
  );

  test('cancel rejects later writes and rolls the transaction back', async () => {
    const backend = new MemoryStorageBackend();
    const { dispatcher } = quietDispatcher({ backend, timeoutMs: 1000 });
    const entered = deferred<void>();
    const release = deferred<void>();
    const handlerDone = deferred<void>();
    let writeError = '';

    dispatcher.register(
      'slow',
      async (ctx) => {
        entered.resolve();
        await release.promise;
        try {
          await ctx.storage.execute('INSERT 1');
          writeError = 'write was accepted';
        } catch (error) {
          writeError = error instanceof Error ? error.message : String(error);
        }
        handlerDone.resolve();
        return 'late result';
      },
      { access: 'public' },
    );

    const pending = dispatcher.dispatch('slow', null, {
      attemptId: 1,
      requestId: 'r1',
    });
    await entered.promise;
    expect(dispatcher.cancel('r1', 'TRANSPORT_CLOSED', 1)).toBe(true);
    const error = await rejectionOf(pending);
    release.resolve();
    // The rollback happens only when the abandoned handler returns.
    await handlerDone.promise;
    await nextTurn();

    expect(error).toBeInstanceOf(RequestCancelledError);
    if (error instanceof RequestCancelledError) {
      expect(error.code).toBe('TRANSPORT_CLOSED');
      expect(error.requestId).toBe('r1');
    }
    expect(writeError).toMatch(/expired/);
    expect(backend.stats()).toEqual({ committed: 0, rolledBack: 1 });
  });

  test('cancel settles the dispatch promise and logs at warn', async () => {
    const backend = new MemoryStorageBackend();
    const lines: string[] = [];
    const { dispatcher } = quietDispatcher({ backend, timeoutMs: 1000 }, lines);
    const entered = deferred<void>();
    const release = deferred<void>();
    const handlerDone = deferred<void>();

    dispatcher.register(
      'slow',
      async () => {
        entered.resolve();
        await release.promise;
        handlerDone.resolve();
        return 'late';
      },
      { access: 'public' },
    );

    const pending = dispatcher.dispatch('slow', null, {
      attemptId: 1,
      requestId: 'r2',
    });
    await entered.promise;
    dispatcher.cancel('r2', 'FRAMEWORK_TIMEOUT', 1);

    const error = await rejectionOf(pending);
    release.resolve();
    await handlerDone.promise;

    expect(error).toBeInstanceOf(RequestCancelledError);
    const cancelled = parseLines(lines).filter(
      (entry) => entry.msg === 'request cancelled',
    );
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toMatchObject({
      level: 'warn',
      requestId: 'r2',
      code: 'FRAMEWORK_TIMEOUT',
    });
    expect(cancelled[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(cancelled[0]?.durationMs)).toBe(true);
  });

  test('cancel returns false for a request that already finished', async () => {
    const backend = new MemoryStorageBackend();
    const { dispatcher } = quietDispatcher({ backend, timeoutMs: 1000 });
    dispatcher.register('echo', async (_ctx, payload) => payload, {
      access: 'public',
    });

    await dispatcher.dispatch('echo', 'hi', {
      attemptId: 1,
      requestId: 'done',
    });

    expect(dispatcher.cancel('done', 'TRANSPORT_CLOSED', 1)).toBe(false);
    // An id that never arrived is the same case: nothing to undo.
    expect(dispatcher.cancel('never-seen', 'TRANSPORT_CLOSED', 1)).toBe(false);
    expect(backend.stats()).toEqual({ committed: 1, rolledBack: 0 });
  });

  test('a handler that returns normally after a cancel still rolls back', async () => {
    const backend = new MemoryStorageBackend();
    const { dispatcher } = quietDispatcher({ backend, timeoutMs: 1000 });
    const entered = deferred<void>();
    const release = deferred<void>();
    const handlerDone = deferred<void>();

    dispatcher.register(
      'write-then-return',
      async (ctx) => {
        await ctx.storage.execute('INSERT 1');
        entered.resolve();
        await release.promise;
        handlerDone.resolve();
        return 'looks successful';
      },
      { access: 'public' },
    );

    const pending = dispatcher.dispatch('write-then-return', null, {
      attemptId: 1,
      requestId: 'r3',
    });
    await entered.promise;
    dispatcher.cancel('r3', 'TRANSPORT_CLOSED', 1);
    release.resolve();

    const error = await rejectionOf(pending);
    await handlerDone.promise;
    await nextTurn();

    expect(error).toBeInstanceOf(RequestCancelledError);
    // The write happened before the cancel, but the commit must not.
    expect(backend.stats()).toEqual({ committed: 0, rolledBack: 1 });
  });

  test('logs CANCEL_LOST_TO_COMMIT when the cancel lands after the handler returned', async () => {
    let accepted: boolean | undefined;
    const backend = new HookedCommitBackend(() => {
      accepted = dispatcher.cancel('r-commit', 'FRAMEWORK_TIMEOUT', 1);
    });
    const lines: string[] = [];
    const { dispatcher } = quietDispatcher({ backend, timeoutMs: 1000 }, lines);
    dispatcher.register('quick', async () => 'ok', { access: 'public' });

    const error = await rejectionOf(
      dispatcher.dispatch('quick', null, {
        attemptId: 1,
        requestId: 'r-commit',
      }),
    );
    await nextTurn();

    expect(error).toBeInstanceOf(RequestCancelledError);
    expect(accepted).toBe(true);
    // The commit is real, and the log must distinguish it from a rollback.
    expect(backend.stats()).toEqual({ committed: 1, rolledBack: 0 });
    const lost = parseLines(lines).filter(
      (entry) => entry.code === 'CANCEL_LOST_TO_COMMIT',
    );
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({
      level: 'warn',
      msg: 'transaction committed but the request ended as a timeout or cancel',
      requestId: 'r-commit',
    });
    expect(lost[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(lost[0]?.durationMs)).toBe(true);
  });

  test('an accepted cancel stays the only outcome after the transaction settled', async () => {
    // The cancel is swept across the microtasks after the handler returns, so
    // the window between the transaction settling and the dispatcher acting on
    // it is hit whatever the exact hop count is.
    const landed = new Set<string>();
    for (let hops = 0; hops <= 10; hops += 1) {
      const backend = new MemoryStorageBackend();
      const { dispatcher, lines } = quietDispatcher({
        backend,
        timeoutMs: 1000,
      });
      let accepted: boolean | undefined;
      let committedFirst = false;
      dispatcher.register(
        'commit',
        (ctx) => {
          ctx.bindSession('session-1');
          ctx.emit('committed', null);
          afterMicrotasks(hops, () => {
            committedFirst = backend.stats().committed === 1;
            accepted = dispatcher.cancel(ctx.requestId, 'TRANSPORT_CLOSED', 1);
          });
          return Promise.resolve('done');
        },
        { access: 'public', mayChangeSession: true },
      );

      const settlement = await settlementOf(
        dispatcher.dispatch('commit', null, {
          attemptId: 1,
          requestId: `r-${hops}`,
          connectionId: 'conn-1',
        }),
      );
      await nextTurn();
      if (accepted === undefined) {
        throw new Error(`the cancel at hop ${hops} never ran`);
      }
      if (accepted) {
        landed.add(committedFirst ? 'after commit' : 'before commit');
      } else {
        landed.add('after settlement');
      }

      // One terminal state per request: an accepted cancel leaves nothing of
      // the success path, a refused one leaves all of it.
      expect({ hops, settlement }).toEqual({
        hops,
        settlement: accepted
          ? { cancelled: 'TRANSPORT_CLOSED' }
          : {
              result: 'done',
              sessionChange: { type: 'bind', sessionId: 'session-1' },
              events: [
                {
                  targets: [{ kind: 'connection', connectionId: 'conn-1' }],
                  event: 'committed',
                  payload: null,
                },
              ],
            },
      });
      // A commit under an accepted cancel is durable, so it is logged once.
      const lostCommits = parseLines(lines).filter(
        (entry) => entry.code === 'CANCEL_LOST_TO_COMMIT',
      ).length;
      expect({ hops, lostCommits }).toEqual({
        hops,
        lostCommits: accepted ? backend.stats().committed : 0,
      });
    }
    // The sweep spans the whole window, from before the commit to after the
    // request settled.
    expect(landed).toEqual(
      new Set(['before commit', 'after commit', 'after settlement']),
    );
  });

  test('logs nothing when the transaction commits before any cancel', async () => {
    const backend = new HookedCommitBackend(() => undefined);
    const lines: string[] = [];
    const { dispatcher } = quietDispatcher({ backend, timeoutMs: 1000 }, lines);

    dispatcher.register('quick', () => Promise.resolve('ok'), {
      access: 'public',
    });

    await dispatcher.dispatch('quick', null, {
      attemptId: 1,
      requestId: 'r-plain',
    });
    await nextTurn();

    expect(backend.stats()).toEqual({ committed: 1, rolledBack: 0 });
    expect(
      parseLines(lines).filter(
        (entry) => entry.code === 'CANCEL_LOST_TO_COMMIT',
      ),
    ).toHaveLength(0);
  });

  test('a timeout from an earlier dispatch with the same key cannot evict its successor', async () => {
    vi.useFakeTimers();
    try {
      const backend = new MemoryStorageBackend();
      const { dispatcher } = quietDispatcher({ backend, timeoutMs: 1000 });
      const firstEntered = deferred<void>();
      const secondEntered = deferred<void>();
      const release = deferred<void>();
      let calls = 0;

      dispatcher.register(
        'slow',
        async () => {
          calls += 1;
          (calls === 1 ? firstEntered : secondEntered).resolve();
          await release.promise;
          return calls;
        },
        { access: 'public' },
      );

      // Reuse both ids: the second `set` overwrites the first's map entry.
      const first = dispatcher.dispatch('slow', null, {
        attemptId: 1,
        requestId: 'X',
        timeoutMs: 15,
      });
      await firstEntered.promise;
      const second = dispatcher.dispatch('slow', null, {
        attemptId: 1,
        requestId: 'X',
      });
      await secondEntered.promise;

      // The first's timer fires while the second is still running. Deleting the
      // entry unconditionally would leave the second uncancellable.
      vi.advanceTimersByTime(15);
      const firstError = await rejectionOf(first);
      expect(firstError).toBeInstanceOf(FrameworkTimeoutError);

      expect(dispatcher.cancel('X', 'TRANSPORT_CLOSED', 1)).toBe(true);
      release.resolve();
      const secondError = await rejectionOf(second);

      expect(secondError).toBeInstanceOf(RequestCancelledError);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a second cancel is a no-op and does not throw', async () => {
    const backend = new MemoryStorageBackend();
    const { dispatcher } = quietDispatcher({ backend, timeoutMs: 1000 });
    const entered = deferred<void>();
    const release = deferred<void>();
    const handlerDone = deferred<void>();

    dispatcher.register(
      'slow',
      async () => {
        entered.resolve();
        await release.promise;
        handlerDone.resolve();
        return 'late';
      },
      { access: 'public' },
    );

    const pending = dispatcher.dispatch('slow', null, {
      attemptId: 1,
      requestId: 'r2',
    });
    await entered.promise;
    expect(dispatcher.cancel('r2', 'TRANSPORT_CLOSED', 1)).toBe(true);
    expect(() => dispatcher.cancel('r2', 'TRANSPORT_CLOSED', 1)).not.toThrow();
    expect(dispatcher.cancel('r2', 'TRANSPORT_CLOSED', 1)).toBe(false);

    await rejectionOf(pending);
    release.resolve();
    await handlerDone.promise;
  });
});
