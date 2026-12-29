import { describe, expect, vi, test } from 'bun:test';

import { rejectionOf } from 'mud-framework-test-support';

import { FrameworkTimeoutError } from '../../src/shared/wire-codes.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { deferred, quietDispatcher } from '../support/dispatcher.ts';

function inspectingSignal() {
  const backend = new MemoryStorageBackend();
  const { dispatcher } = quietDispatcher({ backend, timeoutMs: 1000 });
  const seen: { signal?: AbortSignal; abortedInside?: boolean } = {};
  dispatcher.register(
    'inspect',
    async (ctx) => {
      seen.signal = ctx.signal;
      seen.abortedInside = ctx.signal.aborted;
      return null;
    },
    { access: 'public' },
  );
  return { dispatcher, seen };
}

function heldSignal(timeoutMs: number) {
  const backend = new MemoryStorageBackend();
  const { dispatcher } = quietDispatcher({ backend, timeoutMs });
  const entered = deferred<void>();
  const release = deferred<void>();
  const handlerDone = deferred<void>();
  const seen: { aborted: boolean; reason?: unknown } = { aborted: false };
  dispatcher.register(
    'slow',
    async (ctx) => {
      entered.resolve();
      await release.promise;
      seen.aborted = ctx.signal.aborted;
      seen.reason = ctx.signal.reason;
      handlerDone.resolve();
      return 'late';
    },
    { access: 'public' },
  );
  return { dispatcher, entered, release, handlerDone, seen };
}

describe('Dispatcher.abortSignal', () => {
  test('hands the handler an unaborted AbortSignal', async () => {
    const { dispatcher, seen } = inspectingSignal();

    await dispatcher.dispatch('inspect', null, { attemptId: 1 });

    expect(seen.signal).toBeInstanceOf(AbortSignal);
    expect(seen.abortedInside).toBe(false);
  });

  test('aborts with a timeout reason when the request times out', async () => {
    vi.useFakeTimers();
    try {
      const { dispatcher, entered, release, handlerDone, seen } =
        heldSignal(10);

      const pending = dispatcher.dispatch('slow', null, { attemptId: 1 });
      await entered.promise;
      vi.advanceTimersByTime(10);
      const error = await rejectionOf(pending);
      release.resolve();
      await handlerDone.promise;

      expect(error).toBeInstanceOf(FrameworkTimeoutError);
      expect(seen.aborted).toBe(true);
      expect(seen.reason).toBe('timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  test('aborts with the caller code as the reason on cancel', async () => {
    const { dispatcher, entered, release, handlerDone, seen } =
      heldSignal(1000);

    const pending = dispatcher.dispatch('slow', null, {
      attemptId: 1,
      requestId: 'r1',
    });
    await entered.promise;
    expect(dispatcher.cancel('r1', 'TRANSPORT_CLOSED', 1)).toBe(true);
    await rejectionOf(pending);
    release.resolve();
    await handlerDone.promise;

    expect(seen.aborted).toBe(true);
    expect(seen.reason).toBe('TRANSPORT_CLOSED');
  });

  test('wakes a handler that awaits the abort instead of its own sleep', async () => {
    const backend = new MemoryStorageBackend();
    const { dispatcher } = quietDispatcher({ backend, timeoutMs: 10 });
    const woke = deferred<string>();
    const entered = deferred<void>();

    dispatcher.register(
      'wait-for-abort',
      async (ctx) => {
        entered.resolve();
        // The point of the signal: a cooperative handler stops as soon as the
        // request goes terminal. Without the abort this promise never settles,
        // because nothing else in the handler would resolve it.
        const reason = await new Promise<unknown>((resolve) => {
          ctx.signal.addEventListener('abort', () => {
            resolve(ctx.signal.reason);
          });
        });
        woke.resolve(String(reason));
        return 'woke';
      },
      { access: 'public' },
    );

    vi.useFakeTimers();
    try {
      const failed = rejectionOf(
        dispatcher.dispatch('wait-for-abort', null, { attemptId: 1 }),
      );
      await entered.promise;
      vi.advanceTimersByTime(10);
      expect(await failed).toBeInstanceOf(FrameworkTimeoutError);
      expect(await woke.promise).toBe('timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  test('leaves the signal unaborted when the request completes', async () => {
    const { dispatcher, seen } = inspectingSignal();

    await dispatcher.dispatch('inspect', null, { attemptId: 1 });

    expect(seen.abortedInside).toBe(false);
    expect(seen.signal?.aborted).toBe(false);
  });
});
