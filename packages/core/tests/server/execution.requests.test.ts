import { describe, expect, test } from 'bun:test';

import {
  advanceTimersByTime,
  rejectionOf,
  withFakeTimers,
} from 'mud-framework-test-support';

import { requestOutcome } from '../../src/server/request-runner.ts';
import type { StorageBackend } from '../../src/storage/types.ts';
import {
  CountingBackend,
  parseLines,
  quietDispatcher,
} from '../support/dispatcher.ts';
import { requestMessage } from '../support/server-process.ts';

describe('Server request admission', () => {
  test('the default counts 256 attempts per Server, not distinct request IDs', async () => {
    const { dispatcher } = quietDispatcher({
      backend: new CountingBackend(),
      timeoutMs: 1000,
    });
    const other = quietDispatcher({
      backend: new CountingBackend(),
      timeoutMs: 1000,
    });
    const release = Promise.withResolvers<void>();
    dispatcher.register('echo', () => release.promise, { access: 'public' });
    other.dispatcher.register('echo', async () => 'ok', { access: 'public' });
    const batch = Array.from({ length: 256 }, (_, index) =>
      requestOutcome(dispatcher, requestMessage({ attemptId: index + 1 })),
    );
    const next = requestMessage({ attemptId: 257 });
    try {
      expect(await requestOutcome(dispatcher, next)).toMatchObject({
        ok: false,
        error: { code: 'FRAMEWORK_SERVER_BUSY' },
      });
      expect(await requestOutcome(other.dispatcher, next)).toEqual({
        ok: true,
        result: 'ok',
      });
    } finally {
      release.resolve();
    }
    expect((await Promise.all(batch)).every((outcome) => outcome.ok)).toBe(
      true,
    );
  });

  test('direct dispatch releases its slot when the attemptId getter throws', async () => {
    const { dispatcher } = quietDispatcher({
      backend: new CountingBackend(),
      timeoutMs: 1000,
      maxPendingRequests: 1,
    });
    dispatcher.register('echo', async () => 'ok', { access: 'public' });
    const failure = new Error('attempt unavailable');
    const error = await rejectionOf(
      dispatcher.dispatch('echo', null, {
        get attemptId(): number {
          throw failure;
        },
      }),
    );
    expect(error).toBe(failure);
    expect(await dispatcher.dispatch('echo', null, { attemptId: 1 })).toEqual({
      result: 'ok',
    });
  });

  test('a driver rejection does not release a still-running callback', async () => {
    const db = new CountingBackend();
    const release = Promise.withResolvers<void>();
    const backend: StorageBackend = {
      capabilities: () => db.capabilities(),
      transaction(run) {
        const callback = db.transaction(run);
        if (db.transactions > 1) return callback;
        void callback.catch(() => undefined);
        return Promise.reject(new Error('connection lost'));
      },
      close: () => db.close(),
    };
    const { dispatcher } = quietDispatcher({
      backend,
      timeoutMs: 1000,
      maxPendingRequests: 1,
    });
    dispatcher.register('echo', () => release.promise, { access: 'public' });
    expect(await requestOutcome(dispatcher, requestMessage())).toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    });
    const fresh = requestMessage({ attemptId: 2 });
    expect(await requestOutcome(dispatcher, fresh)).toMatchObject({
      ok: false,
      error: { code: 'FRAMEWORK_SERVER_BUSY' },
    });
    expect(db.transactions).toBe(1);
    release.resolve();
    await dispatcher.execution.drain();
    expect((await requestOutcome(dispatcher, fresh)).ok).toBe(true);
  });

  test('full request and internal work budgets never borrow each other’s slots', async () => {
    const { dispatcher } = quietDispatcher({
      backend: new CountingBackend(),
      timeoutMs: 1000,
      maxPendingRequests: 1,
      maxPendingWork: 1,
    });
    const { execution } = dispatcher;
    const requestGate = Promise.withResolvers<void>();
    const workGate = Promise.withResolvers<void>();
    dispatcher.register('echo', () => requestGate.promise, {
      access: 'public',
    });
    const first = requestOutcome(dispatcher, requestMessage());
    const work = execution.runWork('clock', () => workGate.promise);
    const next = requestMessage({ attemptId: 2 });
    expect(await requestOutcome(dispatcher, next)).toMatchObject({
      error: { code: 'FRAMEWORK_SERVER_BUSY' },
    });
    expect(await execution.runWork('clock', () => undefined)).toMatchObject({
      code: 'WORK_CAPACITY',
    });
    requestGate.resolve();
    expect((await first).ok).toBe(true);
    expect((await requestOutcome(dispatcher, next)).ok).toBe(true);
    workGate.resolve();
    expect((await work).ok).toBe(true);
  });

  test.each(['timed-out', 'cancelled'] as const)(
    'a %s policy retains capacity ahead of method, Session and authorization checks',
    async (ending) => {
      await withFakeTimers(async () => {
        const decision = Promise.withResolvers<boolean>();
        const backend = new CountingBackend();
        let policies = 0;
        const { dispatcher, lines } = quietDispatcher({
          backend,
          timeoutMs: 1000,
          maxPendingRequests: 1,
          authorize: () => (++policies === 1 ? decision.promise : true),
        });
        dispatcher.register('echo', async () => 'ok', { extension: 'reader' });
        const request = requestMessage({ sessionId: 's' });
        const first = requestOutcome(dispatcher, { ...request, timeoutMs: 10 });
        if (ending === 'timed-out') await advanceTimersByTime(10);
        else
          expect(
            dispatcher.cancel(
              request.requestId,
              'TRANSPORT_CLOSED',
              request.attemptId,
            ),
          ).toBe(true);
        expect(await first).toMatchObject({
          error: {
            code:
              ending === 'timed-out' ? 'FRAMEWORK_TIMEOUT' : 'TRANSPORT_CLOSED',
          },
        });

        const attempts = [
          { ...request, attemptId: 2, method: 'missing' },
          { ...request, attemptId: 3, sessionId: undefined },
          { ...request, attemptId: 4 },
        ];
        const refused = await Promise.all(
          attempts.map((attempt) => requestOutcome(dispatcher, attempt)),
        );
        for (const outcome of refused) {
          expect(outcome).toMatchObject({
            ok: false,
            error: { code: 'FRAMEWORK_SERVER_BUSY' },
          });
        }
        expect(policies).toBe(1);
        expect(backend.transactions).toBe(0);
        expect(parseLines(lines).at(-1)).toMatchObject({
          level: 'warn',
          code: 'FRAMEWORK_SERVER_BUSY',
          requestId: request.requestId,
          connectionId: request.connectionId,
          clientRequestId: request.clientRequestId,
          sessionId: 's',
          extension: 'reader',
          reason: expect.any(String),
          pendingRequests: 1,
          limit: 1,
        });

        decision.resolve(true);
        await dispatcher.execution.drain();
        expect(backend.transactions).toBe(0);
        expect(await requestOutcome(dispatcher, attempts[2])).toEqual({
          ok: true,
          result: 'ok',
        });
        expect(backend.transactions).toBe(1);
      });
    },
  );
});
