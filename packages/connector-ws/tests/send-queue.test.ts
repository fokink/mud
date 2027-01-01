import {
  afterEach,
  beforeEach,
  describe,
  expect,
  vi,
  spyOn,
  test,
} from 'bun:test';
import { Buffer } from 'node:buffer';

import { advanceTimersByTime } from '@fokink/mud-test-support';

import { payloadBytes, SendQueue } from '../src/send-queue.ts';
import type {
  SendQueueLimits,
  SendQueueOverflow,
  SendQueueSink,
  WriteStatus,
} from '../src/send-queue.ts';
import { tracked } from './support/ws-transport.ts';

/** Scripted `ws.send`: pops one status per write and records the payloads. */
function fakeSink(statuses: readonly WriteStatus[]): {
  sink: SendQueueSink;
  written: (string | Uint8Array)[];
  abandoned: Error[];
  overflows: SendQueueOverflow[];
} {
  const written: (string | Uint8Array)[] = [];
  const abandoned: Error[] = [];
  const overflows: SendQueueOverflow[] = [];
  let index = 0;
  return {
    written,
    abandoned,
    overflows,
    sink: {
      write: (payload) => {
        written.push(payload);
        const status = statuses[index] ?? 1;
        index += 1;
        return status;
      },
      abandon: (error) => {
        abandoned.push(error);
      },
      overflow: (info) => {
        overflows.push(info);
      },
    },
  };
}

/** Room for ordinary tests; capacity tests override one limit at a time. */
function limits(overrides: Partial<SendQueueLimits> = {}): SendQueueLimits {
  return {
    maxQueuedFrames: 100,
    maxQueuedBytes: 1_000_000,
    ...overrides,
  };
}

/**
 * `fakeSink` whose `abandon` mirrors the transport's drop path: record the
 * cause, then fail the whole queue, so expiry behaves like a real disconnect
 * instead of leaving the queue open behind the expired frame.
 */
function timeoutHarness(
  statuses: readonly WriteStatus[],
  timeoutMs: number,
  duringWrite?: (payload: string | Uint8Array) => void,
): {
  queue: SendQueue;
  written: (string | Uint8Array)[];
  abandoned: Error[];
} {
  const fake = fakeSink(statuses);
  const queue = new SendQueue('c1', timeoutMs, limits(), {
    write: (payload) => {
      const status = fake.sink.write(payload);
      duringWrite?.(payload);
      return status;
    },
    overflow: (info) => fake.sink.overflow(info),
    abandon: (error) => {
      fake.abandoned.push(error);
      queue.fail(new Error('closed after a send timeout', { cause: error }));
    },
  });
  return { queue, written: fake.written, abandoned: fake.abandoned };
}

