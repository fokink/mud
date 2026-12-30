import { describe, expect, test, vi } from 'bun:test';

import { rejectionOf, throwingLogger } from 'mud-framework-test-support';

import { Dispatcher } from '../../src/server/dispatcher.ts';
import {
  FrameworkTimeoutError,
  UnknownHandlerError,
} from '../../src/shared/wire-codes.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';

describe('Dispatcher logger safety', () => {
  test('returns the result and Session binding when the logger throws', async () => {
    const dispatcher = new Dispatcher({
      backend: new MemoryStorageBackend(),
      timeoutMs: 1000,
      logger: throwingLogger(),
    });
    dispatcher.register(
      'login',
      (ctx) => {
        ctx.bindSession('s1');
        return Promise.resolve('ok');
      },
      { access: 'public', mayChangeSession: true },
    );

    const result = await dispatcher.dispatch('login', {}, { attemptId: 1 });

    expect(result).toEqual({
      result: 'ok',
      sessionChange: { type: 'bind', sessionId: 's1' },
    });
    dispatcher.execution.stop();
  }, 2000);

  test('keeps the unknown-method rejection type when the logger throws', async () => {
    const dispatcher = new Dispatcher({
      backend: new MemoryStorageBackend(),
      timeoutMs: 1000,
      logger: throwingLogger(),
    });

    const error = await rejectionOf(
      dispatcher.dispatch('missing', {}, { attemptId: 1 }),
    );

    expect(error).toBeInstanceOf(UnknownHandlerError);
    dispatcher.execution.stop();
  }, 2000);

  test('still times out a hanging handler when the logger throws', async () => {
    vi.useFakeTimers();
    try {
      const dispatcher = new Dispatcher({
        backend: new MemoryStorageBackend(),
        timeoutMs: 10,
        logger: throwingLogger(),
      });
      const entered = Promise.withResolvers<void>();
      dispatcher.register(
        'hang',
        () => {
          entered.resolve();
          return new Promise<never>(() => undefined);
        },
        { access: 'public' },
      );

      const failed = rejectionOf(
        dispatcher.dispatch('hang', {}, { attemptId: 1 }),
      );
      await entered.promise;
      vi.advanceTimersByTime(10);
      expect(await failed).toBeInstanceOf(FrameworkTimeoutError);
      dispatcher.execution.stop();
    } finally {
      vi.useRealTimers();
    }
  }, 2000);
});
