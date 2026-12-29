import { SQLiteError } from 'bun:sqlite';
import { expect, test } from 'bun:test';

import { read } from 'mud-framework-core';
import type { StorageBackend } from 'mud-framework-core';
import { SqliteBackend } from 'mud-framework-storage-sqlite';
import { rejectionOf } from 'mud-framework-test-support';

import { WRITE_ABORTED_MESSAGE } from '../../packages/core/src/server/dispatcher-scope.ts';
import { quietDispatcher } from '../../packages/core/tests/support/dispatcher.ts';

// Each statement commits independently: there is no request-wide rollback.
function autocommitBackend(): StorageBackend {
  const db = SqliteBackend.open();
  return {
    capabilities: () => ({
      ...db.capabilities(),
      transactions: 'none',
      concurrency: 'pooled',
      snapshotRead: false,
    }),
    transaction: (fn) =>
      fn({
        read: (sql, params) => db.transaction((tx) => tx.read(sql, params)),
        query: (sql, params) => db.transaction((tx) => tx.query(sql, params)),
        write: (sql, params) => db.transaction((tx) => tx.write(sql, params)),
        execute: (sql, params) =>
          db.transaction((tx) => tx.execute(sql, params)),
      }),
    close: () => db.close(),
  };
}

const select = read('SELECT id FROM t ORDER BY id');
const insert = 'INSERT INTO t VALUES (?) RETURNING id';
const insertFromCte =
  'WITH input(id) AS (VALUES (?)) INSERT INTO t SELECT id FROM input RETURNING id';

test.each(['execute', 'write'] as const)(
  'transactions:none contract: a failed %s preserves earlier rows and prevents further writes',
  async (operation) => {
    const backend = autocommitBackend();
    const { dispatcher } = quietDispatcher({ backend, timeoutMs: 1000 });
    try {
      dispatcher.register(
        'insert',
        async ({ storage }) => {
          await storage.execute('CREATE TABLE t (id INTEGER PRIMARY KEY)');
          await storage.execute('INSERT INTO t VALUES (1)');
          const error = await rejectionOf(storage[operation](insert, [1]));
          expect(error).toBeInstanceOf(SQLiteError);
          expect(error).toMatchObject({ code: 'SQLITE_CONSTRAINT_PRIMARYKEY' });
          expect(
            (await rejectionOf(storage.write(insertFromCte, [2]))).message,
          ).toBe(WRITE_ABORTED_MESSAGE);
          expect(await storage.read(select)).toEqual([{ id: 1 }]);
          expect(await storage.query(select)).toEqual([{ id: 1 }]);
          expect(
            (await rejectionOf(storage.execute('INSERT INTO t VALUES (3)')))
              .message,
          ).toBe(WRITE_ABORTED_MESSAGE);
        },
        { access: 'public' },
      );

      await dispatcher.dispatch('insert', null, { attemptId: 1 });
      expect(await backend.transaction((tx) => tx.read(select))).toEqual([
        { id: 1 },
      ]);
    } finally {
      await dispatcher.close();
    }
  },
);

test('transactions:none contract: read failures do not prevent a returning write', async () => {
  const backend = autocommitBackend();
  const { dispatcher } = quietDispatcher({ backend, timeoutMs: 1000 });
  try {
    dispatcher.register(
      'insert',
      async ({ storage }) => {
        await storage.execute('CREATE TABLE t (id INTEGER PRIMARY KEY)');
        const missing = read('SELECT id FROM missing');
        expect(await rejectionOf(storage.read(missing))).toBeInstanceOf(
          SQLiteError,
        );
        expect(await rejectionOf(storage.query(missing))).toBeInstanceOf(
          SQLiteError,
        );
        return storage.write<{ id: number }>(insertFromCte, [4]);
      },
      { access: 'public' },
    );

    expect(await dispatcher.dispatch('insert', null, { attemptId: 1 })).toEqual(
      {
        result: [{ id: 4 }],
      },
    );
    expect(await backend.transaction((tx) => tx.read(select))).toEqual([
      { id: 4 },
    ]);
  } finally {
    await dispatcher.close();
  }
});
