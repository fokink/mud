import { describe, expect, spyOn, test, vi } from 'bun:test';

import {
  nextTurn,
  rejectionOf,
  withFakeTimers,
} from '@fokink/mud-test-support';

import type { DispatchResult } from '../../src/server/dispatcher.ts';
import {
  BusinessError,
  FrameworkTimeoutError,
  RequestCancelledError,
} from '../../src/shared/wire-codes.ts';
import { read } from '../../src/storage/types.ts';
import type {
  StorageBackend,
  StorageTransaction,
} from '../../src/storage/types.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import {
  HookedCommitBackend,
  deferred,
  fakeCapabilities,
  noOpTransaction,
  parseLines,
  quietDispatcher,
} from '../support/dispatcher.ts';
import {
  DEADLINE_START_MS,
  DEADLINE_TIMEOUT_MS,
} from './dispatcher.timeout.clock.ts';

const DISCARDED_FAILURE_MSG =
  'transaction failed but the request ended as a timeout or cancel';

/**
 * Dispatches a committing handler whose transaction settles `settledAtOffsetMs`
 * after the dispatcher recorded `startedAt`; with `commitError` the COMMIT
 * fails at that instant instead of committing.
 *
 * The dispatcher reads `performance.now()` for `startedAt`, `deadlineAt` and
 * the settlement time, so a stubbed clock pins all three and makes the boundary
 * reachable exactly. Real time never advances, so the deadline timer cannot
 * fire: only the post-race settlement check can time the request out.
 */
async function dispatchAt(
  settledAtOffsetMs: number,
  commitError?: Error,
): Promise<{
  result: DispatchResult | undefined;
  error: Error | undefined;
  stats: { committed: number; rolledBack: number };
  lostCommits: number;
  timeouts: number;
  aborted: boolean | undefined;
  /** Debug lines for a transaction failure the request's terminal state replaced. */
  discarded: Record<string, unknown>[];
}> {
  const clock = { now: DEADLINE_START_MS };
  const backend = new HookedCommitBackend(() => {
    clock.now = DEADLINE_START_MS + settledAtOffsetMs;
  }, commitError);
  const lines: string[] = [];
  const spy = spyOn(performance, 'now').mockImplementation(() => clock.now);
  try {
    const { dispatcher } = quietDispatcher(
      { backend, timeoutMs: DEADLINE_TIMEOUT_MS },
      lines,
      'debug',
    );
    let signal: AbortSignal | undefined;
    dispatcher.register(
      'commit-at',
      async (ctx) => {
        signal = ctx.signal;
        ctx.bindSession('session-1');
        ctx.emit('committed', { ok: true });
        return 'done';
      },
      { access: 'public', mayChangeSession: true },
    );
    let result: DispatchResult | undefined;
    let error: Error | undefined;
    try {
      result = await dispatcher.dispatch('commit-at', null, { attemptId: 1 });
    } catch (caught) {
      error = caught instanceof Error ? caught : new Error(String(caught));
    }
    const entries = parseLines(lines);
    return {
      result,
      error,
      stats: backend.stats(),
      lostCommits: entries.filter(
        (entry) => entry.code === 'CANCEL_LOST_TO_COMMIT',
      ).length,
      timeouts: entries.filter((entry) => entry.msg === 'request timed out')
        .length,
      aborted: signal?.aborted,
      discarded: entries.filter((entry) => entry.msg === DISCARDED_FAILURE_MSG),
    };
  } finally {
    spy.mockRestore();
  }
}

