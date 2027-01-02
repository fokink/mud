import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';

import { rejectionOf } from '@fokink/mud-test-support';

import {
  addressReader,
  listeningPorts,
  readProcessOutput,
} from './support/game-slice-hot-switch.lifecycle.ts';

function pendingRead(timeoutMs: number, signal?: AbortSignal) {
  let cancelled = false;
  let source: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller;
    },
    cancel() {
      cancelled = true;
    },
  });
  const reading = readProcessOutput(stream, timeoutMs, { signal });
  return {
    reading,
    expectReleased() {
      expect(cancelled).toBe(true);
      expect(stream.locked).toBe(false);
    },
    async [Symbol.asyncDispose]() {
      if (!cancelled) source?.close();
      await reading.catch(() => undefined);
    },
  };
}

describe('hot-switch drill lifecycle', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('output pump bounds and cancels a read with no next chunk', async () => {
    await using pending = pendingRead(30);
    const failure = rejectionOf(pending.reading);
    vi.advanceTimersByTime(30);
    const error = await failure;
    expect(error.message).toContain('process output read');
    pending.expectReleased();
  });

  test('output pump does not renew an exhausted budget for an immediately readable chunk', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode('first'));
        controller.enqueue(new TextEncoder().encode('second'));
        controller.close();
      },
    });
    const failure = await rejectionOf(
      readProcessOutput(stream, 20, {
        onText: () => {
          vi.advanceTimersByTime(30);
        },
      }),
    );
    expect(failure.message).toContain('process output read');
    expect(stream.locked).toBe(false);
  });

  test('output pump cancels a pending read on abort before its read deadline', async () => {
    const output = new AbortController();
    await using pending = pendingRead(1000, output.signal);
    output.abort();
    expect(await pending.reading).toBe('');
    pending.expectReleased();
  });

  test('output pump bounds cancel itself without losing the read failure', async () => {
    const cancelling = Promise.withResolvers<void>();
    const stream = new ReadableStream<Uint8Array>({
      cancel: () => {
        cancelling.resolve();
        return new Promise<void>(() => undefined);
      },
    });
    const failure = rejectionOf(readProcessOutput(stream, 30));
    vi.advanceTimersByTime(30);
    await cancelling.promise;
    vi.advanceTimersByTime(1);
    const error = await failure;
    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof AggregateError)) {
      throw error;
    }
    expect(
      error.errors.some(
        (problem: unknown) =>
          problem instanceof Error &&
          problem.message.includes('process output read'),
      ),
    ).toBe(true);
    expect(
      error.errors.some(
        (problem: unknown) =>
          problem instanceof Error &&
          problem.message.includes('process output cancel'),
      ),
    ).toBe(true);
    expect(stream.locked).toBe(false);
  });

  test.each(['Portal', 'drill'] as const)(
    'waits for both complete %s lines across chunks, even control first',
    (source) => {
      const reader = addressReader(source);
      const control = source === 'Portal' ? 'control on ' : 'control ';
      const ws = source === 'Portal' ? 'listening on ' : '';
      expect(
        reader.push(`portal: ${control}http://127.0.0.1:43`),
      ).toBeUndefined();
      expect(
        reader.push(`211/switch\nportal: ${ws}ws://127.0.0.1:432`),
      ).toBeUndefined();
      expect(reader.push('10/')).toBeUndefined();
      expect(reader.push('\n')).toEqual({
        url: 'ws://127.0.0.1:43210/',
        controlUrl: 'http://127.0.0.1:43211/switch',
      });
    },
  );

  test('parses the addresses currently published by the drill', () => {
    expect(
      listeningPorts(
        'portal: ws://127.0.0.1:43210/\nportal: control http://127.0.0.1:43211/switch\n',
      ),
    ).toEqual([43210, 43211]);
  });
});
