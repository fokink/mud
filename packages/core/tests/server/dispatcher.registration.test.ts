import { describe, expect, test } from 'bun:test';

import { rejectionOf } from 'mud-framework-test-support';

import type { Handler, HandlerAccess } from '../../src/server/dispatcher.ts';
import { UnknownHandlerError } from '../../src/shared/wire-codes.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { quietDispatcher } from '../support/dispatcher.ts';

const handler: Handler = async () => null;

function createDispatcher(): ReturnType<typeof quietDispatcher>['dispatcher'] {
  return quietDispatcher({
    backend: new MemoryStorageBackend(),
    timeoutMs: 1000,
  }).dispatcher;
}

describe('Dispatcher handler registration validation', () => {
  test('rejects invalid HandlerOptions before registering anything', async () => {
    const dispatcher = createDispatcher();

    const badAccess = () =>
      dispatcher.register('bad-access', handler, {
        access: 'admin' as HandlerAccess,
      });
    expect(badAccess).toThrow(TypeError);
    expect(badAccess).toThrow(/access/);
    expect(badAccess).toThrow(/admin/);

    const badChange = () =>
      dispatcher.register('bad-change', handler, {
        mayChangeSession: 'yes' as unknown as boolean,
      });
    expect(badChange).toThrow(TypeError);
    expect(badChange).toThrow(/mayChangeSession/);
    expect(badChange).toThrow(/yes/);

    // A refused registration must leave no handler behind.
    const error = await rejectionOf(
      dispatcher.dispatch('bad-access', null, { attemptId: 1 }),
    );
    expect(error).toBeInstanceOf(UnknownHandlerError);
  });
});
