import { describe, expect, test, vi } from 'bun:test';

import {
  advanceTimersByTime,
  nextTurn,
  withFakeTimers,
} from 'mud-framework-test-support';

import { createJsonLogger } from '../../src/index.ts';
import { RequestRunner } from '../../src/server/request-runner.ts';
import { ServerShutdown } from '../../src/server/server-shutdown.ts';
import { ServerStartup } from '../../src/server/server-startup.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import {
  activate,
  activationHarness,
  hello,
  types,
} from '../support/server-process.activation.ts';
import {
  parseLine,
  requestMessage,
  startRequestServer,
  startupFailure,
} from '../support/server-process.ts';

function trackedBackend(order: string[]) {
  const backend = new MemoryStorageBackend();
  const close = backend.close.bind(backend);
  backend.close = () => {
    order.push('backend');
    return close();
  };
  return backend;
}

describe('Server resource ownership', () => {
  test.each(['failure', 'interruption'] as const)(
    'registration %s cleans partial acquisitions in reverse order, including after one failure',
    async (ending) => {
      const order: string[] = [];
      const entered = Promise.withResolvers<void>();
      const h = activationHarness({
        createBackend: async ({ onDispose }) => {
          onDispose(() => {
            order.push('initialization');
          });
          return trackedBackend(order);
        },
        extensions: [
          {
            name: 'first',
            register(_, ctx) {
              ctx.stopping.addEventListener('abort', () =>
                order.push('stopping'),
              );
              ctx.onDispose(() => {
                order.push('a');
              });
            },
          },
          {
            name: 'partial',
            register(_, { onDispose }) {
              onDispose(() => {
                order.push('b');
              });
              onDispose(() => {
                order.push('c');
                throw new Error('cleanup failed');
              });
              onDispose(async () => {
                await nextTurn();
                order.push('d');
              });
              entered.resolve();
              if (ending === 'failure') throw new Error('register failed');
              return new Promise<void>(() => undefined);
            },
          },
        ],
      });
      hello(h);
      activate(h);
      await entered.promise;
      if (ending === 'failure') {
        expect((await startupFailure(h.done)).reason).toBe('register failed');
        expect(types(h)).toEqual(['prepared']);
      } else {
        h.portal.send({ type: 'shutdown', timeoutMs: 1000 });
        await h.done;
        expect(types(h)).toEqual(['prepared', 'closed']);
      }
      expect(order).toEqual([
        'stopping',
        'd',
        'c',
        'b',
        'a',
        'initialization',
        'backend',
      ]);
      expect(
        h.logs().filter((line) => line.code === 'EXTENSION_DISPOSE_FAILED'),
      ).toMatchObject([
        { level: 'error', extension: 'partial', reason: 'cleanup failed' },
      ]);
    },
  );

  test('registration failure during backend acquisition releases already acquired resources', async () => {
    const order: string[] = [];
    const h = activationHarness({
      createBackend: async ({ onDispose }) => {
        onDispose(() => {
          order.push('released');
        });
        throw new Error('failed to open');
      },
    });
    hello(h);
    activate(h);
    expect((await startupFailure(h.done)).reason).toContain('failed to open');
    expect(order).toEqual(['released']);
  });

  test('stop trigger sources before draining, then dispose and close; retained disposal registration is invalid', async () => {
    const order: string[] = [];
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const late = Promise.withResolvers<() => void>();
    const h = startRequestServer({
      backend: trackedBackend(order),
      extensions: [
        {
          name: 'clock',
          register(registrar, ctx) {
            registrar.register(
              'echo',
              async () => {
                entered.resolve();
                await release.promise;
                order.push('returned');
              },
              { access: 'public' },
            );
            ctx.stopping.addEventListener('abort', () =>
              order.push('stopping'),
            );
            ctx.onDispose(() => {
              order.push('dispose');
            });
            late.resolve(() => ctx.onDispose(() => undefined));
          },
        },
      ],
    });
    await h.ready;
    expect(await late.promise).toThrow(/closed.*clock/);
    h.portal.send(requestMessage());
    await entered.promise;
    h.portal.send({ type: 'shutdown', timeoutMs: 1000 });
    expect(order).toEqual(['stopping']);
    release.resolve();
    await h.done;
    expect(order).toEqual(['stopping', 'returned', 'dispose', 'backend']);
  });

  test('one deadline covers every extension and storage even if multiple disposers never settle', async () => {
    await withFakeTimers(async () => {
      const order: string[] = [];
      const h = startRequestServer({
        backend: trackedBackend(order),
        extensions: ['one', 'two', 'three'].map((name) => ({
          name,
          register(_, { onDispose }) {
            onDispose(() => {
              order.push(name);
              return new Promise<void>(() => undefined);
            });
          },
        })),
      });
      await h.ready;
      const start = performance.now();
      h.portal.send({ type: 'shutdown', timeoutMs: 20 });
      await advanceTimersByTime(19);
      expect(order).toEqual(['three']);
      h.portal.send({ type: 'shutdown', timeoutMs: 1000 });
      await advanceTimersByTime(1);
      await h.done;
      expect(performance.now() - start).toBe(20);
      expect(order).toEqual(['three', 'two', 'one', 'backend']);
      expect(
        h.logs().filter((line) => line.code === 'EXTENSION_DISPOSE_TIMEOUT'),
      ).toMatchObject([
        { extension: 'three', timeoutMs: 20 },
        { extension: 'two', timeoutMs: 0 },
        { extension: 'one', timeoutMs: 0 },
      ]);
      expect(
        h.logs().filter((line) => line.code === 'STORAGE_CLOSE_TIMEOUT'),
      ).toMatchObject([{ timeoutMs: 0 }]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  test('shutdown snapshots count all unfinished attempts and work separately, even after terminal cancellation', async () => {
    await withFakeTimers(async () => {
      const logs: Record<string, unknown>[] = [];
      let acceptingAtStop: boolean | undefined;
      const logger = createJsonLogger({
        sink: (line) => {
          const record = parseLine(line);
          logs.push(record);
          if (record.msg === 'server shutting down') {
            acceptingAtStop = execution.accepting;
          }
        },
      });
      const release = Promise.withResolvers<void>();
      const order: string[] = [];
      const { runtime } = await new ServerStartup({
        options: {
          createBackend: () => trackedBackend(order),
          timeoutMs: 1000,
          extensions: [
            {
              name: 'clock',
              register(registrar, { onDispose }) {
                registrar.register('echo', () => release.promise, {
                  access: 'public',
                });
                onDispose(() => {
                  order.push('dispose');
                });
              },
            },
          ],
        },
        logger,
        onFailure: () => undefined,
      }).run();
      const { execution, dispatcher } = runtime;
      const runner = new RequestRunner({
        dispatcher,
        logger,
        accepting: () => true,
        send: () => true,
      });
      const done = Promise.withResolvers<void>();
      const shutdown = new ServerShutdown({
        logger,
        readAbortBudgetMs: () => 20,
        sendQuietly: () => true,
        closeChannel: () => undefined,
        markShuttingDown: () => undefined,
        complete: done.resolve,
        rejectCompletion: done.reject,
      });
      const cancel = new AbortController();
      const work = execution.runWork('clock', () => release.promise, {
        signal: cancel.signal,
      });
      for (const attemptId of [1, 2]) {
        runner.accept(requestMessage({ attemptId }));
        await nextTurn();
        runner.cancel({
          type: 'cancel',
          requestId: 'req-1',
          attemptId,
          code: 'TRANSPORT_CLOSED',
        });
      }
      cancel.abort();
      const outcome = await work;
      expect(outcome).toMatchObject({ code: 'WORK_CANCELLED' });
      await nextTurn();
      expect(runner.pending).toBe(0);
      shutdown.begin({ runtime, runner }, { type: 'shutdown', timeoutMs: 20 });
      expect(acceptingAtStop).toBe(false);
      expect(await execution.runWork('clock', () => undefined)).toMatchObject({
        ok: false,
        code: 'WORK_STOPPED',
      });
      await advanceTimersByTime(20);
      await done.promise;
      const pending = {
        pendingRequests: 2,
        requestIds: ['req-1', 'req-1'],
        pendingWork: 1,
        workIds: [outcome.workId],
      };
      expect(
        logs.find((line) => line.msg === 'server shutting down'),
      ).toMatchObject({ ...pending, budgetMs: 20 });
      expect(
        logs.find((line) => line.code === 'SHUTDOWN_DRAIN_TIMEOUT'),
      ).toMatchObject({ ...pending, timeoutMs: 20 });
      expect(
        logs.find((line) => line.code === 'STORAGE_CLOSE_TIMEOUT'),
      ).toMatchObject({ ...pending, timeoutMs: 0 });
      expect(order).toEqual(['dispose', 'backend']);
      release.resolve();
      await execution.drain();
      expect(execution.pending).toEqual({
        pendingRequests: 0,
        requestIds: [],
        pendingWork: 0,
        workIds: [],
      });
      await runtime.resources.close(2000);
      expect(order).toEqual(['dispose', 'backend']);
    });
  });
});
