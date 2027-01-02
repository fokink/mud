import { describe, expect, test, vi } from 'bun:test';

import { createJsonLogger, IpcExecutor, read } from '@fokink/mud-core';
import type {
  RequestContext,
  StorageBackend,
  WorkContext,
} from '@fokink/mud-core';
import { SqliteBackend } from '@fokink/mud-storage-sqlite';
import {
  nextTurn,
  parseJsonLine,
  rejectionOf,
  silentLogger,
} from '@fokink/mud-test-support';

import { requestOutcome } from '../../packages/core/src/server/request-runner.ts';
import { ServerStartup } from '../../packages/core/src/server/server-startup.ts';
import {
  activationHarness,
  linkedServer,
} from '../../packages/core/tests/support/server-process.activation.ts';
import { PostgresBackend } from '../../packages/storage-postgres/src/index.ts';

const url = process.env.MUD_TEST_POSTGRES_URL?.trim();
if ((process.env.CI === 'true' || process.env.CI === '1') && !url) {
  throw new Error('MUD_TEST_POSTGRES_URL is required in CI');
}

test('SQLite releases the only Server slot before the next serial await resumes', async () => {
  const h = activationHarness({
    maxPendingRequests: 1,
    createBackend: async () => SqliteBackend.open(),
    extensions: [
      {
        name: 'reader',
        register(registrar) {
          registrar.register('echo', async (_ctx, payload) => payload);
        },
      },
    ],
  });
  const executor = new IpcExecutor({
    spawn: () => linkedServer(h.portal),
    logger: silentLogger(),
    maxPending: 1,
    timeoutMs: 1000,
  });
  try {
    await executor.start(() => {});
    const ids = ['first', 'second', 'third', 'fourth'];
    const outcomes = [];
    for (const requestId of ids) {
      outcomes.push(
        await executor.execute({
          requestId,
          connectionId: 'c',
          sessionId: 's',
          method: 'echo',
          payload: requestId,
        }),
      );
    }
    expect(outcomes).toEqual(ids.map((result) => ({ ok: true, result })));
  } finally {
    await executor.close();
    await h.done;
  }
});

const transactionPhases = [
  [
    'handler',
    'drains a live handler and real rollback before disposal and close',
  ],
  ['commit', 'during commit suppresses events but diagnoses a durable write'],
] as const;

// The same connection sees the temporary table during setup, the transaction
// under test and the final read. Neither database needs persistent test schema.
for (const database of ['SQLite', 'PostgreSQL'] as const) {
  describe.skipIf(database === 'PostgreSQL' && !url)(
    `${database} Server execution`,
    () => {
      for (const held of ['queue', 'handler', 'commit'] as const) {
        test.each(['cancel', 'timeout'] as const)(
          `request %s in ${held} keeps the Server full until transaction settlement`,
          (ending) => exerciseAdmission(database, ending, held),
        );
      }
      for (const source of ['request', 'work'] as const) {
        for (const [held, expectation] of transactionPhases) {
          test.each(['cancel', 'timeout'] as const)(
            `${source} %s ${expectation}`,
            (ending) => exercise(database, source, ending, held),
          );
        }
      }
    },
  );
}

