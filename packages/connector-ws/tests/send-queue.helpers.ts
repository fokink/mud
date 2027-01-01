import { SendQueue } from '../src/send-queue.ts';
import type {
  SendQueueLimits,
  SendQueueOverflow,
  SendQueueSink,
  WriteStatus,
} from '../src/send-queue.ts';

/** Scripted `ws.send`: pops one status per write and records the payloads. */
export function fakeSink(statuses: readonly WriteStatus[]): {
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
export function limits(
  overrides: Partial<SendQueueLimits> = {},
): SendQueueLimits {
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
export function timeoutHarness(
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
