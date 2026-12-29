import { describe, expect, vi, test } from 'bun:test';

import type { RestartPolicyOptions } from '../../../src/portal/executor/restart-policy.ts';
import { RestartPolicy } from '../../../src/portal/executor/restart-policy.ts';
import { DEFAULT_MAX_RESTART_BACKOFF_MS } from '../../../src/shared/budget.ts';

const BASE_BACKOFF_MS = 100;
const STABLE_RESET_MS = 1000;

function makePolicy(
  options: Partial<RestartPolicyOptions> = {},
): RestartPolicy {
  return new RestartPolicy({
    baseBackoffMs: BASE_BACKOFF_MS,
    maxBackoffMs: DEFAULT_MAX_RESTART_BACKOFF_MS,
    stableResetMs: STABLE_RESET_MS,
    ...options,
  });
}

/** Counts launches without reaching into the policy's timer fields. */
function countingLaunch(): { launch: () => void; calls: () => number } {
  let calls = 0;
  return {
    launch: () => {
      calls += 1;
    },
    calls: () => calls,
  };
}

describe('RestartPolicy backoff', () => {
  test('the first restart is immediate and later ones double from the base', () => {
    const policy = makePolicy();

    const backoffs = [
      policy.nextBackoffMs(),
      policy.nextBackoffMs(),
      policy.nextBackoffMs(),
      policy.nextBackoffMs(),
    ];

    expect(backoffs).toEqual([0, 100, 200, 400]);
    expect(policy.attempts).toBe(4);
  });

  test('the backoff stops doubling at the cap', () => {
    const policy = makePolicy();

    const backoffs = Array.from({ length: 10 }, () => policy.nextBackoffMs());

    expect(backoffs).toEqual([
      0,
      100,
      200,
      400,
      800,
      1600,
      3200,
      DEFAULT_MAX_RESTART_BACKOFF_MS,
      DEFAULT_MAX_RESTART_BACKOFF_MS,
      DEFAULT_MAX_RESTART_BACKOFF_MS,
    ]);
    expect(policy.attempts).toBe(10);
  });

  test('the configured cap is the ceiling, including a small one', () => {
    const policy = makePolicy({ maxBackoffMs: 250 });

    const backoffs = Array.from({ length: 5 }, () => policy.nextBackoffMs());

    expect(backoffs).toEqual([0, 100, 200, 250, 250]);
  });

  test('uses a configured base and cap for exponential restart delays', () => {
    const policy = makePolicy({ baseBackoffMs: 1000, maxBackoffMs: 1500 });

    const backoffs = Array.from({ length: 4 }, () => policy.nextBackoffMs());

    expect(backoffs).toEqual([0, 1000, 1500, 1500]);
  });
});

describe('RestartPolicy stability window', () => {
  test('the streak survives until the window expires, then resets to immediate', () => {
    vi.useFakeTimers();
    try {
      const policy = makePolicy();
      policy.nextBackoffMs();
      policy.nextBackoffMs();

      policy.startStableClock();
      vi.advanceTimersByTime(STABLE_RESET_MS - 1);
      expect(policy.attempts).toBe(2);

      vi.advanceTimersByTime(1);
      expect(policy.attempts).toBe(0);

      expect(policy.nextBackoffMs()).toBe(0);
      expect(policy.attempts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('restarting the clock postpones the reset, and clearing it never arms it', () => {
    vi.useFakeTimers();
    try {
      const policy = makePolicy();
      policy.nextBackoffMs();
      policy.startStableClock();

      vi.advanceTimersByTime(STABLE_RESET_MS / 2);
      policy.startStableClock();
      // The superseded clock must not stay armed.
      expect(vi.getTimerCount()).toBe(1);

      vi.advanceTimersByTime(STABLE_RESET_MS / 2);
      expect(policy.attempts).toBe(1);

      // Clearing the armed clock keeps the streak and leaves no timer behind.
      policy.clearStableClock();
      vi.advanceTimersByTime(STABLE_RESET_MS * 2);
      expect(policy.attempts).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }

    vi.useFakeTimers();
    try {
      // Clearing an expired clock changes nothing and does not throw.
      const expired = makePolicy();
      expired.nextBackoffMs();
      expired.startStableClock();
      vi.advanceTimersByTime(STABLE_RESET_MS);

      expect(() => expired.clearStableClock()).not.toThrow();
      expect(expired.attempts).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('RestartPolicy restart scheduling', () => {
  test('runs the launch exactly once after the backoff, never before it', () => {
    vi.useFakeTimers();
    try {
      const policy = makePolicy();
      // Clearing an unarmed timer is a no-op and does not break a later schedule.
      policy.clearRestartTimer();
      const { launch, calls } = countingLaunch();

      policy.scheduleRestart(250, launch);
      vi.advanceTimersByTime(249);
      expect(calls()).toBe(0);

      vi.advanceTimersByTime(1);
      expect(calls()).toBe(1);

      vi.advanceTimersByTime(10_000);
      expect(calls()).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }

    vi.useFakeTimers();
    try {
      // An immediate restart still waits for the timer.
      const policy = makePolicy();
      const { launch, calls } = countingLaunch();
      policy.scheduleRestart(0, launch);
      expect(calls()).toBe(0);

      vi.advanceTimersByTime(1);
      expect(calls()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('rescheduling does not cancel the earlier restart', () => {
    // The policy keeps only the latest handle and never clears the timer it
    // replaces: callers that want one restart must clear first. Locking this
    // keeps a silent dedupe from passing as an implementation detail.
    vi.useFakeTimers();
    try {
      const policy = makePolicy();
      const first = countingLaunch();
      const second = countingLaunch();

      policy.scheduleRestart(100, first.launch);
      vi.advanceTimersByTime(50);
      policy.scheduleRestart(100, second.launch);

      vi.advanceTimersByTime(50);
      expect(first.calls()).toBe(1);
      expect(second.calls()).toBe(0);

      vi.advanceTimersByTime(50);
      expect(second.calls()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('clearing the restart timer prevents the launch and leaves the stable clock running', () => {
    vi.useFakeTimers();
    try {
      const policy = makePolicy();
      const { launch, calls } = countingLaunch();
      policy.nextBackoffMs();
      policy.startStableClock();
      policy.scheduleRestart(100, launch);

      policy.clearRestartTimer();
      vi.advanceTimersByTime(STABLE_RESET_MS);

      expect(calls()).toBe(0);
      // The stable clock did expire, so the streak reset as usual.
      expect(policy.attempts).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a launch can arm the next restart', () => {
    // The handle is cleared before the callback runs, so a launch that re-arms
    // is not clobbered when the callback returns.
    vi.useFakeTimers();
    try {
      const policy = makePolicy();
      let calls = 0;
      const launch = (): void => {
        calls += 1;
        if (calls === 1) {
          policy.scheduleRestart(100, launch);
        }
      };

      policy.scheduleRestart(100, launch);
      vi.advanceTimersByTime(100);
      expect(calls).toBe(1);

      vi.advanceTimersByTime(100);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