async function exerciseAdmission(
  database: 'SQLite' | 'PostgreSQL',
  ending: 'cancel' | 'timeout',
  held: 'queue' | 'handler' | 'commit',
): Promise<void> {
  const db: StorageBackend =
    database === 'SQLite'
      ? SqliteBackend.open()
      : PostgresBackend.open({ url, max: 1 });
  const blocked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  let transactions = 0;
  let authorized = 0;
  let handled = 0;
  const backend: StorageBackend = {
    capabilities: () => db.capabilities(),
    async transaction(run) {
      transactions += 1;
      try {
        const result = db.transaction(async (tx) => {
          const value = await run(tx);
          if (held === 'commit') {
            blocked.resolve();
            await release.promise;
          }
          return value;
        });
        if (held === 'queue') blocked.resolve();
        return await result;
      } finally {
        settled.resolve();
      }
    },
    close: () => db.close(),
  };
  const h = activationHarness({
    maxPendingRequests: 1,
    createBackend: async () => backend,
    authorize: () => {
      authorized += 1;
      return true;
    },
    extensions: [
      {
        name: 'reader',
        register(registrar) {
          registrar.register('read', async () => {
            handled += 1;
            if (held === 'handler') {
              blocked.resolve();
              await release.promise;
            }
            return 'ok';
          });
        },
      },
    ],
  });
  const executor = new IpcExecutor({
    spawn: () => linkedServer(h.portal),
    logger: silentLogger(),
    maxPending: 1,
    timeoutMs: 1000,
  });
  const request = {
    requestId: 'first',
    connectionId: 'c',
    sessionId: 's',
    method: 'read',
    payload: null,
  };
  try {
    await executor.start(() => {});
    // Occupy the only connection outside the Server to distinguish calls to
    // transaction() from callbacks the database actually starts.
    let blocker: Promise<void> | undefined;
    if (held === 'queue') {
      const occupied = Promise.withResolvers<void>();
      blocker = db.transaction(() => {
        occupied.resolve();
        return release.promise;
      });
      await Promise.race([occupied.promise, blocker]);
    }
    vi.useFakeTimers();
    const first = executor.execute({ ...request, timeoutMs: 10 });
    await blocked.promise;
    if (ending === 'timeout') vi.advanceTimersByTime(10);
    else await executor.cancel(request.requestId, 'TRANSPORT_CLOSED');
    expect(await first).toMatchObject({
      ok: false,
      error: {
        code: ending === 'timeout' ? 'FRAMEWORK_TIMEOUT' : 'TRANSPORT_CLOSED',
      },
    });
    await nextTurn();
    for (const requestId of ['first', 'second', 'third']) {
      // The in-memory link is synchronous; a refusal must not need a timer.
      const refused = executor.execute({ ...request, requestId });
      expect(Bun.peek(refused)).toEqual({
        ok: false,
        error: { code: 'FRAMEWORK_SERVER_BUSY', message: expect.any(String) },
      });
    }
    expect({ transactions, authorized }).toEqual({
      transactions: 1,
      authorized: 1,
    });
    expect(
      h.logs().filter((line) => line.code === 'FRAMEWORK_SERVER_BUSY'),
    ).toHaveLength(3);
    expect(executor.health().ready).toBe(true);
    release.resolve();
    await Promise.all([blocker, settled.promise]);
    await nextTurn();
    expect(handled).toBe(held === 'queue' ? 0 : 1);
    expect(await executor.execute(request)).toEqual({ ok: true, result: 'ok' });
    expect({ transactions, authorized }).toEqual({
      transactions: 2,
      authorized: 2,
    });
  } finally {
    vi.useRealTimers();
    release.resolve();
    await executor.close();
    await h.done;
  }
}

