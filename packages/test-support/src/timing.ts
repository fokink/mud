import { vi } from 'bun:test';

/** Bun's setImmediate yields to pending continuations without moving the fake clock. */
export function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Let async work arm its timers, then settle the effects of advancing them. */
export async function advanceTimersByTime(ms: number): Promise<void> {
  await nextTurn();
  // Bun advances by 1 ms even for vi.advanceTimersByTime(0).
  if (ms === 0) return;
  vi.advanceTimersByTime(ms);
  await nextTurn();
}

/**
 * Serial tests only. Bun's fake clock affects every test in the same global,
 * even those expecting real time. The guard rejects a second owner; cleanup
 * in `finally` or `afterEach` cannot isolate tests that overlap.
 */
export async function withFakeTimers<T>(run: () => Promise<T>): Promise<T> {
  if (vi.isFakeTimers()) {
    throw new Error('Fake timers are already active');
  }
  vi.useFakeTimers();
  try {
    return await run();
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
}

/** Uses the active timer clock, including fake timers in tests. */
export const sleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** Yields one macrotask so callbacks queued behind a timer can run. */
export const tick = (): Promise<void> => sleep(0);

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

export function deferred<T>(): Deferred<T> {
  return Promise.withResolvers<T>();
}
