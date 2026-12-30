import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';

import { isRecord, nextTurn } from 'mud-framework-test-support';

import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import {
  publicMethod,
  requestMessage,
  results,
  startRequestServer,
} from '../support/server-process.ts';

describe('runServerProcess shutdown tracks actual resource use', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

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
