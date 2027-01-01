import { describe, expect, spyOn, test, vi } from 'bun:test';
import { Buffer } from 'node:buffer';

import {
  recordingLogger,
  rejectionOf,
  withFakeTimers,
} from '@fokink/mud-test-support';

import { SendQueue } from '../src/send-queue.ts';
import { encodeLine } from '../src/telnet-framing.ts';

const limits = { sendTimeoutMs: 1000, maxQueuedFrames: 8, maxQueuedBytes: 128 };
const line = (payload: string | Uint8Array) =>
  encodeLine(payload, limits.maxQueuedBytes);
const reply = { wire: Uint8Array.of(255, 254, 3), payloadBytes: 3 };

function queueWith(
  write: (bytes: Uint8Array) => number,
  options: Partial<typeof limits> = {},
) {
  const { logger, lines } = recordingLogger();
  const dropped: string[] = [];
  const queue = new SendQueue(
    'c1',
    { ...limits, ...options },
    {
      write,
      logger,
      drop(reason) {
        dropped.push(reason);
      },
    },
  );
  return { queue, dropped, lines };
}

describe('Telnet send queue', () => {
  test('partial and zero writes resume at the first unsent byte; replies cannot split lines', async () => {
    const counts = [2, 0, 1, 2, 1];
    const writes: number[][] = [];
    const { queue } = queueWith((bytes) => {
      const accepted = counts.shift() ?? bytes.length;
      writes.push([...bytes.subarray(0, accepted)]);
      return accepted;
    });
    const a = queue.send(line(Uint8Array.of(97, 255)));
    const b = queue.send(reply);
    const c = queue.send(line('b'));
    expect(writes).toEqual([[97, 255]]);
    queue.drain();
    expect(writes.at(-1)).toEqual([]);
    queue.drain();
    expect(Bun.peek.status(a)).toBe('pending');
    queue.drain();
    expect(Bun.peek.status(a)).toBe('fulfilled');
    expect(Bun.peek.status(b)).toBe('pending');
    expect(Bun.peek.status(c)).toBe('pending');
    queue.drain();
    await Promise.all([a, b, c]);
    expect(writes.flat()).toEqual([
      97, 255, 255, 13, 10, 255, 254, 3, 98, 13, 10,
    ]);
  });

  test('drain during write never repeats a prefix or starts another simultaneous write', async () => {
    const bytes: number[] = [];
    const { queue } = queueWith((chunk) => {
      bytes.push(chunk[0]);
      queue.drain();
      return 1;
    });
    await queue.send(line('A'));
    expect(bytes).toEqual([65, 13, 10]);
  });

  test('charges full payloads until complete, releasing them before the next write', async () => {
    let attempts = 0;
    const { queue, dropped } = queueWith(
      (chunk) => (++attempts % 2 === 1 ? 1 : chunk.length),
      { maxQueuedFrames: 2, maxQueuedBytes: 4 },
    );
    const a = queue.send(line(Uint8Array.of(255)));
    const b = queue.send(line('中'));
    queue.drain();
    await a;
    const c = queue.send(line('c'));
    queue.drain();
    queue.drain();
    await Promise.all([b, c]);
    expect(dropped).toEqual([]);
  });

  test.each(['maxQueuedFrames', 'maxQueuedBytes'] as const)(
    'negotiations are subject to %s and fail all writes on overflow',
    async (limit) => {
      const { queue, dropped, lines } = queueWith(() => 1, {
        [limit]: limit === 'maxQueuedFrames' ? 1 : 5,
      });
      const head = queue.send(line('中'));
      const overflow = queue.send(reply);
      const error = await rejectionOf(overflow);
      expect(error.message).toContain(`send queue overflow (${limit})`);
      expect(await rejectionOf(head)).toBe(error);
      expect(await rejectionOf(queue.send(line('late')))).toBe(error);
      queue.drain();
      expect(dropped).toEqual(['send queue full']);
      expect(lines).toEqual([
        {
          level: 'warn',
          message: 'send queue overflow; closing connection',
          fields: {
            limit,
            queuedFrames: 1,
            queuedBytes: 3,
            maxQueuedFrames: limit === 'maxQueuedFrames' ? 1 : 8,
            maxQueuedBytes: limit === 'maxQueuedBytes' ? 5 : 128,
            incomingBytes: 3,
            reason: error.message,
          },
        },
      ]);
    },
  );

  test('the next blocked frame expires from enqueue, not when it becomes head', async () => {
    await withFakeTimers(async () => {
      let accepted = 0;
      const { queue, dropped } = queueWith((bytes) =>
        Math.min(accepted, bytes.length),
      );
      const first = queue.send(line('a'));
      vi.advanceTimersByTime(400);
      const next = queue.send(line('bb'));
      vi.advanceTimersByTime(500);
      accepted = 3;
      queue.drain();
      await first;
      vi.advanceTimersByTime(499);
      expect(Bun.peek.status(next)).toBe('pending');
      vi.advanceTimersByTime(1);
      expect((await rejectionOf(next)).message).toContain(
        'send timed out after 1000ms',
      );
      expect(dropped).toEqual(['send timeout']);
    });
  });

  test.each(['before', 'during'] as const)(
    'checks the deadline %s a resumed write even before the timer runs',
    async (phase) => {
      let now = 0;
      using clock = spyOn(performance, 'now').mockImplementation(() => now);
      const written: number[] = [];
      const { queue, dropped } = queueWith((bytes) => {
        if (written.length === 0) {
          written.push(bytes[0]);
          return 1;
        }
        now = 1000;
        queue.drain();
        written.push(...bytes);
        return bytes.length;
      });
      const first = queue.send(line('a'));
      const second = queue.send(line('b'));
      now = phase === 'before' ? 1000 : 999;
      queue.drain();
      const error = await rejectionOf(first);
      expect(error.message).toContain('send timed out');
      expect((await rejectionOf(second)).cause).toBe(error);
      expect(dropped).toEqual(['send timeout']);
      expect(Buffer.from(written).toString()).toBe(
        phase === 'before' ? 'a' : 'a\r\n',
      );
      expect(clock).toHaveBeenCalled();
    },
  );

  test('Infinity never expires and a failure during write wins over a stale successful return', async () => {
    await withFakeTimers(async () => {
      const error = new Error('closed');
      let blocked = true;
      const { queue, dropped } = queueWith(
        (bytes) => {
          if (blocked) return 0;
          queue.fail(error);
          return bytes.length;
        },
        { sendTimeoutMs: Number.POSITIVE_INFINITY },
      );
      const pending = queue.send(line('hi'));
      vi.advanceTimersByTime(60_000);
      expect(Bun.peek.status(pending)).toBe('pending');
      blocked = false;
      queue.drain();
      expect(await rejectionOf(pending)).toBe(error);
      expect(dropped).toEqual([]);
    });
  });

  test.each(['throw', 'closed'])(
    'contains a %s write and fails remaining frames',
    async (outcome) => {
      let blocked = true;
      const { queue, lines, dropped } = queueWith(() => {
        if (blocked) return 0;
        if (outcome === 'throw') throw new Error('write error');
        return -1;
      });
      const a = queue.send(line('a'));
      const b = queue.send(line('b'));
      blocked = false;
      queue.drain();
      const error = await rejectionOf(a);
      expect(await rejectionOf(b)).toBe(error);
      expect(dropped).toEqual(['socket error']);
      expect(lines).toEqual([
        {
          level: 'error',
          message: 'telnet socket write failed',
          fields: { code: 'TRANSPORT_ERROR', reason: error.message },
        },
      ]);
    },
  );
});
