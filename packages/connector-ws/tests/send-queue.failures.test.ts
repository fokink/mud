import { afterEach, beforeEach, describe, expect, vi, test } from 'bun:test';

import { SendQueue } from '../src/send-queue.ts';
import type { SendQueueOverflow } from '../src/send-queue.ts';
import { fakeSink, limits } from './send-queue.helpers.ts';
import { tracked } from './support/ws-transport.ts';

describe('SendQueue', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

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
});
