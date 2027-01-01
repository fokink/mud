import {
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  vi,
  test,
} from 'bun:test';

import { SendQueue } from '../src/send-queue.ts';
import { fakeSink, limits, timeoutHarness } from './send-queue.helpers.ts';
import { tracked } from './support/ws-transport.ts';

describe('SendQueue monotonic deadlines', () => {
  // Advance the monotonic clock independently of dispatching timer callbacks.
  let now = 0;
  beforeEach(() => {
    vi.useFakeTimers();
    now = 0;
    spyOn(performance, 'now').mockImplementation(() => now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test.each(['b', ''])(
    'checks expiry again when a queued write of %p returns after a reentrant drain',
    async (payload) => {
      const { queue, written, abandoned } = timeoutHarness(
        [-1, payload.length],
        1000,
        (frame) => {
          if (frame === payload) {
            now = 1000;
            queue.drain();
          }
        },
      );
      const held = tracked(queue.send('head'));
      const sending = tracked(queue.send(payload));
      const waiting = tracked(queue.send('tail'));

      now = 999;
      queue.drain();
      vi.advanceTimersByTime(1000);
      await Promise.resolve();

      expect(held.state()).toBe('resolved');
      expect(sending.state()).toBe('rejected');
      expect(sending.error()?.message).toMatch(/send timed out after 1000ms/);
      expect(abandoned).toHaveLength(1);
      expect(sending.error()).toBe(abandoned[0]);
      expect(waiting.error()?.cause).toBe(abandoned[0]);
      expect(written).toEqual(['head', payload]);
      expect(queue.depth).toBe(0);
      expect(queue.queuedBytes).toBe(0);
    },
  );

  test('does not abandon an already failed queue when a write returns late', async () => {
    const closed = new Error('gone mid-write');
    const { queue, written, abandoned } = timeoutHarness(
      [-1, 1],
      1000,
      (frame) => {
        if (frame === 'b') {
          queue.fail(closed);
          now = 1000;
        }
      },
    );
    const held = tracked(queue.send('head'));
    const sending = tracked(queue.send('b'));
    const waiting = tracked(queue.send('tail'));

    queue.drain();
    await Promise.resolve();

    expect(held.state()).toBe('resolved');
    expect(sending.error()).toBe(closed);
    expect(waiting.error()).toBe(closed);
    expect(abandoned).toHaveLength(0);
    expect(written).toEqual(['head', 'b']);
    expect(queue.depth).toBe(0);
    expect(queue.queuedBytes).toBe(0);
  });

  const cases: [number, 'resolved' | 'rejected'][] = [
    [999, 'resolved'],
    [1000, 'rejected'],
    [2000, 'rejected'],
  ];
  for (const first of ['drain', 'timer']) {
    test.each(cases)(
      `checks the held frame at %dms of a 1000ms bound (${first} first)`,
      async (elapsed, outcome) => {
        const { queue, written, abandoned } = timeoutHarness([-1, 1], 1000);
        const held = tracked(queue.send('head'));
        const waiting = tracked(queue.send('b'));
        expect(queue.queuedBytes).toBe(5);

        now = elapsed;
        if (first === 'timer') {
          vi.advanceTimersByTime(1000);
          expect(queue.depth).toBe(outcome === 'resolved' ? 2 : 0);
        }
        queue.drain();
        expect(queue.depth).toBe(0);
        expect(queue.queuedBytes).toBe(0);
        vi.advanceTimersByTime(1000);
        await Promise.resolve();

        expect(held.state()).toBe(outcome);
        expect(waiting.state()).toBe(outcome);
        if (outcome === 'resolved') {
          expect(abandoned).toHaveLength(0);
          expect(written).toEqual(['head', 'b']);
        } else {
          expect(held.error()?.message).toMatch(/send timed out after 1000ms/);
          expect(abandoned).toHaveLength(1);
          expect(held.error()).toBe(abandoned[0]);
          expect(waiting.error()?.cause).toBe(abandoned[0]);
          const later = tracked(queue.send('later'));
          await Promise.resolve();
          expect(later.state()).toBe('rejected');
          expect(later.error()).toBe(waiting.error());
          expect(written).toEqual(['head']);
        }
      },
    );

    test.each(cases)(
      `checks an unwritten head at %dms of its own 1000ms bound (${first} first)`,
      async (elapsed, outcome) => {
        // A record-only sink lets the next entry become the head without
        // writing it or failing it as part of the transport's disconnect.
        const { sink, written, abandoned } = fakeSink([-1, 1]);
        const queue = new SendQueue('c1', 1000, limits(), sink);
        const held = tracked(queue.send('head'));
        now = 100;
        const waiting = tracked(queue.send('b'));
        now = 1000;
        vi.advanceTimersByTime(1000);
        await Promise.resolve();
        expect(held.state()).toBe('rejected');
        expect(abandoned).toHaveLength(1);
        expect(waiting.state()).toBe('pending');
        expect(queue.queuedBytes).toBe(1);
        expect(written).toEqual(['head']);

        now = 100 + elapsed;
        if (first === 'timer') {
          vi.advanceTimersByTime(100);
          expect(queue.depth).toBe(outcome === 'resolved' ? 1 : 0);
        }
        queue.drain();
        expect(queue.depth).toBe(0);
        expect(queue.queuedBytes).toBe(0);
        vi.advanceTimersByTime(100);
        await Promise.resolve();

        expect(waiting.state()).toBe(outcome);
        if (outcome === 'resolved') {
          expect(written).toEqual(['head', 'b']);
          expect(abandoned).toHaveLength(1);
        } else {
          expect(written).toEqual(['head']);
          expect(waiting.error()?.message).toMatch(
            /send timed out after 1000ms/,
          );
          expect(abandoned).toHaveLength(2);
          expect(waiting.error()).toBe(abandoned[1]);
        }
      },
    );
  }
});
