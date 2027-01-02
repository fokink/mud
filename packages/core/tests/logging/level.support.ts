import { expect } from 'bun:test';

import { parseJsonLine } from '@fokink/mud-test-support';

import type { Logger } from '../../src/logging/types.ts';

export function expectInvalidLevelRejected(
  logger: Logger,
  lines: readonly string[],
): void {
  const setInvalidLevel = (): void => {
    // @ts-expect-error Runtime callers can supply a level outside LogLevel.
    logger.setLevel('trace');
  };
  expect(setInvalidLevel).toThrow(TypeError);
  expect(setInvalidLevel).toThrow(/trace/);

  logger.info({}, 'filtered');
  logger.warn({}, 'kept');
  expect(lines.map((line) => parseJsonLine(line).level)).toEqual(['warn']);
}
