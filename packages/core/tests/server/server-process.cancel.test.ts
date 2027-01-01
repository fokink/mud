import { afterEach, beforeEach, describe, expect, vi, test } from 'bun:test';

import { nextTurn, silentLogger } from '@fokink/mud-test-support';

import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { heldHandler } from '../support/dispatcher.ts';
import {
  publicMethod,
  requestMessage,
  results,
  sendRaw,
  startRequestServer,
  startServer as startWithLogger,
  type HarnessOptions,
} from '../support/server-process.ts';

function startServer(options: Omit<HarnessOptions, 'logger'>) {
  return startRequestServer(options, 'debug');
}

describe('runServerProcess cancel', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('rejects untagged cancels with one or two active attempts and ignores a valid wrong target', async () => {
    const backend = new MemoryStorageBackend();
    const gate = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    const harness = startServer({
      backend,
      extensions: [
        publicMethod('echo', async (ctx, payload) => {
          signals.push(ctx.signal);
          await gate.promise;
          await ctx.storage.execute('INSERT 1');
          return payload;
        }),
      ],
    });
    await harness.ready;
    const cancel = {
      type: 'cancel',
      requestId: 'req-1',
      code: 'TRANSPORT_CLOSED',
    } as const;
    try {
      for (const attemptId of [1, 2]) {
        harness.portal.send(requestMessage({ attemptId, payload: attemptId }));
        await nextTurn();
        expect(signals).toHaveLength(attemptId);
        sendRaw(harness.portal, cancel);
        await nextTurn();
        expect(signals.every((signal) => !signal.aborted)).toBe(true);
      }
      harness.portal.send({ ...cancel, attemptId: 3 });
      await nextTurn();
      expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
      const rejected = harness
        .logs()
        .filter((line) => line.msg === 'ipc message rejected');
      expect(rejected).toHaveLength(2);
      for (const line of rejected) {
        expect(line).toMatchObject({
          level: 'warn',
          code: 'INVALID_IPC_MESSAGE',
          reason:
            'ipc "cancel" field "attemptId" must be a positive safe integer, received undefined',
        });
      }
      expect(
        harness.logs().filter((line) => line.msg === 'cancel ignored'),
      ).toMatchObject([
        { level: 'debug', requestId: 'req-1', reason: 'attempt id mismatch' },
      ]);
      expect(results(harness.messages)).toEqual([]);
    } finally {
      gate.resolve();
      await harness.transactionsSettled();
      await nextTurn();
      await harness.stop();
    }
    expect(backend.stats()).toEqual({ committed: 2, rolledBack: 0 });
    expect(
      results(harness.messages).toSorted((a, b) => a.attemptId - b.attemptId),
    ).toEqual([
      { type: 'result', requestId: 'req-1', attemptId: 1, ok: true, result: 1 },
      { type: 'result', requestId: 'req-1', attemptId: 2, ok: true, result: 2 },
    ]);
  });

  test('skips a handler when the cancel arrives in the same delivery batch', async () => {
    let calls = 0;
    const harness = startServer({
      extensions: [
        publicMethod('echo', (_ctx, payload) => {
          calls += 1;
          return Promise.resolve(payload);
        }),
      ],
    });
    await harness.ready;

    harness.portal.send(requestMessage());
    harness.portal.send({
      type: 'cancel',
      requestId: 'req-1',
      attemptId: 1,
      code: 'FRAMEWORK_TIMEOUT',
    });
    await harness.logged('msg', 'cancelled request skipped');

    expect(calls).toBe(0);
    expect(results(harness.messages)).toEqual([]);
    await harness.stop();
  });

  test.each(['logger.child', 'backend.capabilities'])(
    'honors an exact cancel re-entering through %s before execution',
    async (hook) => {
      const backend = new MemoryStorageBackend();
      const logger = silentLogger();
      let cancel: (() => void) | undefined;
      logger.child = () => {
        if (hook === 'logger.child') cancel?.();
        return logger;
      };
      const capabilities = backend.capabilities.bind(backend);
      backend.capabilities = () => {
        if (hook === 'backend.capabilities') cancel?.();
        return capabilities();
      };
      let calls = 0;
      const harness = startWithLogger({
        backend,
        logger,
        extensions: [publicMethod('echo', async () => ++calls)],
      });
      await harness.ready;
      try {
        cancel = () => {
          cancel = undefined;
          harness.portal.send({
            type: 'cancel',
            requestId: 'req-1',
            attemptId: 1,
            code: 'TRANSPORT_CLOSED',
          });
        };
        harness.portal.send(requestMessage());
        await nextTurn();
        expect(cancel).toBeUndefined();
        expect(calls).toBe(0);
        expect(backend.stats()).toEqual({ committed: 0, rolledBack: 0 });
        expect(results(harness.messages)).toEqual([]);

        harness.portal.send(requestMessage({ attemptId: 2 }));
        await nextTurn();
        expect(results(harness.messages)).toMatchObject([
          { attemptId: 2, ok: true, result: 1 },
        ]);
      } finally {
        await harness.stop();
      }
    },
  );

  test('does not answer a request cancelled while it runs', async () => {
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

    harness.portal.send(requestMessage({ method: 'slow' }));
    await entered.promise;
    harness.portal.send({
      type: 'cancel',
      requestId: 'req-1',
      attemptId: 1,
      code: 'FRAMEWORK_TIMEOUT',
    });
    await harness.logged('msg', 'cancel applied to a running handler');
    gate.resolve();
    await harness.transactionsSettled();

    // Portal settled this attempt locally before sending the cancel.
    expect(calls).toBe(1);
    expect(results(harness.messages)).toEqual([]);
    await harness.stop();
  });

  test('rolls back the writes of a request cancelled while it runs', async () => {
    // The regression this covers: the cancel only muted the result, so the
    // transaction still committed and the Portal's FRAMEWORK_TIMEOUT was a lie.
    let lateWriteError = '';
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const backend = new MemoryStorageBackend();
    const harness = startServer({
      backend,
      extensions: [
        publicMethod('slow', async (ctx) => {
          await ctx.storage.execute('INSERT 1');
          entered.resolve();
          await gate.promise;
          try {
            await ctx.storage.execute('INSERT 2');
            lateWriteError = 'write was accepted';
          } catch (error) {
            lateWriteError =
              error instanceof Error ? error.message : String(error);
          }
          return 'done';
        }),
      ],
    });
    await harness.ready;

    harness.portal.send(requestMessage({ method: 'slow', attemptId: 42 }));
    await entered.promise;
    const cancel = {
      type: 'cancel',
      requestId: 'req-1',
      code: 'FRAMEWORK_TIMEOUT',
    } as const;
    harness.portal.send({ ...cancel, attemptId: 41 });
    await harness.logged('msg', 'cancel ignored');
    expect(
      harness.logs().find((line) => line.msg === 'cancel ignored'),
    ).toMatchObject({
      level: 'debug',
      requestId: 'req-1',
      connectionId: 'c1',
      extension: 'slow',
      reason: 'attempt id mismatch',
    });
    harness.portal.send({ ...cancel, attemptId: 42 });
    await harness.logged('msg', 'cancel applied to a running handler');
    gate.resolve();
    await harness.transactionsSettled();

    const stats = backend.stats();
    expect(stats.committed).toBe(0);
    expect(stats.rolledBack).toBeGreaterThanOrEqual(1);
    expect(lateWriteError).toMatch(/expired/);
    expect(results(harness.messages)).toEqual([]);
    const applied = harness
      .logs()
      .filter((line) => line.msg === 'cancel applied to a running handler');
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({
      level: 'warn',
      code: 'FRAMEWORK_TIMEOUT',
      requestId: 'req-1',
    });
    await harness.stop();
  });

  test('honours the request timeoutMs instead of the configured ceiling', async () => {
    // The regression this covers: Portal settled at 10ms, the Server kept going
    // for 60ms and committed, so the player saw a failure for a state change
    // that happened.
    const backend = new MemoryStorageBackend();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const harness = startServer({
      backend,
      timeoutMs: 5000,
      extensions: [
        publicMethod('slow', async (ctx) => {
          await ctx.storage.execute('INSERT 1');
          entered.resolve();
          await gate.promise;
          return 'late';
        }),
      ],
    });
    await harness.ready;

    harness.portal.send(requestMessage({ method: 'slow', timeoutMs: 10 }));
    await entered.promise;
    vi.advanceTimersByTime(10);
    await harness.received();

    const [outcome] = results(harness.messages);
    expect(outcome).toMatchObject({
      ok: false,
      error: { code: 'FRAMEWORK_TIMEOUT' },
    });
    // Let the abandoned handler settle so the rollback is observable.
    gate.resolve();
    await harness.transactionsSettled();
    const stats = backend.stats();
    expect(stats.committed).toBe(0);
    expect(stats.rolledBack).toBeGreaterThanOrEqual(1);
    await harness.stop();
  });

  test('a request timeoutMs larger than the configuration does not extend it', async () => {
    const held = heldHandler('late');
    const harness = startServer({
      timeoutMs: 10,
      extensions: [publicMethod('slow', held.handler)],
    });
    await harness.ready;

    // 5000ms on the wire, 10ms configured: the Server's own ceiling wins.
    harness.portal.send(requestMessage({ method: 'slow', timeoutMs: 5000 }));
    await held.entered;
    vi.advanceTimersByTime(10);
    await harness.received();

    const [outcome] = results(harness.messages);
    expect(outcome).toMatchObject({
      ok: false,
      error: { code: 'FRAMEWORK_TIMEOUT' },
    });
    held.release();
    await harness.transactionsSettled();
    await harness.stop();
  });
});
