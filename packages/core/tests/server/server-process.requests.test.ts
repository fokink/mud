import { afterEach, beforeEach, describe, expect, vi, test } from 'bun:test';

import { isRecord, nextTurn } from 'mud-framework-test-support';

import { BusinessError } from '../../src/shared/wire-codes.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { heldHandler } from '../support/dispatcher.ts';
import {
  echoRegistration,
  publicMethod,
  requestMessage,
  results,
  sendRaw,
  startRequestServer as startServer,
} from '../support/server-process.ts';

describe('runServerProcess requests', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('executes a request and answers with a result', async () => {
    const harness = startServer({
      extensions: [{ name: 'echo', register: echoRegistration }],
    });
    // `startServer` already drove the handshake, so the Server is ready here.
    await harness.ready;

    harness.portal.send(requestMessage({ payload: 'ping' }));
    await harness.received();

    expect(results(harness.messages)).toEqual([
      {
        type: 'result',
        requestId: 'req-1',
        attemptId: 1,
        ok: true,
        result: 'ping',
      },
    ]);
    await harness.stop();
  });

  test('rejects a request missing only its attemptId before opening a transaction', async () => {
    let calls = 0;
    const backend = new MemoryStorageBackend();
    const harness = startServer({
      backend,
      extensions: [
        publicMethod('echo', async (ctx, payload) => {
          calls += 1;
          await ctx.storage.execute('INSERT 1');
          return payload;
        }),
      ],
    });
    await harness.ready;
    const valid = requestMessage({ attemptId: 41 });
    const { attemptId: _attemptId, ...untagged } = valid;
    sendRaw(harness.portal, untagged);
    await nextTurn();
    expect(
      harness.logs().filter((line) => line.msg === 'ipc message rejected'),
    ).toMatchObject([
      {
        level: 'warn',
        code: 'INVALID_IPC_MESSAGE',
        reason:
          'ipc "request" field "attemptId" must be a positive safe integer, received undefined',
      },
    ]);
    expect(calls).toBe(0);
    expect(backend.stats()).toEqual({ committed: 0, rolledBack: 0 });
    expect(results(harness.messages)).toEqual([]);

    harness.portal.send(valid);
    await harness.received();
    expect(calls).toBe(1);
    expect(backend.stats()).toEqual({ committed: 1, rolledBack: 0 });
    expect(results(harness.messages)).toEqual([
      {
        type: 'result',
        requestId: 'req-1',
        attemptId: 41,
        ok: true,
        result: 'hi',
      },
    ]);
    await harness.stop();
  });

  test('echoes the attemptId of each success and failure for a reused requestId', async () => {
    const harness = startServer({
      extensions: [{ name: 'echo', register: echoRegistration }],
    });
    await harness.ready;

    harness.portal.send(requestMessage({ attemptId: 41 }));
    await harness.received();
    harness.portal.send(
      requestMessage({ attemptId: 42, method: 'missing', sessionId: 's1' }),
    );
    await harness.received(2);

    expect(results(harness.messages)).toMatchObject([
      { requestId: 'req-1', attemptId: 41, ok: true, result: 'hi' },
      {
        requestId: 'req-1',
        attemptId: 42,
        requestSessionId: 's1',
        ok: false,
        error: { code: 'UNKNOWN_METHOD' },
      },
    ]);
    await harness.stop();
  });

  test('maps a thrown handler error to a failure result with its code', async () => {
    const harness = startServer({
      extensions: [
        {
          name: 'failures',
          register: (dispatcher) => {
            dispatcher.register(
              'explode',
              () => Promise.reject(new Error('business failure')),
              { access: 'public' },
            );
            dispatcher.register(
              'denied',
              () =>
                Promise.reject(
                  new BusinessError('BUSINESS_DENIED', 'not allowed'),
                ),
              { access: 'public' },
            );
          },
        },
      ],
    });
    await harness.ready;

    harness.portal.send(requestMessage({ method: 'explode' }));
    harness.portal.send(
      requestMessage({ requestId: 'req-2', attemptId: 2, method: 'denied' }),
    );
    await harness.received(2);

    expect(results(harness.messages)).toEqual([
      {
        type: 'result',
        requestId: 'req-1',
        attemptId: 1,
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: 'business failure' },
      },
      {
        type: 'result',
        requestId: 'req-2',
        attemptId: 2,
        ok: false,
        error: { code: 'BUSINESS_DENIED', message: 'not allowed' },
      },
    ]);
    await harness.stop();
  });

  test('maps an event overflow to INTERNAL_ERROR with the configured limit', async () => {
    const harness = startServer({
      maxEventsPerRequest: 2,
      extensions: [
        {
          name: 'events',
          register: (dispatcher) => {
            dispatcher.register(
              'spam',
              (ctx) => {
                ctx.emit('one', 1);
                ctx.emit('two', 2);
                ctx.emit('three', 3);
                return Promise.resolve('ok');
              },
              { access: 'public' },
            );
          },
        },
      ],
    });
    await harness.ready;

    harness.portal.send(requestMessage({ method: 'spam' }));
    await harness.received();

    const [outcome] = results(harness.messages);
    expect(outcome).toMatchObject({
      type: 'result',
      requestId: 'req-1',
      attemptId: 1,
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    });
    if (outcome === undefined || outcome.ok) {
      throw new Error('expected a failed result');
    }
    expect(outcome.error.message).toContain('at most 2 events');
    await harness.stop();
  });

  test('maps an unknown method to UNKNOWN_METHOD', async () => {
    const harness = startServer({
      extensions: [{ name: 'echo', register: echoRegistration }],
    });
    await harness.ready;

    harness.portal.send(requestMessage({ method: 'missing' }));
    await harness.received();

    const [outcome] = results(harness.messages);
    expect(outcome).toMatchObject({
      ok: false,
      error: { code: 'UNKNOWN_METHOD' },
    });
    await harness.stop();
  });

  test('carries the session change a handler bound into the result message', async () => {
    const harness = startServer({
      extensions: [
        {
          name: 'auth',
          register: (dispatcher) => {
            dispatcher.register(
              'login',
              async (ctx) => {
                ctx.bindSession('session-1');
                return 'welcome';
              },
              { access: 'public', mayChangeSession: true },
            );
          },
        },
      ],
    });
    await harness.ready;

    harness.portal.send(requestMessage({ method: 'login' }));
    await harness.received();

    expect(results(harness.messages)).toEqual([
      {
        type: 'result',
        requestId: 'req-1',
        attemptId: 1,
        ok: true,
        result: 'welcome',
        sessionChange: { type: 'bind', sessionId: 'session-1' },
      },
    ]);
    await harness.stop();
  });

  test('omits the session change from the result when the handler changes nothing', async () => {
    const harness = startServer({
      extensions: [{ name: 'echo', register: echoRegistration }],
    });
    await harness.ready;

    harness.portal.send(requestMessage());
    await harness.received();

    expect(results(harness.messages)).toEqual([
      {
        type: 'result',
        requestId: 'req-1',
        attemptId: 1,
        ok: true,
        result: 'hi',
      },
    ]);
    // `DispatcherExecutor` omits the key entirely for an unbound success, so
    // "absent" is literally what "unbound" looks like in the result.
    // `toBeUndefined` would also pass on a present-but-undefined key, i.e. on
    // the shape this asserts against, so the assertion is on the key's
    // presence.
    const raw = harness.messages.find(
      (message) => isRecord(message) && message.type === 'result',
    );
    if (!isRecord(raw)) {
      throw new Error('expected a raw result message');
    }
    expect(raw).not.toHaveProperty('sessionChange');
    await harness.stop();
  });

  test('maps a request timeout to FRAMEWORK_TIMEOUT', async () => {
    const held = heldHandler('late');
    const harness = startServer({
      timeoutMs: 10,
      extensions: [publicMethod('slow', held.handler)],
    });
    await harness.ready;

    harness.portal.send(requestMessage({ method: 'slow' }));
    await held.entered;
    vi.advanceTimersByTime(10);
    await harness.received();

    const [outcome] = results(harness.messages);
    expect(outcome).toMatchObject({
      ok: false,
      error: { code: 'FRAMEWORK_TIMEOUT' },
    });
    // Let the abandoned handler settle before closing the backend.
    held.release();
    await harness.transactionsSettled();
    await harness.stop();
  });

  test('ignores a request that arrives before hello', async () => {
    // Nothing can run before `ready`, and a Portal that delivers
    // early is out of protocol. The fault is logged instead of
    // silently tolerated.
    const harness = startServer({
      autoHandshake: false,
      extensions: [{ name: 'echo', register: echoRegistration }],
    });

    harness.portal.send(requestMessage());
    await harness.logged('code', 'REQUEST_BEFORE_READY');

    expect(results(harness.messages)).toEqual([]);
    const warnings = harness
      .logs()
      .filter((line) => line.code === 'REQUEST_BEFORE_READY');
    expect(warnings).toHaveLength(1);
    await harness.stop();
  });

  test('logs REQUEST_BEFORE_READY once, not once per request', async () => {
    // The timing fault stays diagnosable without letting the log volume track
    // the request rate.
    const harness = startServer({
      autoHandshake: false,
      extensions: [{ name: 'echo', register: echoRegistration }],
    });

    for (let index = 0; index < 5; index += 1) {
      harness.portal.send(
        requestMessage({ requestId: `req-${index}`, attemptId: index + 1 }),
      );
    }
    await harness.logged('code', 'REQUEST_BEFORE_READY');

    expect(results(harness.messages)).toEqual([]);
    const warnings = harness
      .logs()
      .filter((line) => line.code === 'REQUEST_BEFORE_READY');
    expect(warnings).toHaveLength(1);
    await harness.stop();
  });

  test('starts executing requests once ready, without a second warning', async () => {
    const harness = startServer({
      autoHandshake: false,
      extensions: [{ name: 'echo', register: echoRegistration }],
    });

    harness.portal.send(requestMessage({ requestId: 'req-1' }));
    await harness.logged('code', 'REQUEST_BEFORE_READY');
    harness.portal.send({ type: 'hello' });
    harness.portal.send({ type: 'activate' });
    await harness.ready;
    harness.portal.send(requestMessage({ requestId: 'req-2', attemptId: 2 }));
    await harness.received();

    expect(results(harness.messages)).toEqual([
      {
        type: 'result',
        requestId: 'req-2',
        attemptId: 2,
        ok: true,
        result: 'hi',
      },
    ]);
    const warnings = harness
      .logs()
      .filter((line) => line.code === 'REQUEST_BEFORE_READY');
    expect(warnings).toHaveLength(1);
    await harness.stop();
  });

  test('runs the same in-flight attempt only once', async () => {
    let calls = 0;
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const harness = startServer({
      extensions: [
        publicMethod('slow', async () => {
          calls += 1;
          entered.resolve();
          await gate.promise;
          return 'done';
        }),
      ],
    });
    await harness.ready;

    harness.portal.send(requestMessage({ method: 'slow', replayCount: 0 }));
    await entered.promise;
    harness.portal.send(requestMessage({ method: 'slow', replayCount: 1 }));
    await harness.logged('code', 'DUPLICATE_REQUEST');
    gate.resolve();
    await harness.received();

    expect(calls).toBe(1);
    expect(results(harness.messages)).toHaveLength(1);
    const duplicates = harness
      .logs()
      .filter((line) => line.code === 'DUPLICATE_REQUEST');
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]?.replayCount).toBe(1);
    await harness.stop();
  });

  test('logs DUPLICATE_REQUEST once per in-flight attempt, not once per replay', async () => {
    const held = heldHandler('done');
    const harness = startServer({
      extensions: [publicMethod('slow', held.handler)],
    });
    await harness.ready;

    harness.portal.send(requestMessage({ method: 'slow', replayCount: 0 }));
    await held.entered;
    for (let replayCount = 1; replayCount <= 5; replayCount += 1) {
      harness.portal.send(requestMessage({ method: 'slow', replayCount }));
    }
    await harness.logged('code', 'DUPLICATE_REQUEST');
    held.release();
    await harness.received();

    const duplicates = harness
      .logs()
      .filter((line) => line.code === 'DUPLICATE_REQUEST');
    expect(duplicates).toHaveLength(1);
    await harness.stop();
  });

  test('logs each duplicate attempt once across two replay rounds with 101 requests in flight', async () => {
    const requestIds = Array.from(
      { length: 101 },
      (_, index) => `req-${index}`,
    );
    const calls: string[] = [];
    const allEntered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const harness = startServer({
      extensions: [
        publicMethod('slow', async (ctx) => {
          calls.push(ctx.requestId);
          if (calls.length === requestIds.length) allEntered.resolve();
          await gate.promise;
          return 'done';
        }),
      ],
    });
    await harness.ready;

    const requests = requestIds.map((requestId, index) =>
      requestMessage({
        requestId,
        attemptId: index + 1,
        connectionId: `connection-${requestId}`,
        method: 'slow',
      }),
    );
    for (const message of requests) harness.portal.send(message);
    await allEntered.promise;
    for (const replayCount of [1, 2]) {
      for (const message of requests) {
        harness.portal.send({ ...message, replayCount });
      }
    }
    await harness.logged('code', 'DUPLICATE_REQUEST', requestIds.length);
    gate.resolve();
    await harness.received(requestIds.length);
    await harness.transactionsSettled();
    await harness.stop();

    const duplicates = harness
      .logs()
      .filter((line) => line.code === 'DUPLICATE_REQUEST');
    expect(duplicates).toHaveLength(101);
    for (const requestId of requestIds) {
      expect(
        duplicates.find((line) => line.requestId === requestId),
      ).toMatchObject({
        level: 'warn',
        requestId,
        connectionId: `connection-${requestId}`,
        clientRequestId: 'client-1',
        extension: 'slow',
        replayCount: 1,
        reason: 'request is already in flight',
      });
    }
    expect(calls.toSorted()).toEqual(requestIds.toSorted());
    expect(
      results(harness.messages)
        .map((message) => message.requestId)
        .toSorted(),
    ).toEqual(requestIds.toSorted());
  });

  test('logs DUPLICATE_REQUEST again when the same attempt is replayed after settlement', async () => {
    let calls = 0;
    let entered = Promise.withResolvers<void>();
    let gate = Promise.withResolvers<void>();
    const harness = startServer({
      extensions: [
        publicMethod('slow', async () => {
          calls += 1;
          entered.resolve();
          await gate.promise;
          return 'done';
        }),
      ],
    });
    await harness.ready;

    harness.portal.send(requestMessage({ method: 'slow', replayCount: 0 }));
    await entered.promise;
    harness.portal.send(requestMessage({ method: 'slow', replayCount: 1 }));
    await harness.logged('code', 'DUPLICATE_REQUEST');
    gate.resolve();
    await harness.received();

    entered = Promise.withResolvers<void>();
    gate = Promise.withResolvers<void>();
    harness.portal.send(requestMessage({ method: 'slow', replayCount: 2 }));
    await entered.promise;
    harness.portal.send(requestMessage({ method: 'slow', replayCount: 3 }));
    await harness.logged('code', 'DUPLICATE_REQUEST', 2);
    gate.resolve();
    await harness.received(2);

    const duplicates = harness
      .logs()
      .filter((line) => line.code === 'DUPLICATE_REQUEST');
    expect(duplicates).toHaveLength(2);
    expect(duplicates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ requestId: 'req-1', replayCount: 1 }),
        expect.objectContaining({ requestId: 'req-1', replayCount: 3 }),
      ]),
    );
    expect(calls).toBe(2);
    expect(results(harness.messages)).toHaveLength(2);
    await harness.stop();
  });
});
