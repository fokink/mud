import { expect, vi } from 'bun:test';

import { nextTurn, rejectionOf } from 'mud-framework-test-support';

import type { Portal } from './two-process-harness.ts';

type Wait = <T>(io: Promise<T>) => Promise<T>;

/** Arm the real I/O watchdog before freezing the Portal's timers, not the child's. */
export async function withPortalClock<T>(
  timeoutMs: number,
  run: (wait: Wait) => Promise<T>,
): Promise<T> {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    deadline.reject(
      new Error(`Portal I/O did not finish within ${timeoutMs}ms`),
    );
  }, timeoutMs);
  vi.useFakeTimers();
  try {
    return await run((io) => Promise.race([io, deadline.promise]));
  } finally {
    vi.useRealTimers();
    clearTimeout(timer);
  }
}

/** The crash log can precede waitpid. Only advance after recovery can arm its timer. */
export async function waitForCrash(
  portal: Portal,
  wait: Wait,
): Promise<number> {
  const server = portal.servers.at(-1);
  if (!server) throw new Error('expected a Server to have been spawned');
  expect((await wait(server.exited)).observed).toBe(true);
  await nextTurn();
  const loss = portal.logs.lines.filter(
    (line) => line.msg === 'server process lost',
  )[portal.servers.length - 1];
  if (typeof loss?.backoffMs !== 'number') {
    throw new Error('missing restart backoff');
  }
  return loss.backoffMs;
}

export const START_FAILURE_WAIT_MS = 5000;
const START_DEADLINE_MS = 500;
export const FAILING_START_OPTIONS = {
  startTimeoutMs: START_DEADLINE_MS,
  restartBackoffMs: START_DEADLINE_MS * 2,
};

/** One immediate retry, then a pending backoff that must not outlive start(). */
export async function expectStartupTimeout(portal: Portal): Promise<void> {
  await withPortalClock(START_FAILURE_WAIT_MS, async (wait) => {
    const deadline = performance.now() + START_DEADLINE_MS;
    const started = portal.layer.start();
    void started.catch(() => undefined);
    // Let the layer launch the real child before observing its exit.
    await nextTurn();
    const firstBackoff = await waitForCrash(portal, wait);
    expect(firstBackoff).toBe(0);
    // Bun schedules setTimeout(0) on the next millisecond, not at time zero.
    vi.advanceTimersByTime(1);
    expect(portal.spawns()).toBe(2);
    const nextBackoff = await waitForCrash(portal, wait);
    expect(nextBackoff).toBeGreaterThan(START_DEADLINE_MS);

    vi.advanceTimersByTime(deadline - performance.now() - 1);
    await nextTurn();
    expect(Bun.peek.status(started)).toBe('pending');
    vi.advanceTimersByTime(1);
    expect((await wait(rejectionOf(started))).message).toContain(
      `did not become ready within ${START_DEADLINE_MS}ms`,
    );
    vi.advanceTimersByTime(nextBackoff);
    expect(portal.spawns()).toBe(2);
  });
}
