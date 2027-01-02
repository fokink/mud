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

test.each([
  [
    'a split UTF-8 character still completes an unterminated final line',
    [Uint8Array.of(0xe4), Uint8Array.of(0xb8), Uint8Array.of(0xad)],
    '中',
  ],
  [
    'EOF flushes an incomplete UTF-8 sequence exactly once',
    [Uint8Array.of(0xe4, 0xb8)],
    '\uFFFD',
  ],
] as const)('%s', async (_name, chunks, expected) => {
  const reader = lines(...chunks);
  expect(await reader.nextLine()).toBe(expected);
  expect(await reader.nextLine()).toBeUndefined();
});
