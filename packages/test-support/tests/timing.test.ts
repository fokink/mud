import { expect, test, vi } from 'bun:test';

import { rejectionOf } from '../src/assertions.ts';
import { advanceTimersByTime, sleep, withFakeTimers } from '../src/timing.ts';

test('advancing waits for timer setup and its asynchronous effects', () =>
  withFakeTimers(async () => {
    let finished = false;
    const work = (async () => {
      await Promise.resolve();
      await sleep(10);
      finished = true;
    })();

    await advanceTimersByTime(9);
    await advanceTimersByTime(0);
    expect(finished).toBe(false);
    await advanceTimersByTime(1);
    expect(finished).toBe(true);
    await work;
  }));

test('an exception in a fake clock scope restores real timers and preserves the error', async () => {
  const failure = new Error('failed assertion');
  const outcome = withFakeTimers(async () => {
    expect(vi.isFakeTimers()).toBe(true);
    throw failure;
  });
  expect(await rejectionOf(outcome)).toBe(failure);
  expect(vi.isFakeTimers()).toBe(false);
});