describe('Dispatcher.timeout', () => {
  test('fails the request at the timeout and invalidates later writes', async () => {
    await withFakeTimers(async () => {
      const backend = new MemoryStorageBackend();
      const { dispatcher } = quietDispatcher({ backend, timeoutMs: 10 });
      const entered = deferred<void>();
      const release = deferred<void>();
      const handlerDone = deferred<void>();
      let lateWriteError = '';

      dispatcher.register(
        'slow',
        async (ctx) => {
          entered.resolve();
          await release.promise;
          try {
            await ctx.storage.execute('INSERT 1');
            lateWriteError = 'write was accepted';
          } catch (error) {
            lateWriteError =
              error instanceof Error ? error.message : String(error);
          }
          handlerDone.resolve();
          return 'late result';
        },
        { access: 'public' },
      );

      const pending = dispatcher.dispatch('slow', null, { attemptId: 1 });
      await entered.promise;
      vi.advanceTimersByTime(10);
      const error = await rejectionOf(pending);
      release.resolve();
      await handlerDone.promise;
      await nextTurn();

      expect(error).toBeInstanceOf(FrameworkTimeoutError);
      expect(lateWriteError).toMatch(/expired/);
      expect(backend.stats()).toEqual({ committed: 0, rolledBack: 1 });
    });
  });

  test.each(['timed out', 'cancelled'] as const)(
    'expiry takes precedence over a failed write when the request is %s',
    async (terminal) => {
      await withFakeTimers(async () => {
        const backend = new MemoryStorageBackend({
          capabilities: { transactions: 'none' },
          handler: () => {
            throw new Error('disk full');
          },
        });
        const { dispatcher } = quietDispatcher({ backend, timeoutMs: 10 });
        const entered = deferred<StorageTransaction>();
        const release = deferred<void>();
        dispatcher.register(
          'slow',
          async ({ storage }) => {
            await rejectionOf(storage.write('first write'));
            entered.resolve(storage);
            await release.promise;
          },
          { access: 'public' },
        );

        const pending = rejectionOf(
          dispatcher.dispatch('slow', null, {
            attemptId: 1,
            requestId: 'slow',
          }),
        );
        const storage = await entered.promise;
        try {
          if (terminal === 'timed out') {
            vi.advanceTimersByTime(10);
          } else {
            expect(dispatcher.cancel('slow', 'TRANSPORT_CLOSED', 1)).toBe(true);
          }
          expect(await pending).toBeInstanceOf(
            terminal === 'timed out'
              ? FrameworkTimeoutError
              : RequestCancelledError,
          );
          expect(
            (await rejectionOf(storage.read(read('late read')))).message,
          ).toMatch(/transaction expired/);
          expect(
            (await rejectionOf(storage.write('late write'))).message,
          ).toMatch(/transaction expired/);
        } finally {
          release.resolve();
          await backend.close();
        }
      });
    },
  );

  test('times out when a synchronous COMMIT outlives the deadline', async () => {
    // The clock moves only when the COMMIT settles, as it would for a COMMIT
    // that holds the event loop, so real time cannot change the outcome.
    const clock = { now: DEADLINE_START_MS };
    const backend = new HookedCommitBackend(() => {
      clock.now = DEADLINE_START_MS + DEADLINE_TIMEOUT_MS + 30;
    });
    const spy = spyOn(performance, 'now').mockImplementation(() => clock.now);
    try {
      // `session change recorded` is a debug line.
      const { dispatcher, lines } = quietDispatcher(
        { backend, timeoutMs: DEADLINE_TIMEOUT_MS },
        [],
        'debug',
      );
      dispatcher.register(
        'commit-block',
        async (ctx) => {
          ctx.bindSession('session-1');
          ctx.emit('committed', { ok: true });
          return 'done';
        },
        { access: 'public', mayChangeSession: true },
      );

      const error = await rejectionOf(
        dispatcher.dispatch('commit-block', null, {
          attemptId: 1,
          requestId: 'r-busy-commit',
        }),
      );

      // The COMMIT cannot be aborted, but the request must still end as a
      // timeout: the deadline passed before the transaction settled.
      expect(error).toBeInstanceOf(FrameworkTimeoutError);
      if (error instanceof FrameworkTimeoutError) {
        expect(error.requestId).toBe('r-busy-commit');
        expect(error.code).toBe('FRAMEWORK_TIMEOUT');
        expect(error.timeoutMs).toBe(DEADLINE_TIMEOUT_MS);
      }
      // The commit is durable, so the log must say so instead of implying a
      // rollback.
      expect(backend.stats()).toEqual({ committed: 1, rolledBack: 0 });
      const entries = parseLines(lines);
      expect(
        entries.filter((entry) => entry.msg === 'request timed out'),
      ).toHaveLength(1);
      const lost = entries.filter(
        (entry) => entry.code === 'CANCEL_LOST_TO_COMMIT',
      );
      expect(lost).toHaveLength(1);
      expect(lost[0]).toMatchObject({
        level: 'warn',
        requestId: 'r-busy-commit',
        msg: 'transaction committed but the request ended as a timeout or cancel',
      });
      // The buffered session change and event belong to the success path; the
      // timeout outcome must not hand either back.
      expect(
        entries.filter((entry) => entry.msg === 'session change recorded'),
      ).toHaveLength(0);
      // The request is already terminal, so a later cancel has nothing to
      // accept.
      expect(dispatcher.cancel('r-busy-commit', 'TRANSPORT_CLOSED', 1)).toBe(
        false,
      );
    } finally {
      spy.mockRestore();
    }
  });

  test('times out when a synchronous COMMIT outlives the deadline and then fails', async () => {
    // The clock moves only when the COMMIT settles, as it would for a COMMIT
    // that holds the event loop, so real time cannot change the outcome.
    const clock = { now: DEADLINE_START_MS };
    const backend = new HookedCommitBackend(() => {
      clock.now = DEADLINE_START_MS + DEADLINE_TIMEOUT_MS + 30;
    }, new Error('commit failed'));
    const spy = spyOn(performance, 'now').mockImplementation(() => clock.now);
    try {
      const { dispatcher, lines } = quietDispatcher({
        backend,
        timeoutMs: DEADLINE_TIMEOUT_MS,
      });
      let signal: AbortSignal | undefined;
      dispatcher.register(
        'commit-fail',
        async (ctx) => {
          signal = ctx.signal;
          ctx.emit('never.sent', null);
          return 'done';
        },
        { access: 'public' },
      );

      const error = await rejectionOf(
        dispatcher.dispatch('commit-fail', null, {
          attemptId: 1,
          requestId: 'r-commit-fail',
        }),
      );

      // The deadline passed while the COMMIT held the event loop, so the
      // failure it then reports is not the request's outcome: the timeout is.
      expect(error).toBeInstanceOf(FrameworkTimeoutError);
      expect(error).toMatchObject({
        code: 'FRAMEWORK_TIMEOUT',
        requestId: 'r-commit-fail',
        timeoutMs: DEADLINE_TIMEOUT_MS,
      });
      expect(signal?.aborted).toBe(true);
      expect(signal?.reason).toBe('timeout');
      expect(backend.stats()).toEqual({ committed: 0, rolledBack: 1 });
      const entries = parseLines(lines);
      const timedOut = entries.filter(
        (entry) => entry.msg === 'request timed out',
      );
      expect(timedOut).toHaveLength(1);
      expect(timedOut[0]).toMatchObject({
        level: 'warn',
        requestId: 'r-commit-fail',
        method: 'commit-fail',
        timeoutMs: DEADLINE_TIMEOUT_MS,
      });
      // Nothing committed, so there is no lost commit to report.
      expect(
        entries.filter((entry) => entry.code === 'CANCEL_LOST_TO_COMMIT'),
      ).toHaveLength(0);
      expect(dispatcher.cancel('r-commit-fail', 'TRANSPORT_CLOSED', 1)).toBe(
        false,
      );
    } finally {
      spy.mockRestore();
    }
  });

  test('a commit that finishes before the deadline still succeeds', async () => {
    // The COMMIT takes 10ms on the pinned clock and still settles well before
    // the deadline: a slow COMMIT is not a late one.
    const clock = { now: DEADLINE_START_MS };
    const backend = new HookedCommitBackend(() => {
      clock.now = DEADLINE_START_MS + 10;
    });
    const spy = spyOn(performance, 'now').mockImplementation(() => clock.now);
    try {
      const { dispatcher, lines } = quietDispatcher({
        backend,
        timeoutMs: DEADLINE_TIMEOUT_MS,
      });
      dispatcher.register(
        'commit-ok',
        async (ctx) => {
          ctx.bindSession('session-1');
          ctx.emit('committed', { ok: true });
          return 'done';
        },
        { access: 'public', mayChangeSession: true },
      );

      expect(
        await dispatcher.dispatch('commit-ok', null, {
          attemptId: 1,
          connectionId: 'conn-1',
        }),
      ).toEqual({
        result: 'done',
        sessionChange: { type: 'bind', sessionId: 'session-1' },
        events: [
          {
            targets: [{ kind: 'connection', connectionId: 'conn-1' }],
            event: 'committed',
            payload: { ok: true },
          },
        ],
      });
      expect(backend.stats()).toEqual({ committed: 1, rolledBack: 0 });
      expect(
        parseLines(lines).filter(
          (entry) => entry.code === 'CANCEL_LOST_TO_COMMIT',
        ),
      ).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  describe('commit settlement against the deadline', () => {
    test('settling exactly at the deadline is a timeout', async () => {
      const { result, error, stats, lostCommits } = await dispatchAt(1_000);

      // `>=`, not `>`: a settlement the dispatcher only sees at the deadline is
      // treated as late. The commit is durable, so it must be logged as lost,
      // and no result, session change or event may reach the caller.
      expect(result).toBeUndefined();
      expect(error).toBeInstanceOf(FrameworkTimeoutError);
      expect(stats).toEqual({ committed: 1, rolledBack: 0 });
      expect(lostCommits).toBe(1);
    });

    test('settling one millisecond before the deadline succeeds', async () => {
      const { result, error, stats, lostCommits } = await dispatchAt(999);

      expect(error).toBeUndefined();
      expect(result).toEqual({
        result: 'done',
        sessionChange: { type: 'bind', sessionId: 'session-1' },
        events: [
          {
            targets: [{ kind: 'connection', connectionId: '' }],
            event: 'committed',
            payload: { ok: true },
          },
        ],
      });
      expect(stats).toEqual({ committed: 1, rolledBack: 0 });
      expect(lostCommits).toBe(0);
    });

    test('a COMMIT failing exactly at the deadline is a timeout', async () => {
      const { result, error, stats, lostCommits, timeouts, aborted } =
        await dispatchAt(1_000, new Error('commit failed'));

      // The same `>=` as a commit: a failure first seen at the deadline belongs
      // to a request that already timed out.
      expect(result).toBeUndefined();
      expect(error).toBeInstanceOf(FrameworkTimeoutError);
      expect(stats).toEqual({ committed: 0, rolledBack: 1 });
      expect(lostCommits).toBe(0);
      expect(timeouts).toBe(1);
      expect(aborted).toBe(true);
    });

    test('logs at debug the COMMIT failure a timeout replaced', async () => {
      const replaced = await dispatchAt(1_000, new Error('commit failed'));
      const kept = await dispatchAt(999, new Error('commit failed'));

      // The timeout carries no trace of why the COMMIT failed, so the failure
      // itself is logged; one that stays the outcome is reported with it.
      expect(replaced.error).toBeInstanceOf(FrameworkTimeoutError);
      expect(replaced.discarded).toHaveLength(1);
      expect(replaced.discarded[0]).toMatchObject({
        level: 'debug',
        reason: 'commit failed',
      });
      expect(kept.discarded).toEqual([]);
    });

    test('a COMMIT failing one millisecond before the deadline keeps its error', async () => {
      const failure = new Error('commit failed');
      const { result, error, timeouts, aborted } = await dispatchAt(
        999,
        failure,
      );

      expect(result).toBeUndefined();
      expect(error).toBe(failure);
      expect(timeouts).toBe(0);
      expect(aborted).toBe(false);
    });
  });

  test('logs no replaced failure when the handler throws synchronously past the deadline', async () => {
    const clock = { now: DEADLINE_START_MS };
    const spy = spyOn(performance, 'now').mockImplementation(() => clock.now);
    try {
      // Hands back the callback's own promise, so the transaction has already
      // failed by the time `transaction()` returns.
      const backend: StorageBackend = {
        capabilities: fakeCapabilities,
        transaction: (fn) => fn(noOpTransaction()),
        close: () => Promise.resolve(),
      };
      const { dispatcher, lines } = quietDispatcher(
        { backend, timeoutMs: DEADLINE_TIMEOUT_MS },
        [],
        'debug',
      );
      dispatcher.register(
        'late-throw',
        () => {
          clock.now = DEADLINE_START_MS + DEADLINE_TIMEOUT_MS;
          throw new Error('handler failed');
        },
        { access: 'public' },
      );

      const error = await rejectionOf(
        dispatcher.dispatch('late-throw', null, { attemptId: 1 }),
      );

      // The callback's expiry check timed the request out before failing the
      // transaction, so that failure replaced nothing.
      expect(error).toBeInstanceOf(FrameworkTimeoutError);
      const entries = parseLines(lines);
      expect(
        entries.filter((entry) => entry.msg === 'request timed out'),
      ).toHaveLength(1);
      expect(
        entries.filter((entry) => entry.msg === DISCARDED_FAILURE_MSG),
      ).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  test('logs no replaced failure when the transaction fails after an accepted cancel', async () => {
    const backend = new MemoryStorageBackend();
    const { dispatcher, lines } = quietDispatcher(
      { backend, timeoutMs: 1000 },
      [],
      'debug',
    );
    const entered = deferred<void>();
    const release = deferred<void>();
    dispatcher.register(
      'look',
      async () => {
        entered.resolve();
        await release.promise;
        throw new BusinessError('LOOK_FAILED', 'look failed');
      },
      { access: 'public' },
    );

    const pending = dispatcher.dispatch('look', null, {
      attemptId: 1,
      requestId: 'r-first',
    });
    await entered.promise;
    expect(dispatcher.cancel('r-first', 'TRANSPORT_CLOSED', 1)).toBe(true);
    const error = await rejectionOf(pending);
    release.resolve();
    await nextTurn();

    // The transaction failed only after the cancel ended the request.
    expect(error).toBeInstanceOf(RequestCancelledError);
    expect(backend.stats()).toEqual({ committed: 0, rolledBack: 1 });
    expect(
      parseLines(lines).filter((entry) => entry.msg === DISCARDED_FAILURE_MSG),
    ).toEqual([]);
  });
});
