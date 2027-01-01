import { expect, test } from 'bun:test';

import { LineReader } from '../src/json.ts';

function lines(...chunks: Uint8Array<ArrayBuffer>[]): LineReader {
  return new LineReader(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
  );
}

test('concurrent reads each receive one line in order, even in a single chunk', async () => {
  const reader = lines(new TextEncoder().encode('A\nB\nC\n'));
  const reads = [reader.nextLine(), reader.nextLine(), reader.nextLine()];
  expect(await Promise.all(reads)).toEqual(['A', 'B', 'C']);
  expect(await reader.nextLine()).toBeUndefined();
});

test('a split UTF-8 character still completes an unterminated final line', async () => {
  const reader = lines(
    Uint8Array.of(0xe4),
    Uint8Array.of(0xb8),
    Uint8Array.of(0xad),
  );
  expect(await reader.nextLine()).toBe('中');
  expect(await reader.nextLine()).toBeUndefined();
});

test('EOF flushes an incomplete UTF-8 sequence exactly once', async () => {
  const reader = lines(Uint8Array.of(0xe4, 0xb8));
  expect(await reader.nextLine()).toBe('\uFFFD');
  expect(await reader.nextLine()).toBeUndefined();
});
