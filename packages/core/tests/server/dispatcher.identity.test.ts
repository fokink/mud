import { describe, expect, test } from 'bun:test';

import { rejectionOf } from 'mud-framework-test-support';

import type {
  DispatcherOptions,
  Handler,
} from '../../src/server/dispatcher.ts';
import { Dispatcher } from '../../src/server/dispatcher.ts';
import { CLIENT_REQUEST_ID_EMPTY_MESSAGE } from '../../src/shared/validation.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { quietDispatcher } from '../support/dispatcher.ts';

function identityDispatcher(
  options: Pick<DispatcherOptions, 'createRequestId'> = {},
) {
  const backend = new MemoryStorageBackend();
  return quietDispatcher({ backend, timeoutMs: 1000, ...options });
}

function registerInspector(dispatcher: Dispatcher, handler: Handler): void {
  dispatcher.register('inspect', handler, { access: 'public' });
}

function loggingInspector() {
  const { dispatcher, lines } = identityDispatcher();
  registerInspector(dispatcher, async (ctx) => {
    ctx.logger.info({ detail: 'inside handler' }, 'handler ran');
    return null;
  });
  return { dispatcher, lines };
}

describe('Dispatcher.identity', () => {
  test('generates a request id with the default factory', async () => {
    const backend = new MemoryStorageBackend();
    const dispatcher = new Dispatcher({ backend, timeoutMs: 1000 });
    let seen = '';
    registerInspector(dispatcher, async (ctx) => {
      seen = ctx.requestId;
      return null;
    });

    await dispatcher.dispatch('inspect', null, { attemptId: 1 });

    expect(seen).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('uses an injected request id factory', async () => {
    const { dispatcher } = identityDispatcher({
      createRequestId: () => 'fixed-id',
    });
    let seen = '';
    registerInspector(dispatcher, async (ctx) => {
      seen = ctx.requestId;
      return null;
    });

    await dispatcher.dispatch('inspect', null, { attemptId: 1 });

    expect(seen).toBe('fixed-id');
  });

  test('prefers meta.requestId so a replay keeps the original id', async () => {
    const { dispatcher } = identityDispatcher({
      createRequestId: () => 'fresh-id',
    });
    const seen: string[] = [];
    registerInspector(dispatcher, async (ctx) => {
      seen.push(ctx.requestId);
      return null;
    });

    await dispatcher.dispatch('inspect', null, {
      attemptId: 1,
      requestId: 'original-id',
    });
    await dispatcher.dispatch('inspect', null, { attemptId: 1 });

    expect(seen).toEqual(['original-id', 'fresh-id']);
  });

  test('carries connection, client request and session ids into the context', async () => {
    const { dispatcher } = identityDispatcher();
    let seen: Record<string, unknown> = {};
    registerInspector(dispatcher, async (ctx) => {
      expect(ctx).not.toHaveProperty('attemptId');
      seen = {
        connectionId: ctx.connectionId,
        clientRequestId: ctx.clientRequestId,
        sessionId: ctx.sessionId,
      };
      return null;
    });

    await dispatcher.dispatch('inspect', null, {
      attemptId: 1,
      connectionId: 'c1',
      clientRequestId: 'client-1',
      sessionId: 's1',
    });

    expect(seen).toEqual({
      connectionId: 'c1',
      clientRequestId: 'client-1',
      sessionId: 's1',
    });
  });

  test('leaves the client request id absent when the caller supplied none', async () => {
    const { dispatcher } = identityDispatcher();
    let seen: Record<string, unknown> = {};
    let hasClientRequestId = true;
    registerInspector(dispatcher, async (ctx) => {
      // Type-level: the handler sees the optional string, never a sentinel.
      const clientRequestId: string | undefined = ctx.clientRequestId;
      hasClientRequestId = Object.hasOwn(ctx, 'clientRequestId');
      seen = {
        connectionId: ctx.connectionId,
        clientRequestId,
        sessionId: ctx.sessionId,
      };
      return null;
    });

    await dispatcher.dispatch('inspect', null, { attemptId: 1 });

    expect(hasClientRequestId).toBe(false);
    expect(seen).toEqual({
      connectionId: '',
      clientRequestId: undefined,
      sessionId: undefined,
    });
  });

  test('rejects an explicitly empty client request id', async () => {
    const { dispatcher, lines } = identityDispatcher();
    let ran = false;
    registerInspector(dispatcher, async () => {
      ran = true;
      return null;
    });

    const error = await rejectionOf(
      dispatcher.dispatch('inspect', null, {
        attemptId: 1,
        requestId: 'req-empty',
        clientRequestId: '',
      }),
    );
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(CLIENT_REQUEST_ID_EMPTY_MESSAGE);
    expect(ran).toBe(false);
    expect(lines).toEqual([]);
    // The refusal happens before any in-flight entry exists, so the caller
    // cannot cancel a request that was never accepted.
    expect(dispatcher.cancel('req-empty', 'TEST', 1)).toBe(false);
  });

  test('binds the request ids onto ctx.logger', async () => {
    const { dispatcher, lines } = loggingInspector();

    await dispatcher.dispatch('inspect', null, {
      attemptId: 1,
      requestId: 'req-9',
      connectionId: 'c9',
      clientRequestId: 'client-9',
    });

    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      level: 'info',
      msg: 'handler ran',
      requestId: 'req-9',
      connectionId: 'c9',
      clientRequestId: 'client-9',
      detail: 'inside handler',
    });
  });

  test('omits clientRequestId from the log bindings when absent', async () => {
    const { dispatcher, lines } = loggingInspector();

    await dispatcher.dispatch('inspect', null, {
      attemptId: 1,
      requestId: 'req-9',
    });

    const line = JSON.parse(lines[0] ?? '');
    expect(line).toMatchObject({
      msg: 'handler ran',
      requestId: 'req-9',
      detail: 'inside handler',
    });
    expect(line).not.toHaveProperty('clientRequestId');
  });
});
