import { describe, expect, test } from 'bun:test';

import { rejectionOf } from '@fokink/mud-test-support';

import { Dispatcher } from '../../src/server/dispatcher.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { quietDispatcher } from '../support/dispatcher.ts';

function dispatcherWith(maxEventsPerRequest: unknown): Dispatcher {
  return new Dispatcher({
    backend: new MemoryStorageBackend(),
    timeoutMs: 1000,
    maxEventsPerRequest: maxEventsPerRequest as number,
  });
}

describe('Dispatcher maxEventsPerRequest validation', () => {
  const contract = 'maxEventsPerRequest must be a safe integer of at least 1';

  // Numbers are shown bare, non-numbers keep their type and scalar text.
  test.each([
    ['string', '2', TypeError, `${contract}, got string "2"`],
    ['null', null, TypeError, contract],
    ['object', { limit: 2 }, TypeError, contract],
    ['zero', 0, RangeError, contract],
    ['negative', -1, RangeError, contract],
    ['fractional', 1.5, RangeError, `${contract}, got 1.5`],
    ['NaN', Number.NaN, RangeError, contract],
    ['Infinity', Number.POSITIVE_INFINITY, RangeError, contract],
    [
      'unsafe integer',
      Number.MAX_SAFE_INTEGER + 1,
      RangeError,
      `${contract}, got 9007199254740992`,
    ],
  ] as const)(
    'rejects %s with the expected error and message',
    (_name, value, errorType, message) => {
      const create = () => dispatcherWith(value);
      expect(create).toThrow(errorType);
      expect(create).toThrow(message);
    },
  );

  test('accepts 1 and rejects the second event', async () => {
    const { dispatcher } = quietDispatcher({
      backend: new MemoryStorageBackend(),
      timeoutMs: 1000,
      maxEventsPerRequest: 1,
    });
    dispatcher.register(
      'one',
      (ctx) => {
        ctx.emit('first', 1);
        return Promise.resolve('ok');
      },
      { access: 'public' },
    );
    dispatcher.register(
      'two',
      (ctx) => {
        ctx.emit('first', 1);
        ctx.emit('second', 2);
        return Promise.resolve('ok');
      },
      { access: 'public' },
    );

    const allowed = await dispatcher.dispatch('one', null, {
      attemptId: 1,
      connectionId: 'conn-1',
    });
    expect(allowed.events ?? []).toHaveLength(1);

    const error = await rejectionOf(
      dispatcher.dispatch('two', null, {
        attemptId: 1,
        connectionId: 'conn-1',
      }),
    );
    expect(error.message).toBe('a request may emit at most 1 event');
  });
});
