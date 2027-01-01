import { afterEach, beforeEach, describe, expect, vi, test } from 'bun:test';

import { advanceTimersByTime } from '@fokink/mud-test-support';

import { SendQueue } from '../src/send-queue.ts';
import { fakeSink, limits, timeoutHarness } from './send-queue.helpers.ts';
import { tracked } from './support/ws-transport.ts';

describe('SendQueue', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('expires a frame a full buffer holds forever', async () => {
    const { queue, abandoned } = timeoutHarness([-1], 40);

    const held = tracked(queue.send('a'));
    await advanceTimersByTime(39);
    expect(held.state()).toBe('pending');
    await advanceTimersByTime(1);

    expect(held.state()).toBe('rejected');
    expect(held.error()?.message).toMatch(/send timed out after 40ms/);
    expect(abandoned).toHaveLength(1);
    expect(queue.depth).toBe(0);

    // The transport closes the connection on abandon, so later sends fail too.
    const later = tracked(queue.send('b'));
    await Promise.resolve();
    expect(later.state()).toBe('rejected');
    expect(later.error()?.message).toMatch(/closed after a send timeout/);
  });

  test('expires the head and fails the frames queued behind it', async () => {
    const { queue, written, abandoned } = timeoutHarness([-1], 40);

    const head = tracked(queue.send('a'));
    const behind = tracked(queue.send('b'));
    await Promise.resolve();
    expect(queue.depth).toBe(2);

    await advanceTimersByTime(40);

    expect(head.state()).toBe('rejected');
    expect(head.error()?.message).toMatch(/send timed out after 40ms/);
    expect(behind.state()).toBe('rejected');
    expect(behind.error()?.message).toMatch(/closed after a send timeout/);
    expect(abandoned).toHaveLength(1);
    expect(queue.depth).toBe(0);
    expect(written).toEqual(['a']);
  });

  test('holds an unlimited send pending without expiring it', async () => {
    const { sink, abandoned } = fakeSink([-1]);
    const queue = new SendQueue('c1', Number.POSITIVE_INFINITY, limits(), sink);

    const held = tracked(queue.send('a'));
    await advanceTimersByTime(120);

    expect(held.state()).toBe('pending');
    expect(abandoned).toHaveLength(0);
    expect(queue.depth).toBe(1);

    queue.drain();
    await Promise.resolve();
    expect(held.state()).toBe('resolved');
  });

  test('caps an over-long send bound at the timer ceiling when arming', async () => {
    const realSetTimeout = globalThis.setTimeout;
    const delays: number[] = [];
    let queue: SendQueue | undefined;
    let unlimited: SendQueue | undefined;
    globalThis.setTimeout = ((handler: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return realSetTimeout(handler, ms);
    }) as unknown as typeof globalThis.setTimeout;
    try {
      // Bypass WsTransport's public validation (ceiling accepted, larger bounds
      // rejected) to exercise the queue's defensive cap: Bun otherwise clamps
      // this delay to ~1ms and an early-fire re-arm would spin.
      const { sink } = fakeSink([-1]);
      queue = new SendQueue('c1', 2 ** 31, limits(), sink);
      const held = tracked(queue.send('a'));

      expect(delays).toHaveLength(1);
      expect(delays[0]).toBeLessThanOrEqual(2 ** 31 - 1);

      const { sink: unlimitedSink } = fakeSink([-1]);
      unlimited = new SendQueue(
        'c2',
        Number.POSITIVE_INFINITY,
        limits(),
        unlimitedSink,
      );
      const unbounded = tracked(unlimited.send('a'));
      await Promise.resolve();

      expect(unbounded.state()).toBe('pending');
      // An unlimited bound still arms nothing.
      expect(delays).toHaveLength(1);
      expect(held.state()).toBe('pending');
    } finally {
      queue?.fail(new Error('test complete'));
      unlimited?.fail(new Error('test complete'));
      globalThis.setTimeout = realSetTimeout;
    }
  });

  test('resolves a frame drained before its deadline and still expires the next blocked one', async () => {
    const { queue, abandoned } = timeoutHarness([-1, -1], 80);

    const first = tracked(queue.send('a'));
    const second = tracked(queue.send('b'));
    await advanceTimersByTime(30);
    queue.drain();
    await Promise.resolve();

    // Settled well inside its bound: no expiry may fire for it.
    expect(first.state()).toBe('resolved');
    expect(second.state()).toBe('pending');
    expect(abandoned).toHaveLength(0);

    await advanceTimersByTime(49);
    expect(second.state()).toBe('pending');
    await advanceTimersByTime(1);

    expect(second.state()).toBe('rejected');
    expect(second.error()?.message).toMatch(/send timed out after 80ms/);
    expect(abandoned).toHaveLength(1);
    expect(queue.depth).toBe(0);
  });

  test('abandons each head at its own deadline when the sink only records', async () => {
    const { sink, written, abandoned } = fakeSink([-1]);
    const queue = new SendQueue('c1', 40, limits(), sink);

    const first = tracked(queue.send('a'));
    await advanceTimersByTime(20);
    const second = tracked(queue.send('b'));
    await advanceTimersByTime(20);
    expect(first.state()).toBe('rejected');
    expect(second.state()).toBe('pending');
    await advanceTimersByTime(20);

    // The sink records the abandon without failing the queue, so the second
    // frame must reach its own deadline and be abandoned on its own: the
    // re-armed timer has to survive the first drop.
    expect(first.state()).toBe('rejected');
    expect(first.error()?.message).toMatch(/send timed out after 40ms/);
    expect(second.state()).toBe('rejected');
    expect(second.error()?.message).toMatch(/send timed out after 40ms/);
    expect(abandoned).toHaveLength(2);
    expect(written).toEqual(['a']);
    expect(queue.depth).toBe(0);
    expect(queue.queuedBytes).toBe(0);

    // A record-only sink leaves the queue open: a fresh send still settles.
    await queue.send('next');
    expect(written).toEqual(['a', 'next']);
  });
});
