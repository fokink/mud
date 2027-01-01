import { describe, expect, vi, test } from 'bun:test';

import { nextTurn, parseFrame, silentLogger } from '@fokink/mud-test-support';

import { ConnectionLayer } from '../../src/portal/connection-layer.ts';
import type { ExecutorOutcome } from '../../src/shared/executor.ts';
import { FakeTransport } from '../fixtures/fake-transport.ts';
import {
  executorHarness,
  harness,
  lastFrame,
  readyExecutor,
} from '../support/connection-layer.ts';
import { heldHandler } from '../support/dispatcher.ts';

describe('ConnectionLayer request', () => {
  test('dispatches a request and replies with the handler result', async () => {
    const { transport, backend, dispatcher } = await harness();
    dispatcher.register(
      'echo',
      async (ctx, payload) => {
        await ctx.storage.execute('INSERT 1', [payload]);
        return payload;
      },
      { access: 'public' },
    );
    transport.connect('c1');

    await transport.receive('c1', '{"id":"r1","method":"echo","payload":"hi"}');

    expect(lastFrame(transport, 'c1')).toEqual({
      id: 'r1',
      ok: true,
      result: 'hi',
    });
    expect(backend.stats()).toEqual({ committed: 1, rolledBack: 0 });
  });

  test('processes requests on one connection strictly in order', async () => {
    const { transport, dispatcher } = await harness();
    const log: string[] = [];
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    dispatcher.register(
      'work',
      async (_ctx, payload) => {
        const label = String(payload);
        log.push(`${label}:start`);
        if (label === 'a') {
          firstStarted.resolve();
          await releaseFirst.promise;
        }
        log.push(`${label}:end`);
        return label;
      },
      { access: 'public' },
    );
    transport.connect('c1');

    const first = transport.receive(
      'c1',
      '{"id":"1","method":"work","payload":"a"}',
    );
    await firstStarted.promise;
    const second = transport.receive(
      'c1',
      '{"id":"2","method":"work","payload":"b"}',
    );
    expect(log).toEqual(['a:start']);
    releaseFirst.resolve();
    await Promise.all([first, second]);

    // The second request must not even start before the first has finished:
    // its writes have to be visible to it.
    expect(log).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
    expect(transport.sentTo('c1').map(parseFrame)).toEqual([
      { id: '1', ok: true, result: 'a' },
      { id: '2', ok: true, result: 'b' },
    ]);
  });

  test('processes requests on different connections concurrently', async () => {
    const { transport, dispatcher } = await harness({ timeoutMs: 2000 });
    const barrier = Promise.withResolvers<void>();
    let active = 0;
    dispatcher.register(
      'barrier',
      async () => {
        active += 1;
        if (active === 2) {
          barrier.resolve();
        }
        // Deadlocks (then times out) if the layer serialized across connections.
        await barrier.promise;
        return active;
      },
      { access: 'public' },
    );
    transport.connect('c1');
    transport.connect('c2');

    await Promise.all([
      transport.receive('c1', '{"id":"1","method":"barrier"}'),
      transport.receive('c2', '{"id":"2","method":"barrier"}'),
    ]);

    expect(active).toBe(2);
    expect(lastFrame(transport, 'c1')).toEqual({
      id: '1',
      ok: true,
      result: 2,
    });
    expect(lastFrame(transport, 'c2')).toEqual({
      id: '2',
      ok: true,
      result: 2,
    });
  });

  test('maps a handler failure to INTERNAL_ERROR', async () => {
    const { transport, dispatcher } = await harness();
    dispatcher.register(
      'explode',
      async () => {
        throw new Error('business failure');
      },
      { access: 'public' },
    );
    transport.connect('c1');

    await transport.receive('c1', '{"id":"r1","method":"explode"}');

    expect(lastFrame(transport, 'c1')).toEqual({
      id: 'r1',
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: 'business failure' },
    });
  });

  test('replies with the executor failure without throwing', async () => {
    const { transport, layer, logs } = executorHarness(() =>
      Promise.resolve({
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: 'backend is gone' },
      }),
    );
    await layer.start();
    transport.connect('c1');

    await transport.receive('c1', '{"id":"r1","method":"echo"}');

    expect(lastFrame(transport, 'c1')).toEqual({
      id: 'r1',
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: 'backend is gone' },
    });
    const failed = logs().filter((entry) => entry.level === 'error');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      method: 'echo',
      code: 'INTERNAL_ERROR',
      reason: 'backend is gone',
      connectionId: 'c1',
      clientRequestId: 'r1',
    });
    expect(failed[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(failed[0]?.durationMs)).toBe(true);
    await layer.stop();
  });

  test('answers an executor outcome that is missing its error instead of dropping the request', async () => {
    const transport = new FakeTransport();
    // The regression this covers: `{ok:false}` without `error` used to produce
    // no frame at all, so the client waited forever. The type says it cannot
    // happen; an executor is outside code, so it is checked anyway.
    const executor = readyExecutor(() =>
      Promise.resolve({ ok: false } as ExecutorOutcome),
    );
    const layer = new ConnectionLayer({
      transport,
      executor,
      logger: silentLogger(),
    });
    await layer.start();
    transport.connect('c1');

    await transport.receive('c1', '{"id":"r1","method":"echo"}');

    const frames = transport.sentTo('c1').map(parseFrame);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({
      id: 'r1',
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'executor returned a malformed outcome',
      },
    });
    await layer.stop();
  });

  test('a throwing result getter fails before binding and leaves the writer usable', async () => {
    const { transport, layer, logs } = executorHarness(
      async ({ method, sessionId }) => {
        if (method === 'identity')
          return { ok: true, result: sessionId ?? null };
        return {
          ok: true,
          sessionChange: { type: 'bind', sessionId: 's1' },
          get result(): never {
            throw new Error('unreadable result');
          },
        };
      },
    );
    await layer.start();
    transport.connect('c1');
    try {
      await transport.receive('c1', '{"id":"1","method":"bind"}');
      await transport.receive('c1', '{"id":"2","method":"identity"}');
      expect(transport.sentTo('c1').map(parseFrame)).toMatchObject([
        { id: '1', ok: false, error: { code: 'INTERNAL_ERROR' } },
        { id: '2', ok: true, result: null },
      ]);
      expect(
        logs().filter((line) => line.code === 'INTERNAL_ERROR'),
      ).toMatchObject([{ clientRequestId: '1', level: 'error' }]);
    } finally {
      await layer.stop();
    }
  });

  test('delivers the validated event payload without a second getter read', async () => {
    let reads = 0;
    const { transport, layer } = executorHarness(async () => ({
      ok: true,
      result: 'bound',
      sessionChange: { type: 'bind', sessionId: 's1' },
      events: [
        {
          targets: [{ kind: 'session', sessionId: 's1' }],
          event: 'note',
          get payload() {
            if (++reads > 1) throw new Error('payload read twice');
            return 'first';
          },
        },
      ],
    }));
    await layer.start();
    transport.connect('c1');
    try {
      await transport.receive('c1', '{"id":"1","method":"bind"}');
      await nextTurn();
      expect(transport.sentTo('c1').map(parseFrame)).toMatchObject([
        { id: '1', ok: true, result: 'bound' },
        { kind: 'event', event: 'note', payload: 'first' },
      ]);
      expect(reads).toBe(1);
    } finally {
      await layer.stop();
    }
  });

  test('a failed outcome reads only its error branch and snapshots its code once', async () => {
    let reads = 0;
    const failure = {
      ok: false as const,
      error: {
        get code() {
          if (++reads > 1) throw new Error('code read twice');
          return 'DENIED';
        },
        message: 'not allowed',
      },
      get events(): never {
        throw new Error('unexpected events read');
      },
      get sessionChange(): never {
        throw new Error('unexpected change read');
      },
    };
    const { transport, layer } = executorHarness(async () => failure);
    await layer.start();
    transport.connect('c1');
    try {
      await transport.receive('c1', '{"id":"1","method":"work"}');
      expect(lastFrame(transport, 'c1')).toEqual({
        id: '1',
        ok: false,
        error: { code: 'DENIED', message: 'not allowed' },
      });
      expect(reads).toBe(1);
    } finally {
      await layer.stop();
    }
  });

  // One case per malformed outcome branch that the tests
  // above do not reach. Every case asserts a reply, because a rejected outcome
  // that produced no frame would be a silent drop.
  //
  // Two inputs are chosen to make their branch observable rather than merely
  // exercised: `error: null` has no readable fields, so without the
  // `isRecord(error)` guard `error.code` throws instead of rejecting cleanly;
  // `code: { length: 5 }` would pass the length check on its own, so only the
  // `typeof code === 'string'` guard refuses it.
  const malformedOutcomes: readonly (readonly [string, unknown])[] = [
    ['value is not an object at all', null],
    ['ok is neither true nor false', { ok: 'yes' }],
    ['error is not an object', { ok: false, error: null }],
    [
      'error code is not a string',
      { ok: false, error: { code: { length: 5 }, message: 'boom' } },
    ],
    [
      'error code is empty',
      { ok: false, error: { code: '', message: 'boom' } },
    ],
    [
      'error message is not a string',
      { ok: false, error: { code: 'INTERNAL_ERROR', message: 7 } },
    ],
    [
      'sessionChange is not an object',
      { ok: true, result: null, sessionChange: 'bind' },
    ],
    [
      'sessionChange type is unknown',
      { ok: true, result: null, sessionChange: { type: 'rebind' } },
    ],
    [
      'bind change has no session id',
      { ok: true, result: null, sessionChange: { type: 'bind' } },
    ],
    [
      'bind change has an empty session id',
      {
        ok: true,
        result: null,
        sessionChange: { type: 'bind', sessionId: '' },
      },
    ],
    [
      'unbind change carries a session id',
      {
        ok: true,
        result: null,
        sessionChange: { type: 'unbind', sessionId: 's1' },
      },
    ],
  ];

  for (const [label, outcome] of malformedOutcomes) {
    test(`answers an executor outcome whose ${label} instead of dropping the request`, async () => {
      const transport = new FakeTransport();
      const executor = readyExecutor(() =>
        Promise.resolve(outcome as ExecutorOutcome),
      );
      const layer = new ConnectionLayer({
        transport,
        executor,
        logger: silentLogger(),
      });
      await layer.start();
      transport.connect('c1');

      await transport.receive('c1', '{"id":"r1","method":"echo"}');

      const frames = transport.sentTo('c1').map(parseFrame);
      expect(frames).toHaveLength(1);
      expect(frames[0]).toEqual({
        id: 'r1',
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: 'executor returned a malformed outcome',
        },
      });
      await layer.stop();
    });
  }

  test('maps a throwing executor to INTERNAL_ERROR instead of dropping the request', async () => {
    const { transport, layer, logs } = executorHarness(() =>
      Promise.reject(new Error('boom')),
    );
    await layer.start();
    transport.connect('c1');

    await transport.receive('c1', '{"id":"r1","method":"echo"}');

    expect(lastFrame(transport, 'c1')).toEqual({
      id: 'r1',
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: 'boom' },
    });
    const failed = logs().filter((entry) => entry.level === 'error');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      method: 'echo',
      code: 'INTERNAL_ERROR',
      reason: 'boom',
    });
    await layer.stop();
  });

  test('maps an unregistered method to UNKNOWN_METHOD', async () => {
    const { transport } = await harness();
    transport.connect('c1');

    await transport.receive('c1', '{"id":"r1","method":"missing"}');

    const frame = lastFrame(transport, 'c1');
    expect(frame.id).toBe('r1');
    expect(frame.ok).toBe(false);
    expect(frame.error).toMatchObject({ code: 'UNKNOWN_METHOD' });
    expect(frame.result).toBeUndefined();
  });

  test('maps a timeout to FRAMEWORK_TIMEOUT', async () => {
    vi.useFakeTimers();
    try {
      const { transport, dispatcher } = await harness({ timeoutMs: 15 });
      const held = heldHandler('late');
      dispatcher.register('slow', held.handler, { access: 'public' });
      transport.connect('c1');

      const request = transport.receive('c1', '{"id":"r1","method":"slow"}');
      await held.entered;
      vi.advanceTimersByTime(15);
      await request;
      const frame = lastFrame(transport, 'c1');
      expect(frame.id).toBe('r1');
      expect(frame.ok).toBe(false);
      expect(frame.error).toMatchObject({ code: 'FRAMEWORK_TIMEOUT' });
      expect(frame.result).toBeUndefined();

      held.release();
      await nextTurn();
    } finally {
      vi.useRealTimers();
    }
  });

  test('answers a session-gated handler with AUTH_REQUIRED', async () => {
    const { transport, dispatcher } = await harness({
      createRequestId: () => 'req-refused',
    });
    dispatcher.register('inspect', async () => null);
    transport.connect('c1');

    await transport.receive('c1', '{"id":"r1","method":"inspect"}');

    expect(lastFrame(transport, 'c1')).toMatchObject({
      id: 'r1',
      ok: false,
      error: { code: 'AUTH_REQUIRED' },
    });
  });

  test('answers a policy refusal with FORBIDDEN', async () => {
    const { transport, dispatcher } = await harness({
      createRequestId: () => 'req-forbidden',
      authorize: () => false,
    });
    dispatcher.register('inspect', async () => null, { access: 'public' });
    transport.connect('c1');

    await transport.receive('c1', '{"id":"r1","method":"inspect"}');

    expect(lastFrame(transport, 'c1')).toMatchObject({
      id: 'r1',
      ok: false,
      error: { code: 'FORBIDDEN' },
    });
  });

  test('logs a business failure at warn and a framework failure at error', async () => {
    const outcomes: ExecutorOutcome[] = [
      {
        ok: false,
        error: { code: 'PLAYER_NOT_FOUND', message: 'no such player' },
      },
      {
        ok: false,
        error: { code: 'FRAMEWORK_TIMEOUT', message: 'timed out' },
      },
      {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: 'boom' },
      },
    ];
    const { transport, layer, logs } = executorHarness(() => {
      const next = outcomes.shift();
      if (next === undefined) {
        throw new Error('no outcome left');
      }
      return Promise.resolve(next);
    });
    await layer.start();
    transport.connect('c1');

    await transport.receive('c1', '{"id":"r1","method":"look"}');
    await transport.receive('c1', '{"id":"r2","method":"look"}');
    await transport.receive('c1', '{"id":"r3","method":"look"}');

    // An expected business refusal must not be recorded at error
    // level, or every "player not found" pages someone.
    const failures = logs().filter((entry) => entry.msg === 'request failed');
    expect(failures.map((entry) => [entry.code, entry.level])).toEqual([
      ['PLAYER_NOT_FOUND', 'warn'],
      ['FRAMEWORK_TIMEOUT', 'error'],
      ['INTERNAL_ERROR', 'error'],
    ]);
    await layer.stop();
  });
});
