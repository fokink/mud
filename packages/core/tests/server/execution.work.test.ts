import { describe, expect, test, vi } from 'bun:test';

import {
  advanceTimersByTime,
  nextTurn,
  rejectionOf,
  withFakeTimers,
} from 'mud-framework-test-support';

import {
  read,
  type RequestContext,
  type WorkContext,
  type WorkHandler,
  type WorkOptions,
  type WorkOutcome,
} from '../../src/index.ts';
import type { StorageBackend } from '../../src/storage/types.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { quietDispatcher, parseLines } from '../support/dispatcher.ts';

function harness(options: Partial<Parameters<typeof quietDispatcher>[0]> = {}) {
  const backend = options.backend ?? new MemoryStorageBackend();
  const { dispatcher, lines } = quietDispatcher({
    timeoutMs: 1000,
    ...options,
    backend,
  });
  return {
    dispatcher,
    execution: dispatcher.execution,
    logs: () => parseLines(lines),
  };
}

function expectExpired(ctx: WorkContext): Promise<void> {
  expect(() => ctx.emitToSession('s', 'late', null)).toThrow(/expired/);
  expect(() => ctx.emitToSessions([], 'late', null)).toThrow(/expired/);
  return Promise.all(
    [
      ctx.storage.read(read('read')),
      ctx.storage.query(read('query')),
      ctx.storage.execute('execute'),
      ctx.storage.write('write'),
    ].map(async (pending) => {
      expect((await rejectionOf(pending)).message).toContain('expired');
    }),
  ).then(() => undefined);
}

