import { afterEach, beforeEach, describe, expect, vi, test } from 'bun:test';

import { SendQueue } from '../src/send-queue.ts';
import { fakeSink, limits } from './send-queue.helpers.ts';
import { tracked } from './support/ws-transport.ts';

describe('SendQueue', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('fails the queue and reports once when the frame limit is reached', async () => {
    const { sink, written, abandoned, overflows } = fakeSink([-1]);
    const queue = new SendQueue(
      'c1',
      10_000,
      limits({ maxQueuedFrames: 2 }),
      sink,
    );

    const first = tracked(queue.send('a'));
    const second = tracked(queue.send('bb'));
    await Promise.resolve();

    // The head is accepted-but-blocked and the second frame waits behind it.
    expect(queue.depth).toBe(2);
    expect(queue.queuedBytes).toBe(3);
    expect(written).toEqual(['a']);

    const overflow = tracked(queue.send('ccc'));
    await Promise.resolve();

    expect(queue.depth).toBe(0);
    expect(queue.queuedBytes).toBe(0);
    for (const entry of [first, second, overflow]) {
      expect(entry.state()).toBe('rejected');
      expect(entry.error()?.message).toMatch(/send queue overflow/);
    }
    expect(overflows).toHaveLength(1);
    expect(overflows[0]).toMatchObject({
      limit: 'maxQueuedFrames',
      incomingBytes: 3,
      queuedFrames: 2,
      queuedBytes: 3,
      maxQueuedFrames: 2,
      maxQueuedBytes: 1_000_000,
    });
    // Overflow is a close path, not a timeout path.
    expect(abandoned).toHaveLength(0);

    const later = tracked(queue.send('later'));
    await Promise.resolve();
    expect(later.state()).toBe('rejected');
    expect(later.error()?.message).toMatch(/send queue overflow/);
    expect(overflows).toHaveLength(1);
    expect(written).toEqual(['a']);
  });

  test('fails the queue when a frame would exceed the byte limit', async () => {
    const { sink, written, overflows } = fakeSink([-1]);
    const queue = new SendQueue(
      'c1',
      10_000,
      limits({ maxQueuedBytes: 8 }),
      sink,
    );

    const first = tracked(queue.send('你好')); // 6 UTF-8 bytes
    await Promise.resolve();
    expect(queue.queuedBytes).toBe(6);

    const second = tracked(queue.send(new Uint8Array(3))); // 6 + 3 > 8
    await Promise.resolve();

    expect(written).toEqual(['你好']);
    expect(queue.depth).toBe(0);
    expect(queue.queuedBytes).toBe(0);
    expect(first.state()).toBe('rejected');
    expect(second.state()).toBe('rejected');
    expect(overflows).toHaveLength(1);
    expect(overflows[0]).toMatchObject({
      limit: 'maxQueuedBytes',
      incomingBytes: 3,
      queuedFrames: 1,
      queuedBytes: 6,
      maxQueuedBytes: 8,
    });
  });

  test('overflows an idle queue when the first frame alone exceeds the byte cap', async () => {
    const { sink, written, abandoned, overflows } = fakeSink([]);
    const queue = new SendQueue(
      'c1',
      10_000,
      limits({ maxQueuedBytes: 4 }),
      sink,
    );

    const sent = tracked(queue.send('hello')); // 5 UTF-8 bytes
    await Promise.resolve();

    // Nothing was queued and the sink was never touched, so this overflow
    // came from the send fast path: capacity is consulted before the write.
    expect(written).toEqual([]);
    expect(sent.state()).toBe('rejected');
    expect(sent.error()?.message).toMatch(/send queue overflow/);
    expect(overflows).toHaveLength(1);
    expect(overflows[0]).toMatchObject({
      limit: 'maxQueuedBytes',
      incomingBytes: 5,
      queuedFrames: 0,
      queuedBytes: 0,
      maxQueuedFrames: 100,
      maxQueuedBytes: 4,
    });
    expect(queue.depth).toBe(0);
    expect(queue.queuedBytes).toBe(0);
    expect(abandoned).toHaveLength(0);

    const later = tracked(queue.send('x'));
    await Promise.resolve();
    expect(later.state()).toBe('rejected');
    expect(later.error()?.message).toMatch(/send queue overflow/);
    expect(overflows).toHaveLength(1);
  });

  test('releases string and binary bytes as frames settle', async () => {
    const { sink } = fakeSink([-1, -1, 5]);
    const queue = new SendQueue('c1', 10_000, limits(), sink);

    const first = tracked(queue.send('abc')); // 3 bytes
    const second = tracked(queue.send(new Uint8Array([1, 2]))); // 2 bytes
    await Promise.resolve();

    expect(queue.depth).toBe(2);
    expect(queue.queuedBytes).toBe(5);

    queue.drain();
    await Promise.resolve();

    // The first settled; the second is the accepted-but-blocked head now.
    expect(first.state()).toBe('resolved');
    expect(second.state()).toBe('pending');
    expect(queue.depth).toBe(1);
    expect(queue.queuedBytes).toBe(2);

    queue.drain();
    await Promise.resolve();

    expect(second.state()).toBe('resolved');
    expect(queue.depth).toBe(0);
    expect(queue.queuedBytes).toBe(0);
  });

  test('accounts with the caller-measured size when one is passed', async () => {
    // The transport measures the payload for its message ceiling anyway; the
    // queue must bill that number, not measure the frame a second time.
    const { sink } = fakeSink([-1, -1]);
    const queue = new SendQueue('c1', 10_000, limits(), sink);

    const first = tracked(queue.send('abc', 10));
    const second = tracked(queue.send(new Uint8Array(3), 7));
    await Promise.resolve();

    expect(queue.depth).toBe(2);
    expect(queue.queuedBytes).toBe(17);
    queue.fail(new Error('closed'));
    await Promise.resolve();
    expect(first.state()).toBe('rejected');
    expect(second.state()).toBe('rejected');
  });

  test('falls back to measuring the payload when no size is passed', async () => {
    const { sink } = fakeSink([-1, -1]);
    const queue = new SendQueue('c1', 10_000, limits(), sink);

    const first = tracked(queue.send('你好'));
    const second = tracked(queue.send(new Uint8Array(4)));
    await Promise.resolve();

    // 6 UTF-8 bytes for the string, 4 for the array.
    expect(queue.queuedBytes).toBe(10);
    queue.fail(new Error('closed'));
    await Promise.resolve();
    expect(first.state()).toBe('rejected');
    expect(second.state()).toBe('rejected');
  });

  test('rejects capacity limits that are not positive integers', () => {
    const invalid: readonly [unknown, typeof RangeError | typeof TypeError][] =
      [
        [0, RangeError],
        [-1, RangeError],
        [1.5, RangeError],
        [Number.NaN, RangeError],
        [Number.POSITIVE_INFINITY, RangeError],
        ['1', TypeError],
      ];
    for (const name of ['maxQueuedFrames', 'maxQueuedBytes'] as const) {
      for (const [value, Expected] of invalid) {
        const { sink } = fakeSink([]);
        const create = () =>
          new SendQueue(
            'c1',
            10_000,
            { ...limits(), [name]: value as number },
            sink,
          );
        expect(create).toThrow(Expected);
        expect(create).toThrow(new RegExp(name));
        expect(create).toThrow(
          new RegExp(`, got ${RegExp.escape(String(value))}$`),
        );
      }
    }
  });
});