describe('SendQueue', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('resolves a payload the socket accepted outright', async () => {
    const { sink, written } = fakeSink([5]);
    const queue = new SendQueue('c1', 1000, limits(), sink);

    await queue.send('hello');

    expect(written).toEqual(['hello']);
    expect(queue.depth).toBe(0);
  });

  test('holds the promise while the socket buffer is full', async () => {
    const { sink, written } = fakeSink([-1]);
    const queue = new SendQueue('c1', 10_000, limits(), sink);

    const pending = tracked(queue.send('hello'));
    await Promise.resolve();

    expect(written).toEqual(['hello']);
    expect(pending.state()).toBe('pending');
    expect(queue.depth).toBe(1);
  });

  test('does not write past a full buffer, and drain releases the queue', async () => {
    const { sink, written } = fakeSink([-1, 5, 5]);
    const queue = new SendQueue('c1', 10_000, limits(), sink);

    const first = tracked(queue.send('a'));
    const second = tracked(queue.send('b'));
    await Promise.resolve();

    // The second payload must not reach `ws.send` while the head is held: Bun
    // already accepted the first frame and the buffer has no room.
    expect(written).toEqual(['a']);
    expect(first.state()).toBe('pending');
    expect(second.state()).toBe('pending');

    queue.drain();
    await Promise.resolve();

    expect(written).toEqual(['a', 'b']);
    expect(first.state()).toBe('resolved');
    expect(second.state()).toBe('resolved');
  });

  test('snapshots queued binary frames before reuse, resize or transfer', async () => {
    const { sink, written } = fakeSink([-1]);
    const queue = new SendQueue(
      'c1',
      1000,
      limits({ maxQueuedBytes: 7 }),
      sink,
    );
    const reused = Buffer.from([0, 1, 2]).subarray(1);
    const resized = new Uint8Array(new ArrayBuffer(2, { maxByteLength: 8 }));
    resized.set([3, 4]);
    const transferred = new Uint8Array([5, 6]);
    const sent = Promise.all([
      queue.send('a'),
      queue.send(reused),
      queue.send(resized),
      queue.send(transferred),
    ]);
    reused[0] = 9;
    resized.buffer.resize(8);
    transferred.buffer.transfer();
    expect(queue.queuedBytes).toBe(7);

    queue.drain();
    await sent;
    expect(written).toEqual([
      'a',
      new Uint8Array([1, 2]),
      new Uint8Array([3, 4]),
      new Uint8Array([5, 6]),
    ]);
    expect(queue.queuedBytes).toBe(0);
  });

  test.each([false, true])(
    'rejects detached and out-of-bounds views but accepts an empty view (queued: %p)',
    async (queued) => {
      const { sink, written } = fakeSink([queued ? -1 : 1, 0, 4]);
      const queue = new SendQueue('c1', 1000, limits(), sink);
      const detached = new Uint8Array(1);
      const detachedBytes = payloadBytes(detached);
      expect(detachedBytes).toBe(1);
      detached.buffer.transfer();
      const buffer = new ArrayBuffer(1, { maxByteLength: 2 });
      const outOfBounds = new Uint8Array(buffer, 0, 1);
      const tracking = new Uint8Array(buffer);
      const outOfBoundsBytes = payloadBytes(outOfBounds);
      expect(outOfBoundsBytes).toBe(1);
      buffer.resize(0);

      const head = queue.send('a');
      const invalid = [
        tracked(queue.send(detached, detachedBytes)),
        tracked(queue.send(outOfBounds, outOfBoundsBytes)),
      ];
      await Promise.resolve();
      for (const sent of invalid) {
        expect(sent.error()).toBeInstanceOf(TypeError);
        expect(sent.error()?.message).toContain('detached or out-of-bounds');
      }
      expect(queue.depth).toBe(queued ? 1 : 0);
      expect(written).toEqual(['a']);

      const empty = queue.send(tracking);
      const next = queue.send('next');
      queue.drain();
      await Promise.all([head, empty, next]);
      expect(written).toEqual(['a', new Uint8Array(0), 'next']);
      expect(queue.depth).toBe(0);
      expect(queue.queuedBytes).toBe(0);
    },
  );

  test.each([false, true])(
    'ignores an overridden byteLength for valid and invalid views (queued: %p)',
    async (queued) => {
      class MisreportingView extends Uint8Array {
        override get byteLength(): number {
          return 1;
        }
      }
      const { sink, written } = fakeSink([queued ? -1 : 1]);
      const queue = new SendQueue('c1', 1000, limits(), sink);
      const head = queue.send('a');
      const buffer = new ArrayBuffer(2, { maxByteLength: 4 });
      const view = new MisreportingView(buffer, 0, 2);
      const viewBytes = payloadBytes(view);
      expect(viewBytes).toBe(2);
      buffer.resize(0);
      const outOfBounds = tracked(queue.send(view, viewBytes));
      buffer.transfer();
      const detached = tracked(queue.send(view, viewBytes));
      await Promise.resolve();

      for (const sent of [outOfBounds, detached]) {
        expect(sent.error()).toBeInstanceOf(TypeError);
        expect(sent.error()?.message).toContain('detached or out-of-bounds');
      }
      expect(written).toEqual(['a']);

      const valid = new MisreportingView([7, 8]);
      const bytes = payloadBytes(valid);
      expect(bytes).toBe(2);
      const sent = queue.send(valid, bytes);
      expect(queue.queuedBytes).toBe(queued ? 3 : 0);
      queue.drain();
      await Promise.all([head, sent]);
      expect(written).toEqual(['a', new Uint8Array([7, 8])]);
      expect(queue.depth).toBe(0);
      expect(queue.queuedBytes).toBe(0);
    },
  );

  test.each([true, false])(
    'writes only the measured range of a growing shared view (queued: %p)',
    async (queued) => {
      const { sink, written } = fakeSink([queued ? -1 : 1]);
      const queue = new SendQueue(
        'c1',
        1000,
        limits({ maxQueuedBytes: 2 }),
        sink,
      );
      const head = queue.send('a');
      const buffer = new SharedArrayBuffer(2, { maxByteLength: 3 });
      const payload = new Uint8Array(buffer, 1);
      payload[0] = 7;
      const bytes = payloadBytes(payload);
      // Pin a worker's grow between the transport's size check and queue.send.
      buffer.grow(3);
      payload[1] = 8;
      const sent = queue.send(payload, bytes);
      if (queued) {
        expect(queue.queuedBytes).toBe(2);
        payload[0] = 9;
      }

      queue.drain();
      await Promise.all([head, sent]);
      expect(written).toEqual(['a', new Uint8Array([7])]);
      expect(queue.queuedBytes).toBe(0);
    },
  );

  test('keeps FIFO order across a blocked window', async () => {
    const { sink, written } = fakeSink([-1, 1, 1, 1, 1]);
    const queue = new SendQueue('c1', 10_000, limits(), sink);

    const order: string[] = [];
    for (const label of ['one', 'two', 'three', 'four']) {
      void queue.send(label).then(() => {
        order.push(label);
        return undefined;
      });
    }
    await Promise.resolve();
    expect(written).toEqual(['one']);

    queue.drain();
    await Promise.resolve();

    expect(written).toEqual(['one', 'two', 'three', 'four']);
    expect(order).toEqual(['one', 'two', 'three', 'four']);
  });

  test('rejects a payload Bun dropped instead of queuing it', async () => {
    const { sink } = fakeSink([0]);
    const queue = new SendQueue('c1', 10_000, limits(), sink);

    const dropped = tracked(queue.send('a'));
    await Promise.resolve();

    expect(dropped.error()?.message).toMatch(/dropped a 1 byte/);
    expect(queue.depth).toBe(0);
  });

  test.each(['', new Uint8Array(0)])(
    'resolves an idle empty payload %p when Bun returns zero',
    async (payload) => {
      const { sink, written } = fakeSink([0, 4]);
      const queue = new SendQueue('c1', 1000, limits(), sink);

      const sent = tracked(queue.send(payload));
      await Promise.resolve();

      expect(sent.state()).toBe('resolved');
      expect(queue.depth).toBe(0);
      expect(queue.queuedBytes).toBe(0);

      await queue.send('next');
      expect(written).toEqual([payload, 'next']);
      expect(queue.depth).toBe(0);
    },
  );

  test('resolves empty text and binary frames queued behind a blocked head', async () => {
    const { sink, written } = fakeSink([-1, 0, 0, 4]);
    const queue = new SendQueue('c1', 1000, limits(), sink);
    const sent = [
      tracked(queue.send('head')),
      tracked(queue.send('')),
      tracked(queue.send(new Uint8Array(0))),
      tracked(queue.send('next')),
    ];
    try {
      await Promise.resolve();
      expect(sent.map((entry) => entry.state())).toEqual([
        'pending',
        'pending',
        'pending',
        'pending',
      ]);
      expect(written).toEqual(['head']);
      expect(queue.depth).toBe(4);
      expect(queue.queuedBytes).toBe(8);

      queue.drain();
      await Promise.resolve();

      expect(written).toEqual(['head', '', new Uint8Array(0), 'next']);
      expect(sent.map((entry) => entry.state())).toEqual([
        'resolved',
        'resolved',
        'resolved',
        'resolved',
      ]);
      expect(queue.depth).toBe(0);
      expect(queue.queuedBytes).toBe(0);
    } finally {
      queue.fail(new Error('test complete'));
    }
  });

  test('rejects a queued nonempty zero-status frame and still writes the next frame', async () => {
    const { sink, written } = fakeSink([-1, 0, 4]);
    const queue = new SendQueue('c1', 1000, limits(), sink);
    const head = tracked(queue.send('head'));
    const dropped = tracked(queue.send('a'));
    const next = tracked(queue.send('next'));

    queue.drain();
    await Promise.resolve();

    expect(head.state()).toBe('resolved');
    expect(dropped.state()).toBe('rejected');
    expect(dropped.error()?.message).toMatch(/dropped a 1 byte/);
    expect(next.state()).toBe('resolved');
    expect(written).toEqual(['head', 'a', 'next']);
    expect(queue.depth).toBe(0);
    expect(queue.queuedBytes).toBe(0);
  });

  test.each([false, true])(
    'preserves a failure during an empty zero-status write (queued: %p)',
    async (queued) => {
      const closed = new Error('gone during an empty write');
      const written: (string | Uint8Array)[] = [];
      const queue = new SendQueue('c1', 1000, limits(), {
        write: (payload) => {
          written.push(payload);
          if (payload.length === 0) {
            queue.fail(closed);
            return 0;
          }
          return -1;
        },
        abandon: () => undefined,
        overflow: () => undefined,
      });
      const head = queued ? tracked(queue.send('head')) : undefined;
      const empty = tracked(queue.send(''));
      const later = tracked(queue.send(new Uint8Array(0)));

      queue.drain();
      await Promise.resolve();

      expect(empty.state()).toBe('rejected');
      expect(empty.error()).toBe(closed);
      expect(later.state()).toBe('rejected');
      expect(later.error()).toBe(closed);
      expect(written).toEqual(queued ? ['head', ''] : ['']);
      expect(head?.state()).toBe(queued ? 'resolved' : undefined);
      expect(queue.depth).toBe(0);
      expect(queue.queuedBytes).toBe(0);
    },
  );

  test('a drain arriving mid-write does not reorder the queue', async () => {
    // `write` calls back into `drain` while the flush loop is still running,
    // which is what a synchronous Bun drain would look like.
    const written: string[] = [];
    const queue: SendQueue = new SendQueue('c1', 10_000, limits(), {
      write: (payload) => {
        written.push(String(payload));
        queue.drain();
        return 1;
      },
      abandon: () => undefined,
      overflow: () => undefined,
    });

    await queue.send('a');
    await queue.send('b');

    expect(written).toEqual(['a', 'b']);
    expect(queue.depth).toBe(0);
  });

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
        expect(create).toThrow(new RegExp(String(value)));
      }
    }
  });

  test('rejects an idle send whose sink throws, and closes the queue', async () => {
    let writes = 0;
    const queue = new SendQueue('c1', 10_000, limits(), {
      write: () => {
        writes += 1;
        throw new Error('socket gone');
      },
      abandon: () => undefined,
      overflow: () => undefined,
    });

    const failed = tracked(queue.send('a'));
    await Promise.resolve();

    expect(failed.state()).toBe('rejected');
    expect(failed.error()?.message).toBe('socket gone');
    expect(queue.depth).toBe(0);
    expect(writes).toBe(1);

    const later = tracked(queue.send('b'));
    await Promise.resolve();
    expect(later.state()).toBe('rejected');
    expect(later.error()?.message).toBe('socket gone');
    expect(writes).toBe(1);
  });

  test('rejects a frame whose sink fails the queue during its write', async () => {
    const queue = new SendQueue('c1', 10_000, limits(), {
      write: () => {
        queue.fail(new Error('gone mid-write'));
        return 1;
      },
      abandon: () => undefined,
      overflow: () => undefined,
    });

    const sent = tracked(queue.send('a'));
    await Promise.resolve();

    // `closeWith` settled the promise before the status was read, so a `1`
    // from a failing sink must not turn the frame into a success.
    expect(sent.state()).toBe('rejected');
    expect(sent.error()?.message).toBe('gone mid-write');
    expect(queue.depth).toBe(0);
    expect(queue.queuedBytes).toBe(0);
  });

  test('rejects rather than queues a frame whose sink failed it mid-write with backpressure', async () => {
    const queue = new SendQueue('c1', 10_000, limits(), {
      write: () => {
        queue.fail(new Error('gone mid-write'));
        return -1;
      },
      abandon: () => undefined,
      overflow: () => undefined,
    });

    const sent = tracked(queue.send('a'));
    await Promise.resolve();

    expect(sent.state()).toBe('rejected');
    expect(sent.error()?.message).toBe('gone mid-write');
    // A `-1` from a failing sink must not leave an orphan entry behind.
    expect(queue.depth).toBe(0);
    expect(queue.queuedBytes).toBe(0);
  });

  test('rejects pending writes when drain throws an unprintable value', async () => {
    const { proxy, revoke } = Proxy.revocable(new Error(), {});
    revoke();
    const { sink } = fakeSink([]);
    const queue = new SendQueue('c1', 1000, limits(), {
      ...sink,
      write: (payload) => {
        if (payload === 'head') return -1;
        throw proxy;
      },
    });
    const head = queue.send('head');
    const failed = tracked(queue.send('queued'));
    const later = tracked(queue.send('later'));
    queue.drain();
    await head;
    expect(failed.error()?.message).toBe('Unknown error');
    expect(failed.error()?.cause).toBe(proxy);
    expect(later.error()).toBe(failed.error());
    expect(queue.depth).toBe(0);
  });

  test('rejects queued frames when a later write throws', async () => {
    let writes = 0;
    const written: string[] = [];
    const queue = new SendQueue('c1', 10_000, limits(), {
      write: (payload) => {
        writes += 1;
        if (writes === 2) {
          throw new Error('socket gone');
        }
        written.push(String(payload));
        return -1;
      },
      abandon: () => undefined,
      overflow: () => undefined,
    });

    const first = tracked(queue.send('a'));
    const second = tracked(queue.send('b'));
    await Promise.resolve();
    expect(queue.depth).toBe(2);

    queue.drain();
    await Promise.resolve();

    expect(first.state()).toBe('resolved');
    expect(second.state()).toBe('rejected');
    expect(second.error()?.message).toBe('socket gone');
    expect(queue.depth).toBe(0);
    expect(written).toEqual(['a']);
  });

  test('ignores a stale settle when a flushed write fails the queue and reports success', async () => {
    const written: string[] = [];
    const abandoned: Error[] = [];
    const overflows: SendQueueOverflow[] = [];
    let writes = 0;
    const queue: SendQueue = new SendQueue('c1', 10_000, limits(), {
      write: (payload) => {
        writes += 1;
        written.push(String(payload));
        if (writes === 2) {
          // The sink closed the queue inside its own write yet still reports
          // the frame accepted: the stale success must settle nothing.
          queue.fail(new Error('gone mid-write'));
          return 1;
        }
        return -1;
      },
      abandon: (error) => abandoned.push(error),
      overflow: (info) => overflows.push(info),
    });

    const first = tracked(queue.send('a'));
    const second = tracked(queue.send('b'));
    const third = tracked(queue.send('c'));
    const fourth = tracked(queue.send('d'));
    await Promise.resolve();
    expect(queue.depth).toBe(4);

    queue.drain();
    await Promise.resolve();

    // `closeWith` rejected everything outstanding during the second write;
    // the reported success must not settle the shifted-out head afterwards.
    expect(first.state()).toBe('resolved');
    for (const entry of [second, third, fourth]) {
      expect(entry.state()).toBe('rejected');
      expect(entry.error()?.message).toBe('gone mid-write');
    }
    expect(written).toEqual(['a', 'b']);
    expect(queue.depth).toBe(0);
    // Without the head guard the stale settle would subtract the frame's
    // bytes again and drive `queuedBytes` negative.
    expect(queue.queuedBytes).toBe(0);
    expect(abandoned).toHaveLength(0);
    expect(overflows).toHaveLength(0);
  });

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
