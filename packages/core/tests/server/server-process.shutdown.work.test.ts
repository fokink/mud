import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';

import {
  advanceTimersByTime,
  isRecord,
  nextTurn,
  sleep,
} from '@fokink/mud-test-support';

import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import {
  activate,
  activationHarness,
  grant,
  hello,
} from '../support/server-process.activation.ts';
import {
  publicMethod,
  requestMessage,
  results,
  startRequestServer,
} from '../support/server-process.ts';

describe('runServerProcess shutdown tracks actual resource use', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('shutdown keeps its budget and outcome if stopping work disconnects IPC', async () => {
    const events: string[] = [];
    const backend = new MemoryStorageBackend();
    const h = activationHarness({
      abortTimeoutMs: 5,
      createBackend: async () => ({
        capabilities: () => backend.capabilities(),
        transaction: (run) => backend.transaction(run),
        async close() {
          events.push('close');
          await backend.close();
        },
      }),
      allowWork: () => true,
      extensions: [
        {
          name: 'clock',
          register(_, context) {
            context.onDispose(async () => {
              await sleep(30);
              events.push('disposed');
            });
          },
          startWork({ stopping }) {
            stopping.addEventListener('abort', () => {
              events.push('stop');
              h.portal.close('disconnected while stopping');
            });
          },
        },
      ],
    });
    hello(h);
    activate(h);
    await nextTurn();
    grant(h);
    const outcome = h.done.then(
      () => 'resolved',
      (error: unknown) => error,
    );
    h.portal.send({ type: 'shutdown', timeoutMs: 200 });
    await advanceTimersByTime(10);
    expect(Bun.peek.status(h.done)).toBe('pending');
    expect(events).toEqual(['stop']);
    await advanceTimersByTime(20);
    expect(await outcome).toBe('resolved');
    expect(events).toEqual(['stop', 'disposed', 'close']);
    expect(
      h
        .logs()
        .filter(
          ({ code }) =>
            code === 'EXTENSION_DISPOSE_TIMEOUT' ||
            code === 'STORAGE_CLOSE_TIMEOUT',
        ),
    ).toEqual([]);
  });

  test.each(['timeout', 'cancel'] as const)(
    'after %s, shutdown counts the pending request until the handler and transaction finish',
    async (ending) => {
      const entered = Promise.withResolvers<AbortSignal>();
      const release = Promise.withResolvers<void>();
      const events: string[] = [];
      const inner = new MemoryStorageBackend({
        capabilities: { concurrency: 'single' },
      });
      const harness = startRequestServer({
        backend: {
          capabilities: () => inner.capabilities(),
          transaction: (run) => inner.transaction(run),
          async close(): Promise<void> {
            events.push('close started');
            // Like SQLite, wait for queued transactions, including rollback.
            await harness.transactionsSettled();
            await inner.close();
            events.push('close finished');
          },
        },
        extensions: [
          publicMethod('slow', async ({ signal }) => {
            entered.resolve(signal);
            await release.promise;
            events.push('handler returned');
            return 'late';
          }),
        ],
        onPortalMessage(raw) {
          if (isRecord(raw) && raw.type === 'closed') events.push('closed');
        },
      });

      try {
        await harness.ready;
        const request = requestMessage({
          method: 'slow',
          attemptId: 42,
          timeoutMs: 10,
        });
        harness.portal.send(request);
        const signal = await entered.promise;
        if (ending === 'timeout') {
          vi.advanceTimersByTime(request.timeoutMs);
        } else {
          harness.portal.send({
            type: 'cancel',
            requestId: request.requestId,
            attemptId: request.attemptId,
            code: 'TRANSPORT_CLOSED',
          });
        }
        // Deliver shutdown in a separate turn, after the terminal outcome.
        await nextTurn();
        expect(signal.aborted).toBe(true);
        const replies = results(harness.messages);
        if (ending === 'timeout') {
          expect(replies).toMatchObject([
            {
              requestId: request.requestId,
              attemptId: request.attemptId,
              ok: false,
              error: { code: 'FRAMEWORK_TIMEOUT' },
            },
          ]);
        } else {
          expect(replies).toEqual([]);
        }

        harness.portal.send({ type: 'shutdown', timeoutMs: 1000 });
        await nextTurn();
        expect(
          harness.logs().find((line) => line.msg === 'server shutting down'),
        ).toMatchObject({
          pendingRequests: 1,
          requestIds: ['req-1'],
          pendingWork: 0,
          workIds: [],
        });
        expect(events).toEqual([]);

        release.resolve();
        await harness.done;
        expect(events).toEqual([
          'handler returned',
          'close started',
          'close finished',
          'closed',
        ]);
        expect(results(harness.messages)).toEqual(replies);
      } finally {
        release.resolve();
        await harness.stop();
      }
    },
  );
});
