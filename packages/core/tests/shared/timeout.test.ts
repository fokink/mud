import { describe, expect, vi, test } from 'bun:test';

import { nextTurn } from '@fokink/mud-test-support';

import {
  effectiveTimeoutMs,
  settleWithin,
  tightenTimeout,
} from '../../src/shared/timeout.ts';

const TIGHTEN_CASES: readonly [string, number, number | undefined, number][] = [
  ['an undefined override keeps the ceiling', 1000, undefined, 1000],
  ['a NaN override is ignored', 1000, Number.NaN, 1000],
  ['a zero override is ignored', 1000, 0, 1000],
  ['a negative override is ignored', 1000, -500, 1000],
  // Infinity is not finite, so it takes the same unusable path as NaN: the
  // ceiling stands rather than an unbounded request being created.
  ['an infinite override is ignored', 1000, Number.POSITIVE_INFINITY, 1000],
  ['a smaller override wins', 1000, 250, 250],
  ['a larger override cannot relax the ceiling', 1000, 5000, 1000],
  ['an equal override returns the ceiling', 1000, 1000, 1000],
];

describe('tightenTimeout', () => {
  test.each(TIGHTEN_CASES)('%s', (_name, ceiling, override, expected) => {
    expect(tightenTimeout(ceiling, override)).toBe(expected);
  });
});

const EFFECTIVE_CASES: readonly [string, number, number, number][] = [
  ['two positive finite values yield the smaller one', 1000, 250, 250],
  ['the argument order does not matter', 250, 1000, 250],
  [
    'an infinite backend declaration falls back to the portal value',
    1000,
    Number.POSITIVE_INFINITY,
    1000,
  ],
  ['a zero backend declaration degrades to 1ms', 1000, 0, 1],
  ['a negative backend declaration degrades to 1ms', 1000, -1, 1],
  ['a NaN backend declaration degrades to 1ms', 1000, Number.NaN, 1],
  [
    'two very large values yield the smaller one',
    Number.MAX_SAFE_INTEGER,
    1e15,
    1e15,
  ],
];

describe('effectiveTimeoutMs', () => {
  test.each(EFFECTIVE_CASES)('%s', (_name, declared, ceiling, expected) => {
    expect(effectiveTimeoutMs(declared, ceiling)).toBe(expected);
  });
});

describe('settleWithin', () => {
  test('reports the value of a promise that settled first', async () => {
    const result = await settleWithin(Promise.resolve('done'), 1000);

    expect(result).toEqual({ status: 'settled', value: 'done' });
  });

  test('reports a rejection as rejected rather than throwing', async () => {
    const failure = new Error('boom');

    const result = await settleWithin(Promise.reject(failure), 1000);

    expect(result).toEqual({ status: 'rejected', error: failure });
  });

  test('a throwing then getter reports the original failure and leaves no timer', async () => {
    vi.useFakeTimers();
    try {
      const failure = new Error('cannot observe the send');
      const pending = Promise.withResolvers<void>().promise;
      // oxlint-disable-next-line unicorn/no-thenable -- model a synchronous failure while subscribing
      Reflect.defineProperty(pending, 'then', {
        get() {
          throw failure;
        },
      });
      const result = await settleWithin(pending, 1000);
      expect(result).toEqual({ status: 'rejected', error: failure });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test('does not call onSettled at timeout, then calls it for a late settlement', async () => {
    vi.useFakeTimers();
    try {
      let settled = 0;
      const late = Promise.withResolvers<void>();
      const pending = settleWithin(late.promise, 10, () => {
        settled += 1;
      });

      vi.advanceTimersByTime(10);
      expect(await pending).toEqual({ status: 'timeout' });
      expect(settled).toBe(0);

      late.resolve();
      await nextTurn();
      expect(settled).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('keeps a settlement between timeout and recovery observable', async () => {
    vi.useFakeTimers();
    try {
      let settled = 0;
      const late = Promise.withResolvers<void>();
      const pending = settleWithin(late.promise, 10, () => {
        settled += 1;
      });

      // The timer has already won, but the original write settles before the
      // caller's timeout continuation gets a chance to start recovery.
      vi.advanceTimersByTime(10);
      late.resolve();
      expect(await pending).toEqual({ status: 'timeout' });
      await nextTurn();
      expect(settled).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('reports a timeout when the promise outlives the budget', async () => {
    vi.useFakeTimers();
    try {
      // Never settles: the only outcome is the timer.
      const pending = settleWithin(new Promise<never>(() => undefined), 10);
      vi.advanceTimersByTime(10);

      expect(await pending).toEqual({ status: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  test('a rejection after the timeout is consumed, not left unhandled', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    vi.useFakeTimers();
    try {
      const late = Promise.withResolvers<void>();
      const pending = settleWithin(late.promise, 5);
      vi.advanceTimersByTime(5);
      expect(await pending).toEqual({ status: 'timeout' });

      late.reject(new Error('rejected after the race was lost'));
      // An event-loop turn is the boundary at which Node reports unhandled rejections.
      await nextTurn();
    } finally {
      vi.useRealTimers();
      process.off('unhandledRejection', onUnhandled);
    }

    expect(unhandled).toEqual([]);
  });

  test('clears its timer when the promise settles first', async () => {
    // A leftover timer would keep the event loop alive after shutdown finished.
    vi.useFakeTimers();
    try {
      const result = await settleWithin(Promise.resolve(1), 60_000);

      expect(result).toEqual({ status: 'settled', value: 1 });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
