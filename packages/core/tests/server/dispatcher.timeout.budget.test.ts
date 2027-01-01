import { describe, expect, test, vi } from 'bun:test';

import {
  nextTurn,
  rejectionOf,
  silentLogger,
  withFakeTimers,
} from '@fokink/mud-test-support';

import { Dispatcher } from '../../src/server/dispatcher.ts';
import { MAX_TIMER_DELAY_MS } from '../../src/shared/validation.ts';
import { FrameworkTimeoutError } from '../../src/shared/wire-codes.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import {
  deferred,
  heldHandler,
  parseLines,
  quietDispatcher,
} from '../support/dispatcher.ts';
import {
  DEADLINE_START_MS,
  DEADLINE_TIMEOUT_MS,
  withDeadlineClock,
} from './dispatcher.timeout.clock.ts';

function registerSlowHandler(dispatcher: Dispatcher): {
  entered: Promise<void>;
  release: () => void;
} {
  const held = heldHandler('late');
  dispatcher.register('slow', held.handler, { access: 'public' });
  return held;
}

describe('Dispatcher.timeout', () => {
  test('keeps a 999.75ms budget active at 999ms without inflating the budget', async () => {
    await withDeadlineClock(async (clock) => {
      const backend = new MemoryStorageBackend();
      const { dispatcher, lines } = quietDispatcher({
        backend,
        timeoutMs: DEADLINE_TIMEOUT_MS,
      });
      const entered = deferred<AbortSignal>();
      const release = deferred<void>();
      dispatcher.register(
        'fractional',
        async (ctx) => {
          entered.resolve(ctx.signal);
          await release.promise;
          return 'in time';
        },
        { access: 'public' },
      );
      const outcome = dispatcher
        .dispatch('fractional', null, { attemptId: 1, timeoutMs: 999.75 })
        .catch((error: unknown) => error);
      try {
        const signal = await entered.promise;
        clock.now = DEADLINE_START_MS + 999;
        vi.advanceTimersByTime(999);
        expect(signal.aborted).toBe(false);
        expect(
          parseLines(lines).filter(
            (entry) => entry.msg === 'request timed out',
          ),
        ).toHaveLength(0);

        clock.now = DEADLINE_START_MS + 999.5;
        release.resolve();
        expect(await outcome).toEqual({ result: 'in time' });
        expect(backend.stats()).toEqual({ committed: 1, rolledBack: 0 });
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        release.resolve();
        await outcome;
        await backend.close();
      }
    });
  });

  test.each([
    [999.75, 999.5],
    [1000, 999.75],
    [0.25, 0.125],
  ] as const)(
    'rechecks an early timer for a %dms budget before settling',
    async (budget, earlyElapsed) => {
      await withDeadlineClock(async (clock) => {
        const backend = new MemoryStorageBackend();
        const { dispatcher, lines } = quietDispatcher({
          backend,
          timeoutMs: DEADLINE_TIMEOUT_MS,
        });
        const entered = deferred<AbortSignal>();
        const release = deferred<void>();
        const handlerDone = deferred<void>();
        dispatcher.register(
          'fractional',
          async (ctx) => {
            entered.resolve(ctx.signal);
            await release.promise;
            handlerDone.resolve();
            return 'late';
          },
          { access: 'public' },
        );
        const pending = dispatcher.dispatch('fractional', null, {
          attemptId: 1,
          timeoutMs: budget,
        });
        let settled = false;
        void pending.then(
          () => {
            settled = true;
            return undefined;
          },
          () => {
            settled = true;
            return undefined;
          },
        );
        const signal = await entered.promise;

        clock.now = DEADLINE_START_MS + earlyElapsed;
        vi.advanceTimersByTime(Math.ceil(budget));
        expect(settled).toBe(false);
        expect(signal.aborted).toBe(false);
        expect(
          parseLines(lines).filter(
            (entry) => entry.msg === 'request timed out',
          ),
        ).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(1);

        clock.now = DEADLINE_START_MS + budget;
        vi.advanceTimersByTime(1);
        const error = await rejectionOf(pending);
        expect(error).toBeInstanceOf(FrameworkTimeoutError);
        expect(error).toMatchObject({
          code: 'FRAMEWORK_TIMEOUT',
          timeoutMs: budget,
        });
        expect(signal.aborted).toBe(true);
        expect(
          parseLines(lines).filter(
            (entry) => entry.msg === 'request timed out',
          ),
        ).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);

        release.resolve();
        await handlerDone.promise;
        await Promise.resolve();
        await Promise.resolve();
        expect(backend.stats()).toEqual({ committed: 0, rolledBack: 1 });
        await backend.close();
      });
    },
  );

  test('uses the smaller of the configured timeout and the backend ceiling', async () => {
    await withFakeTimers(async () => {
      const backend = new MemoryStorageBackend({
        capabilities: { maxTransactionDurationMs: 5 },
      });
      const dispatcher = new Dispatcher({
        backend,
        timeoutMs: 10_000,
        logger: silentLogger(),
      });
      const { entered, release } = registerSlowHandler(dispatcher);

      const pending = dispatcher.dispatch('slow', null, { attemptId: 1 });
      await entered;
      vi.advanceTimersByTime(5);
      const error = await rejectionOf(pending);
      release();
      await nextTurn();

      expect(error).toBeInstanceOf(FrameworkTimeoutError);
      if (error instanceof FrameworkTimeoutError) {
        expect(error.timeoutMs).toBe(5);
        expect(error.code).toBe('FRAMEWORK_TIMEOUT');
      }
    });
  });

  test('rejects a non-finite or non-positive timeout', () => {
    const backend = new MemoryStorageBackend();

    expect(
      () => new Dispatcher({ backend, timeoutMs: Number.POSITIVE_INFINITY }),
    ).toThrow(/positive finite/);
    expect(() => new Dispatcher({ backend, timeoutMs: 0 })).toThrow(
      /positive finite/,
    );
    expect(() => new Dispatcher({ backend, timeoutMs: -1 })).toThrow(
      /positive finite/,
    );
    expect(() => new Dispatcher({ backend, timeoutMs: Number.NaN })).toThrow(
      /positive finite/,
    );
    expect(
      () => new Dispatcher({ backend, timeoutMs: '5' as unknown as number }),
    ).toThrow(/positive finite/);
  });

  test('rejects a timeout above the largest setTimeout delay', () => {
    // Bun clamps a timer delay above 2^31-1 to 1ms: the longest
    // request deadline would become the shortest.
    const backend = new MemoryStorageBackend();

    expect(
      () => new Dispatcher({ backend, timeoutMs: MAX_TIMER_DELAY_MS + 1 }),
    ).toThrow(/timeoutMs must not exceed/);
    expect(
      () => new Dispatcher({ backend, timeoutMs: Number.MAX_SAFE_INTEGER }),
    ).toThrow(/timeoutMs must not exceed/);
  });

  test('accepts the largest setTimeout delay', () => {
    expect(
      () =>
        new Dispatcher({
          backend: new MemoryStorageBackend(),
          timeoutMs: MAX_TIMER_DELAY_MS,
        }),
    ).not.toThrow();
  });

  test('logs a timeout at warn with the effective timeout', async () => {
    await withFakeTimers(async () => {
      const backend = new MemoryStorageBackend({
        capabilities: { maxTransactionDurationMs: 5 },
      });
      const lines: string[] = [];
      const { dispatcher } = quietDispatcher(
        { backend, timeoutMs: 10_000 },
        lines,
      );
      const { entered, release } = registerSlowHandler(dispatcher);

      const pending = dispatcher.dispatch('slow', null, {
        attemptId: 1,
        requestId: 'r1',
      });
      await entered;
      vi.advanceTimersByTime(5);
      await rejectionOf(pending);
      release();
      await nextTurn();

      const timedOut = parseLines(lines).filter(
        (entry) => entry.msg === 'request timed out',
      );
      expect(timedOut).toHaveLength(1);
      expect(timedOut[0]).toMatchObject({
        level: 'warn',
        requestId: 'r1',
        method: 'slow',
        timeoutMs: 5,
      });
    });
  });

  test('FrameworkTimeoutError carries the id that was actually used', async () => {
    await withFakeTimers(async () => {
      const backend = new MemoryStorageBackend();
      const { dispatcher } = quietDispatcher({ backend, timeoutMs: 10 });
      const { entered, release } = registerSlowHandler(dispatcher);

      const pending = dispatcher.dispatch('slow', null, {
        attemptId: 1,
        requestId: 'given-id',
      });
      await entered;
      vi.advanceTimersByTime(10);
      const error = await rejectionOf(pending);
      release();
      await nextTurn();

      expect(error).toBeInstanceOf(FrameworkTimeoutError);
      if (error instanceof FrameworkTimeoutError) {
        expect(error.requestId).toBe('given-id');
      }
    });
  });

  test('meta.timeoutMs tightens the effective timeout', async () => {
    await withFakeTimers(async () => {
      const backend = new MemoryStorageBackend();
      const { dispatcher } = quietDispatcher({ backend, timeoutMs: 10_000 });
      const { entered, release } = registerSlowHandler(dispatcher);

      const pending = dispatcher.dispatch('slow', null, {
        attemptId: 1,
        timeoutMs: 10,
      });
      await entered;
      vi.advanceTimersByTime(10);
      const error = await rejectionOf(pending);
      release();
      await nextTurn();

      expect(error).toBeInstanceOf(FrameworkTimeoutError);
      if (error instanceof FrameworkTimeoutError) {
        expect(error.timeoutMs).toBe(10);
      }
    });
  });

  test('meta.timeoutMs can never relax the configured ceiling', async () => {
    await withFakeTimers(async () => {
      const backend = new MemoryStorageBackend({
        capabilities: { maxTransactionDurationMs: 10_000 },
      });
      const { dispatcher } = quietDispatcher({ backend, timeoutMs: 15 });
      const { entered, release } = registerSlowHandler(dispatcher);

      // The override is far above the configured ceiling; the smaller value wins.
      const pending = dispatcher.dispatch('slow', null, {
        attemptId: 1,
        timeoutMs: 10_000,
      });
      await entered;
      vi.advanceTimersByTime(15);
      const error = await rejectionOf(pending);
      release();
      await nextTurn();

      expect(error).toBeInstanceOf(FrameworkTimeoutError);
      if (error instanceof FrameworkTimeoutError) {
        expect(error.timeoutMs).toBe(15);
      }
    });
  });

  test('meta.timeoutMs is also bounded by the backend ceiling', async () => {
    await withFakeTimers(async () => {
      const backend = new MemoryStorageBackend({
        capabilities: { maxTransactionDurationMs: 5 },
      });
      const { dispatcher } = quietDispatcher({ backend, timeoutMs: 10_000 });
      const { entered, release } = registerSlowHandler(dispatcher);

      const pending = dispatcher.dispatch('slow', null, {
        attemptId: 1,
        timeoutMs: 500,
      });
      await entered;
      vi.advanceTimersByTime(5);
      const error = await rejectionOf(pending);
      release();
      await nextTurn();

      expect(error).toBeInstanceOf(FrameworkTimeoutError);
      if (error instanceof FrameworkTimeoutError) {
        expect(error.timeoutMs).toBe(5);
      }
    });
  });
});