describe('Server internal work', () => {
  test('has no request authority, shares a transaction, and exposes only a committed Session batch', async () => {
    const backend = new MemoryStorageBackend();
    const commit = Promise.withResolvers<void>();
    const returned = Promise.withResolvers<void>();
    const gated: StorageBackend = {
      capabilities: () => backend.capabilities(),
      transaction: (run) =>
        backend.transaction(async (tx) => {
          const value = await run(tx);
          returned.resolve();
          await commit.promise;
          return value;
        }),
      close: () => backend.close(),
    };
    const { execution, logs } = harness({
      backend: gated,
      authorize: () => false,
    });
    const captured = Promise.withResolvers<WorkContext>();
    let settled = false;
    const handler: WorkHandler = async (context) => {
      captured.resolve(context);
      context.logger.info({}, 'work entered');
      await context.storage.read(read('read'));
      await context.storage.execute('write');
      context.emitToSession('one', 'changed', { id: 1 });
      context.emitToSessions(['two', 'two'], 'broadcast', null);
    };
    const options: WorkOptions = { timeoutMs: 500 };
    const pending = execution
      .runWork('clock', handler, options)
      .then((result) => {
        settled = true;
        return result;
      });
    const context = await captured.promise;
    expect(Object.keys(context).toSorted()).toEqual([
      'emitToSession',
      'emitToSessions',
      'extension',
      'logger',
      'signal',
      'storage',
      'workId',
    ]);
    expect(context.extension).toBe('clock');
    expect(logs()).toMatchObject([
      { msg: 'work entered', extension: 'clock', workId: context.workId },
    ]);
    expect(logs()[0]).not.toHaveProperty('requestId');
    await returned.promise;
    await expectExpired(context);
    expect(settled).toBe(false);
    expect(backend.stats().committed).toBe(0);
    commit.resolve();
    const result: WorkOutcome = await pending;
    expect(result).toEqual({
      workId: context.workId,
      ok: true,
      events: [
        {
          event: 'changed',
          payload: { id: 1 },
          targets: [{ kind: 'session', sessionId: 'one' }],
        },
        {
          event: 'broadcast',
          payload: null,
          targets: [
            { kind: 'session', sessionId: 'two' },
            { kind: 'session', sessionId: 'two' },
          ],
        },
      ],
    });
    expect(backend.stats()).toEqual({ committed: 1, rolledBack: 0 });
    const empty = await execution.runWork('clock', (ctx) =>
      ctx.emitToSessions([], 'none', null),
    );
    expect(empty).toEqual({ ok: true, workId: expect.any(String) });
    expect(empty.workId).not.toBe(result.workId);
    await expectExpired(context);
  });

  test('an earlier promise reaction cannot reuse a settled handler before the backend commits', async () => {
    const { dispatcher, execution } = harness();
    const errors: unknown[] = [];
    const handler = (ctx: WorkContext | RequestContext) => {
      const returned = Promise.withResolvers<void>();
      void returned.promise.then(() => {
        try {
          ctx.emitToSession('s', 'late', null);
        } catch (error) {
          errors.push(error);
        }
        if ('bindSession' in ctx) {
          try {
            ctx.bindSession('late');
          } catch (error) {
            errors.push(error);
          }
        }
        return undefined;
      });
      returned.resolve();
      return returned.promise;
    };
    dispatcher.register('echo', handler, {
      access: 'public',
      mayChangeSession: true,
    });
    expect(await dispatcher.dispatch('echo', null, { attemptId: 1 })).toEqual({
      result: undefined,
    });
    expect(await execution.runWork('clock', handler)).toEqual({
      ok: true,
      workId: expect.any(String),
    });
    expect(errors).toHaveLength(3);
  });

  test('a driver failure before the callback exits still holds work capacity and drain', async () => {
    const db = new MemoryStorageBackend();
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<WorkContext>();
    const backend: StorageBackend = {
      capabilities: () => db.capabilities(),
      transaction(run) {
        void db.transaction(run).catch(() => undefined);
        return Promise.reject(new Error('connection lost'));
      },
      close: () => db.close(),
    };
    const { execution } = harness({ backend, maxPendingWork: 1 });
    const outcome = await execution.runWork('clock', (ctx) => {
      started.resolve(ctx);
      return release.promise;
    });
    expect(outcome).toMatchObject({
      ok: false,
      code: 'WORK_FAILED',
      reason: 'connection lost',
    });
    await expectExpired(await started.promise);
    expect(await execution.runWork('clock', () => undefined)).toMatchObject({
      code: 'WORK_CAPACITY',
    });
    const drained = execution.drain();
    await nextTurn();
    expect(Bun.peek.status(drained)).toBe('pending');
    release.resolve();
    await drained;
    expect(execution.pending.pendingWork).toBe(0);
  });

  test('a failure rolls back, suppresses events and expires the old work context', async () => {
    const backend = new MemoryStorageBackend();
    const { execution } = harness({ backend });
    const saved = Promise.withResolvers<WorkContext>();
    const failed = await execution.runWork('clock', (ctx) => {
      saved.resolve(ctx);
      ctx.emitToSession('s', 'changed', 1);
      throw new Error('not committed');
    });
    expect(failed).toMatchObject({
      ok: false,
      code: 'WORK_FAILED',
      reason: 'not committed',
    });
    expect(failed).not.toHaveProperty('events');
    expect(backend.stats()).toEqual({ committed: 0, rolledBack: 1 });
    await expectExpired(await saved.promise);
  });

  test.each([
    ['server ceiling', 5, 30, 20],
    ['backend ceiling', 20, 5, 30],
    ['work deadline', 30, 20, 5],
  ] as const)(
    'enforces the %s and retains capacity until rollback',
    async (_label, timeoutMs, maxTransactionDurationMs, override) => {
      await withFakeTimers(async () => {
        const backend = new MemoryStorageBackend({
          capabilities: { maxTransactionDurationMs },
        });
        const { execution, logs } = harness({
          backend,
          timeoutMs,
          maxPendingWork: 1,
        });
        const release = Promise.withResolvers<void>();
        const saved = Promise.withResolvers<WorkContext>();
        const pending = execution.runWork(
          'clock',
          (ctx) => {
            ctx.emitToSession('s', 'late', null);
            saved.resolve(ctx);
            return release.promise;
          },
          { timeoutMs: override },
        );
        const ctx = await saved.promise;
        vi.advanceTimersByTime(4);
        expect(ctx.signal.aborted).toBe(false);
        vi.advanceTimersByTime(1);
        expect(await pending).toMatchObject({
          workId: ctx.workId,
          ok: false,
          code: 'WORK_TIMEOUT',
        });
        expect(await pending).not.toHaveProperty('events');
        expect(ctx.signal.reason).toBe('timeout');
        await expectExpired(ctx);
        expect(execution.pending).toEqual({
          pendingRequests: 0,
          requestIds: [],
          pendingWork: 1,
          workIds: [ctx.workId],
        });
        expect(await execution.runWork('clock', () => undefined)).toMatchObject(
          { ok: false, code: 'WORK_CAPACITY' },
        );
        expect(
          logs().find((line) => line.code === 'WORK_CAPACITY'),
        ).toMatchObject({ level: 'warn', limit: 1, pendingWork: 1 });
        release.resolve();
        await execution.drain();
        expect(backend.stats().rolledBack).toBe(1);
        expect((await execution.runWork('clock', () => undefined)).ok).toBe(
          true,
        );
      });
    },
  );

  test('a queued cancellation behind a request retains capacity and never enters the work handler', async () => {
    const backend = new MemoryStorageBackend({
      capabilities: { concurrency: 'single' },
    });
    const { execution, dispatcher } = harness({ backend, maxPendingWork: 1 });
    const held = Promise.withResolvers<void>();
    dispatcher.register('slow', () => held.promise, { access: 'public' });
    const request = dispatcher.dispatch('slow', null, {
      attemptId: 1,
      requestId: 'req',
    });
    const cancel = new AbortController();
    let ran = false;
    const work = execution.runWork(
      'clock',
      () => {
        ran = true;
      },
      { signal: cancel.signal },
    );
    await nextTurn();
    cancel.abort('revoked');
    const outcome = await work;
    expect(outcome).toMatchObject({
      ok: false,
      code: 'WORK_CANCELLED',
      reason: 'revoked',
    });
    expect(execution.pending).toEqual({
      pendingRequests: 1,
      requestIds: ['req'],
      pendingWork: 1,
      workIds: [outcome.workId],
    });
    expect(await execution.runWork('clock', () => undefined)).toMatchObject({
      code: 'WORK_CAPACITY',
    });
    held.resolve();
    await request;
    await execution.drain();
    expect(backend.stats()).toEqual({ committed: 1, rolledBack: 1 });
    expect(ran).toBe(false);
    expect(
      await execution.runWork(
        'clock',
        () => {
          ran = true;
        },
        { signal: cancel.signal },
      ),
    ).toMatchObject({ code: 'WORK_CANCELLED' });
    expect(ran).toBe(false);
    expect(backend.stats().rolledBack).toBe(1);
  });

  test('a request deadline aborts a policy immediately but drain waits for it to exit without opening storage', async () => {
    await withFakeTimers(async () => {
      const decision = Promise.withResolvers<boolean>();
      const backend = new MemoryStorageBackend();
      const { execution, dispatcher } = harness({
        backend,
        timeoutMs: 5,
        authorize: () => decision.promise,
      });
      dispatcher.register('slow', async () => null, { access: 'public' });
      const request = rejectionOf(
        dispatcher.dispatch('slow', null, { attemptId: 1, requestId: 'req' }),
      );
      await advanceTimersByTime(5);
      expect(await request).toMatchObject({ code: 'FRAMEWORK_TIMEOUT' });
      expect(execution.pending.requestIds).toEqual(['req']);
      decision.resolve(true);
      await execution.drain();
      expect(backend.stats()).toEqual({ committed: 0, rolledBack: 0 });
    });
  });

  test('work event budgets charge exact UTF-8 bytes, isolate payload mutation and count duplicate targets', async () => {
    const targets = [{ kind: 'session', sessionId: 's' }];
    const expected = [
      { targets, event: 'e', payload: { text: '甲' } },
      { targets: [...targets, ...targets], event: 'e', payload: '乙' },
    ];
    const maxEventBytesPerWork = Buffer.byteLength(JSON.stringify(expected));
    const { execution, logs } = harness({
      maxEventBytesPerWork,
      maxEventTargetsPerWork: 3,
      maxEventsPerWork: 2,
    });
    const result = await execution.runWork('clock', (ctx) => {
      const payload = { text: '甲' };
      ctx.emitToSession('s', 'e', payload);
      payload.text = 'far larger';
      expect(() => ctx.emitToSessions(['s', 's', 's'], 'e', null)).toThrow(
        /maxEventTargetsPerWork/,
      );
      expect(() => ctx.emitToSessions(['s', 's'], 'e', '乙!')).toThrow(
        /maxEventBytesPerWork/,
      );
      ctx.emitToSessions(['s', 's'], 'e', '乙');
      expect(() => ctx.emitToSession('s', 'e', null)).toThrow(
        /maxEventsPerWork/,
      );
    });
    expect(result).toMatchObject({ ok: true, events: expected });
    expect(
      logs().filter((line) => line.code === 'WORK_EVENT_LIMIT'),
    ).toMatchObject([
      { dimension: 'maxEventTargetsPerWork', limit: 3, workId: result.workId },
      {
        dimension: 'maxEventBytesPerWork',
        limit: maxEventBytesPerWork,
        workId: result.workId,
      },
      { dimension: 'maxEventsPerWork', limit: 2, workId: result.workId },
    ]);
  });
});
