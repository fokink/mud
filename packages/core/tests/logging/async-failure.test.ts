import { expect, test } from 'bun:test';
import { silentLogger, tick } from '@fokink/mud-test-support';
import { createJsonLogger } from '../../src/logging/json-logger.ts';
import { safeLogger } from '../../src/logging/safe-logger.ts';

test.each(['logger', 'sink'])(
  'an async %s rejection stays inside the logging boundary',
  async (source) => {
    let calls = 0;
    const reject = async () => {
      await Promise.resolve();
      calls++;
      throw new Error('async log write failed');
    };
    // Structural typing permits async implementations behind void callbacks.
    const injected = { ...silentLogger(), warn: reject };
    const options = { sink: reject };
    const logger =
      source === 'logger' ? safeLogger(injected) : createJsonLogger(options);
    logger.warn({}, 'warning');
    // Bun reports unhandled rejections as test failures on the next turn.
    await tick();
    expect(calls).toBe(1);
  },
);
