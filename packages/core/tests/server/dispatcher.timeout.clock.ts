import { spyOn, vi } from 'bun:test';

export const DEADLINE_START_MS = 1_000;
export const DEADLINE_TIMEOUT_MS = 1_000;

export async function withDeadlineClock(
  run: (clock: { now: number }) => Promise<void>,
): Promise<void> {
  vi.useFakeTimers();
  const clock = { now: DEADLINE_START_MS };
  const spy = spyOn(performance, 'now').mockImplementation(() => clock.now);
  try {
    await run(clock);
  } finally {
    spy.mockRestore();
    vi.useRealTimers();
  }
}
