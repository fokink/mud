import { afterEach, beforeEach, describe, expect, vi, test } from 'bun:test';

import { Buffer } from 'node:buffer';

import { payloadBytes, SendQueue } from '../src/send-queue.ts';
import { fakeSink, limits } from './send-queue.helpers.ts';
import { tracked } from './support/ws-transport.ts';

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
});
