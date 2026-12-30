import { describe, expect, test, vi } from 'bun:test';

import { createJsonLogger, read } from 'mud-framework-core';
import type {
  RequestContext,
  StorageBackend,
  WorkContext,
} from 'mud-framework-core';
import { SqliteBackend } from 'mud-framework-storage-sqlite';
import {
  nextTurn,
  parseJsonLine,
  rejectionOf,
} from 'mud-framework-test-support';

import { requestOutcome } from '../../packages/core/src/server/request-runner.ts';
import { ServerStartup } from '../../packages/core/src/server/server-startup.ts';
import { PostgresBackend } from '../../packages/storage-postgres/src/index.ts';

const url = process.env.MUD_TEST_POSTGRES_URL?.trim();
if ((process.env.CI === 'true' || process.env.CI === '1') && !url) {
  throw new Error('MUD_TEST_POSTGRES_URL is required in CI');
}

// The same connection sees the temporary table during setup, the transaction
// under test and the final read. Neither database needs persistent test schema.
for (const database of ['SQLite', 'PostgreSQL'] as const) {
  describe.skipIf(database === 'PostgreSQL' && !url)(
    `${database} Server execution`,
    () => {
      for (const source of ['request', 'work'] as const) {
        test.each(['cancel', 'timeout'] as const)(
          `${source} %s drains a live handler and real rollback before disposal and close`,
          (ending) => exercise(database, source, ending, 'handler'),
        );
        test.each(['cancel', 'timeout'] as const)(
          `${source} %s during commit suppresses events but diagnoses a durable write`,
          (ending) => exercise(database, source, ending, 'commit'),
        );
      }
    },
  );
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
    expect(order.slice(-4)).toEqual([
      'settled',
      'disposed',
      'closing',
      'closed',
    ]);
    expect(order.indexOf('returned')).toBeLessThan(order.indexOf('settled'));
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