async function exercise(
  database: 'SQLite' | 'PostgreSQL',
  source: 'request' | 'work',
  ending: 'cancel' | 'timeout',
  held: 'handler' | 'commit',
): Promise<void> {
  const db: StorageBackend =
    database === 'SQLite'
      ? SqliteBackend.open()
      : PostgresBackend.open({ url, max: 1 });
  const entered = Promise.withResolvers<RequestContext | WorkContext>();
  const commit = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const cancel = new AbortController();
  const order: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const logger = createJsonLogger({
    sink: (line) => logs.push(parseJsonLine(line, 'server log')),
  });
  let rows: { id: number }[] | undefined;
  const backend: StorageBackend = {
    capabilities: () => db.capabilities(),
    async transaction(run) {
      try {
        return await db.transaction(async (tx) => {
          const result = await run(tx);
          // Hold the point of no return at the StorageBackend boundary. SQLite
          // COMMIT itself is synchronous. Do not replace either driver's SQL,
          // commit, rollback or transaction settlement with a simulated one.
          commit.resolve();
          if (held === 'commit') await release.promise;
          return result;
        });
      } finally {
        order.push('settled');
      }
    },
    async close() {
      order.push('closing');
      rows = await db.transaction((tx) =>
        tx.read<{ id: number }>(read('SELECT id FROM entries')),
      );
      await db.close();
      order.push('closed');
    },
  };
  const handler = async (ctx: RequestContext | WorkContext) => {
    await ctx.storage.execute('INSERT INTO entries VALUES (1)');
    ctx.emitToSession('s', 'written', 1);
    if ('bindSession' in ctx) ctx.bindSession('s');
    entered.resolve(ctx);
    if (held === 'handler') await release.promise;
    order.push('returned');
  };
  try {
    await db.transaction((tx) =>
      tx.execute('CREATE TEMP TABLE entries (id INTEGER PRIMARY KEY)'),
    );
    const { runtime } = await new ServerStartup({
      logger,
      onFailure: () => undefined,
      options: {
        createBackend: () => backend,
        timeoutMs: 1000,
        logger,
        extensions: [
          {
            name: 'writer',
            register(registrar, context) {
              registrar.register('write', handler, {
                access: 'public',
                mayChangeSession: true,
              });
              context.stopping.addEventListener('abort', () =>
                order.push('stopped'),
              );
              context.onDispose(() => {
                order.push('disposed');
              });
            },
          },
        ],
      },
    }).run();
    const { execution, dispatcher, resources } = runtime;
    vi.useFakeTimers();
    const outcome =
      source === 'request'
        ? requestOutcome(dispatcher, {
            method: 'write',
            payload: null,
            connectionId: 'c',
            requestId: 'r',
            attemptId: 1,
            timeoutMs: 10,
          })
        : execution.runWork('writer', handler, {
            signal: cancel.signal,
            timeoutMs: 10,
          });
    const context = await entered.promise;
    if (held === 'commit') await commit.promise;
    if (ending === 'timeout') vi.advanceTimersByTime(10);
    else if (source === 'request')
      expect(dispatcher.cancel('r', 'TRANSPORT_CLOSED', 1)).toBe(true);
    else cancel.abort('stop');

    const result = await outcome;
    expect(result).toMatchObject(
      source === 'request'
        ? {
            ok: false,
            error: {
              code:
                ending === 'timeout' ? 'FRAMEWORK_TIMEOUT' : 'TRANSPORT_CLOSED',
            },
          }
        : {
            ok: false,
            code: ending === 'timeout' ? 'WORK_TIMEOUT' : 'WORK_CANCELLED',
          },
    );
    expect(result).not.toHaveProperty('events');
    expect(result).not.toHaveProperty('sessionChange');
    expect(context.signal.aborted).toBe(true);
    expect(() => context.emitToSession('s', 'late', null)).toThrow(/expired/);
    expect(
      (
        await rejectionOf(
          context.storage.execute('INSERT INTO entries VALUES (2)'),
        )
      ).message,
    ).toContain('expired');
    const identity =
      'workId' in context
        ? { workId: context.workId }
        : { requestId: context.requestId };
    const closing = resources.close(1000);
    await nextTurn();
    expect(order).toEqual(
      held === 'commit' ? ['returned', 'stopped'] : ['stopped'],
    );
    expect(execution.pending).toMatchObject({
      pendingRequests: Number(source === 'request'),
      pendingWork: Number(source === 'work'),
    });
    release.resolve();
    await closing;
    expect(order).toEqual([
      ...(held === 'commit'
        ? ['returned', 'stopped']
        : ['stopped', 'returned']),
      'settled',
      'disposed',
      'closing',
      'closed',
    ]);
    expect(rows).toEqual(held === 'commit' ? [{ id: 1 }] : []);
    expect(() => db.capabilities()).toThrow(/closed/);
    expect(
      logs.filter((line) => line.code === 'CANCEL_LOST_TO_COMMIT'),
    ).toMatchObject(
      held === 'commit'
        ? [{ level: 'warn', ...identity, extension: 'writer' }]
        : [],
    );
    expect(logs.filter((line) => line.level === 'error')).toEqual([]);
  } finally {
    release.resolve();
    vi.useRealTimers();
    await db.close();
  }
}
