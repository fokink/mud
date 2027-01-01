import { describe, expect, spyOn, test, vi } from 'bun:test';

import {
  nextTurn,
  rejectionOf,
  withFakeTimers,
} from '@fokink/mud-test-support';

import {
  BusinessError,
  FrameworkTimeoutError,
  RequestCancelledError,
} from '../../src/shared/wire-codes.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import {
  HookedCommitBackend,
  deferred,
  parseLines,
  quietDispatcher,
} from '../support/dispatcher.ts';
import {
  DEADLINE_START_MS,
  DEADLINE_TIMEOUT_MS,
} from './dispatcher.timeout.clock.ts';

describe('Dispatcher.timeout', () => {
  test.each(['timed out', 'cancelled'] as const)(
    'does not start a queued handler after the request was %s',
    async (terminal) => {
      await withFakeTimers(async () => {
        const writes: string[] = [];
        const backend = new MemoryStorageBackend({
          capabilities: { concurrency: 'single' },
          handler: (sql) => {
            writes.push(sql);
            return [];
          },
        });
        const { dispatcher, lines } = quietDispatcher({
          backend,
          timeoutMs: 1000,
        });
        const entered = deferred<void>();
        const release = deferred<void>();
        const calls: string[] = [];

        dispatcher.register(
          'first',
          async (ctx) => {
            calls.push('first');
            await ctx.storage.execute('first write');
            entered.resolve();
            await release.promise;
            return 'first result';
          },
          { access: 'public' },
        );
        dispatcher.register(
          'second',
          async (ctx) => {
            calls.push('second');
            await ctx.storage.execute('second write');
            return 'second result';
          },
          { access: 'public' },
        );

        const first = dispatcher.dispatch('first', null, { attemptId: 1 });
        await entered.promise;
        // Accepted while the backend slot is held; its terminal state is reached
        // before the slot frees up.
        const second = rejectionOf(
          terminal === 'timed out'
            ? dispatcher.dispatch('second', null, {
                attemptId: 1,
                timeoutMs: 10,
              })
            : dispatcher.dispatch('second', null, {
                attemptId: 1,
                requestId: 'queued',
              }),
        );
        if (terminal === 'timed out') {
          vi.advanceTimersByTime(10);
        } else {
          // A disconnect for the queued request: its transaction callback has not
          // run yet, so it must not start the handler when the slot frees up.
          expect(dispatcher.cancel('queued', 'TRANSPORT_CLOSED', 1)).toBe(true);
        }
        release.resolve();
        expect(await first).toEqual({ result: 'first result' });
        const error = await second;
        if (terminal === 'cancelled') {
          await nextTurn();
        }

        // The handler must not start after its terminal state; the queued
        // transaction still rolls back instead of committing.
        expect(calls).toEqual(['first']);
        expect(writes).toEqual(['first write']);
        expect(error).toBeInstanceOf(
          terminal === 'timed out'
            ? FrameworkTimeoutError
            : RequestCancelledError,
        );
        expect(backend.stats()).toEqual({ committed: 1, rolledBack: 1 });
        if (terminal === 'timed out') {
          expect(
            parseLines(lines).filter(
              (entry) => entry.msg === 'request timed out',
            ),
          ).toHaveLength(1);

          // The slot is free again and the dispatcher keeps working.
          dispatcher.register('third', async () => 'third result', {
            access: 'public',
          });
          expect(
            await dispatcher.dispatch('third', null, { attemptId: 1 }),
          ).toEqual({
            result: 'third result',
          });
          expect(backend.stats()).toEqual({ committed: 2, rolledBack: 1 });
        }
      });
    },
  );

  test.each([
    ['business error', new BusinessError('LOOK_FAILED', 'look failed')],
    ['ordinary error', new Error('handler failed')],
  ] as const)(
    'a %s thrown after the deadline is reported as a timeout',
    async (_kind, handlerError) => {
      const clock = { now: DEADLINE_START_MS };
      const spy = spyOn(performance, 'now').mockImplementation(() => clock.now);
      try {
        const backend = new MemoryStorageBackend();
        const { dispatcher } = quietDispatcher({
          backend,
          timeoutMs: DEADLINE_TIMEOUT_MS,
        });
        dispatcher.register(
          'late-failure',
          async () => {
            clock.now = DEADLINE_START_MS + DEADLINE_TIMEOUT_MS;
            throw handlerError;
          },
          { access: 'public' },
        );

        const error = await rejectionOf(
          dispatcher.dispatch('late-failure', null, { attemptId: 1 }),
        );

        expect(error).toBeInstanceOf(FrameworkTimeoutError);
        expect(backend.stats()).toEqual({ committed: 0, rolledBack: 1 });
      } finally {
        spy.mockRestore();
      }
    },
  );

  test('a business error whose ROLLBACK settles past the deadline is reported as a timeout', async () => {
    const clock = { now: DEADLINE_START_MS };
    // The handler fails before the deadline; only the ROLLBACK crosses it, as a
    // synchronous ROLLBACK that holds the event loop would.
    const backend = new HookedCommitBackend(() => {
      clock.now = DEADLINE_START_MS + DEADLINE_TIMEOUT_MS;
    });
    const spy = spyOn(performance, 'now').mockImplementation(() => clock.now);
    try {
      const { dispatcher, lines } = quietDispatcher({
        backend,
        timeoutMs: DEADLINE_TIMEOUT_MS,
      });
      let signal: AbortSignal | undefined;
      dispatcher.register(
        'look',
        async (ctx) => {
          signal = ctx.signal;
          throw new BusinessError('LOOK_FAILED', 'look failed');
        },
        { access: 'public' },
      );

      const error = await rejectionOf(
        dispatcher.dispatch('look', null, { attemptId: 1 }),
      );

      // Any transaction failure first seen at the deadline loses to the
      // timeout, the business code included.
      expect(error).toBeInstanceOf(FrameworkTimeoutError);
      expect(signal?.aborted).toBe(true);
      expect(signal?.reason).toBe('timeout');
      expect(backend.stats()).toEqual({ committed: 0, rolledBack: 1 });
      expect(
        parseLines(lines).filter((entry) => entry.msg === 'request timed out'),
      ).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  test.each(['returns', 'throws'] as const)(
    'an accepted cancel wins when the handler %s after the deadline',
    async (settlement) => {
      const clock = { now: DEADLINE_START_MS };
      const spy = spyOn(performance, 'now').mockImplementation(() => clock.now);
      try {
        const backend = new MemoryStorageBackend();
        const { dispatcher, lines } = quietDispatcher({
          backend,
          timeoutMs: DEADLINE_TIMEOUT_MS,
        });
        let accepted = false;
        let reason: unknown;
        dispatcher.register(
          'cancel-first',
          async (ctx) => {
            accepted = dispatcher.cancel(ctx.requestId, 'TRANSPORT_CLOSED', 1);
            clock.now = DEADLINE_START_MS + DEADLINE_TIMEOUT_MS;
            reason = ctx.signal.reason;
            if (settlement === 'throws') {
              throw new BusinessError('LOOK_FAILED', 'look failed');
            }
            return 'late';
          },
          { access: 'public' },
        );

        const error = await rejectionOf(
          dispatcher.dispatch('cancel-first', null, { attemptId: 1 }),
        );
        await nextTurn();

        expect(accepted).toBe(true);
        expect(error).toBeInstanceOf(RequestCancelledError);
        expect(error).toMatchObject({ code: 'TRANSPORT_CLOSED' });
        expect(reason).toBe('TRANSPORT_CLOSED');
        expect(backend.stats()).toEqual({ committed: 0, rolledBack: 1 });
        expect(
          parseLines(lines).filter(
            (entry) => entry.msg === 'request timed out',
          ),
        ).toHaveLength(0);
      } finally {
        spy.mockRestore();
      }
    },
  );

  test('rolls back when synchronous handler work outlives the timeout', async () => {
    const clock = { now: DEADLINE_START_MS };
    const spy = spyOn(performance, 'now').mockImplementation(() => clock.now);
    try {
      const backend = new MemoryStorageBackend();
      const { dispatcher, lines } = quietDispatcher({
        backend,
        timeoutMs: DEADLINE_TIMEOUT_MS,
      });
      let returned = false;
      dispatcher.register(
        'block',
        async () => {
          // Stands in for synchronous work past the deadline: the clock moves,
          // but the timer cannot fire before the handler returns.
          clock.now = DEADLINE_START_MS + DEADLINE_TIMEOUT_MS + 30;
          returned = true;
          return 'late';
        },
        { access: 'public' },
      );

      const error = await rejectionOf(
        dispatcher.dispatch('block', null, { attemptId: 1 }),
      );

      // The handler did run, but the deadline check before returning from the
      // transaction callback must roll its outcome back, not commit it.
      expect(returned).toBe(true);
      expect(error).toBeInstanceOf(FrameworkTimeoutError);
      if (error instanceof FrameworkTimeoutError) {
        expect(error.timeoutMs).toBe(DEADLINE_TIMEOUT_MS);
      }
      expect(backend.stats()).toEqual({ committed: 0, rolledBack: 1 });
      const timedOut = parseLines(lines).filter(
        (entry) => entry.msg === 'request timed out',
      );
      expect(timedOut).toHaveLength(1);
      expect(timedOut[0]).toMatchObject({
        level: 'warn',
        method: 'block',
        timeoutMs: DEADLINE_TIMEOUT_MS,
      });
    } finally {
      spy.mockRestore();
    }
  });
});
