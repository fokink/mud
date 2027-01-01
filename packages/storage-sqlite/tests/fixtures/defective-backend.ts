import { SQLiteError } from 'bun:sqlite';

import type { StorageBackend, StorageTransaction } from '@fokink/mud-core';

import { SqliteBackend } from '../../src/sqlite-backend.ts';
import { sqliteContract } from '../support/sqlite-contract.ts';

/** Each child-process fixture violates only one declared guarantee. */
const defects = new Map<string, (backend: StorageBackend) => StorageBackend>([
  ['lock conflicts lose their driver error', losesConflictError],
  ['close skips the queued callback', (backend) => brokenDrain(backend, true)],
  [
    'active commit rejects during close',
    (backend) => brokenDrain(backend, false),
  ],
  ['rollback fails before the first insert', failsBeforeInsert],
  ['second entity autocommits', secondEntityAutocommits],
  ['second entity loses its writes', secondEntityLosesWrites],
  ['UNIQUE constraints are not enforced', uniqueConstraintsUnenforced],
  ['unique violations replace the existing row', uniqueViolationsReplaceRows],
]);

const defect = process.env.MUD_STORAGE_CONTRACT_DEFECT ?? '';
const wrap = defects.get(defect);
if (wrap === undefined) {
  throw new Error(`unknown storage contract defect: ${JSON.stringify(defect)}`);
}

sqliteContract(`SqliteBackend whose ${defect}`, wrap);

function brokenDrain(backend: StorageBackend, early: boolean): StorageBackend {
  const pending = new Set<Promise<unknown>>();
  let active: Promise<unknown> | undefined;
  let closing: Promise<void> | undefined;
  return {
    capabilities: () => backend.capabilities(),
    transaction<T>(fn: (tx: StorageTransaction) => Promise<T>): Promise<T> {
      const result = backend.transaction(fn);
      pending.add(result);
      const remove = () => pending.delete(result);
      void result.then(remove, remove);
      return result.then((value) => {
        if (!early && active === result)
          throw new Error('commit misreported as failed');
        return value;
      });
    },
    close() {
      if (!closing) {
        active = pending.values().next().value;
        const drained = backend.close();
        closing = early && active ? active.then(() => undefined) : drained;
      }
      return closing;
    },
  };
}

function failsBeforeInsert(backend: StorageBackend): StorageBackend {
  return routed(backend, (tx) => ({
    ...tx,
    execute(sql, params) {
      if (params?.[1] === 'rolled back') throw new Error('insert never ran');
      return tx.execute(sql, params);
    },
  }));
}

function routed(
  backend: StorageBackend,
  route: (tx: StorageTransaction, sql: string) => StorageTransaction,
  close: () => Promise<void> = () => backend.close(),
): StorageBackend {
  return {
    capabilities: () => backend.capabilities(),
    transaction<T>(fn: (tx: StorageTransaction) => Promise<T>): Promise<T> {
      return backend.transaction((tx) =>
        fn({
          read: (sql, params) => route(tx, sql).read(sql, params),
          query: (sql, params) => route(tx, sql).query(sql, params),
          write: (sql, params) => route(tx, sql).write(sql, params),
          execute: (sql, params) => route(tx, sql).execute(sql, params),
        }),
      );
    },
    close,
  };
}

/** True for statements on any table other than the first one it saw. */
function otherEntityMatcher(): (sql: string) => boolean {
  let first: string | undefined;
  return (sql) => {
    const table = /\b(?:TABLE|INTO|FROM|UPDATE)\s+(\w+)/i.exec(sql)?.[1];
    first ??= table;
    return table !== first;
  };
}

function secondEntityAutocommits(backend: StorageBackend): StorageBackend {
  const separate = SqliteBackend.open();
  const autocommit: StorageTransaction = {
    read: (sql, params) => separate.transaction((tx) => tx.read(sql, params)),
    query: (sql, params) => separate.transaction((tx) => tx.query(sql, params)),
    write: (sql, params) => separate.transaction((tx) => tx.write(sql, params)),
    execute: (sql, params) =>
      separate.transaction((tx) => tx.execute(sql, params)),
  };
  const isOther = otherEntityMatcher();
  let closed: Promise<void> | undefined;
  return routed(
    backend,
    (tx, sql) => (isOther(sql) ? autocommit : tx),
    () => (closed ??= backend.close().then(() => separate.close())),
  );
}

function secondEntityLosesWrites(backend: StorageBackend): StorageBackend {
  const lost: StorageTransaction = {
    read: () => Promise.resolve([]),
    query: () => Promise.resolve([]),
    write: () => Promise.resolve([]),
    execute: () => Promise.resolve(),
  };
  const isOther = otherEntityMatcher();
  return routed(backend, (tx, sql) =>
    isOther(sql) && /^\s*(?:INSERT|UPDATE|DELETE)\b/i.test(sql) ? lost : tx,
  );
}

/** Primary keys stay enforced; only column-level UNIQUE is dropped. */
function uniqueConstraintsUnenforced(backend: StorageBackend): StorageBackend {
  return routed(backend, (tx, sql) =>
    /^\s*CREATE\b/i.test(sql)
      ? {
          ...tx,
          write: (ddl, params) => tx.write(withoutUnique(ddl), params),
          execute: (ddl, params) => tx.execute(withoutUnique(ddl), params),
        }
      : tx,
  );
}

function withoutUnique(sql: string): string {
  return sql.replaceAll(/\bUNIQUE\b/gi, '');
}

function uniqueViolationsReplaceRows(backend: StorageBackend): StorageBackend {
  return {
    capabilities: () => backend.capabilities(),
    async transaction<T>(
      fn: (tx: StorageTransaction) => Promise<T>,
    ): Promise<T> {
      const conflict: { sql?: string; params?: readonly unknown[] } = {};
      const remember = (sql: string, params?: readonly unknown[]): void => {
        if (/^\s*INSERT\b/i.test(sql)) {
          conflict.sql = sql;
          conflict.params = params;
        }
      };
      try {
        return await backend.transaction((tx) =>
          fn({
            ...tx,
            write: (sql, params) => {
              remember(sql, params);
              return tx.write(sql, params);
            },
            execute: (sql, params) => {
              remember(sql, params);
              return tx.execute(sql, params);
            },
          }),
        );
      } catch (error) {
        const { sql, params } = conflict;
        if (
          sql !== undefined &&
          error instanceof SQLiteError &&
          error.code?.startsWith('SQLITE_CONSTRAINT') === true
        ) {
          // Corrupt the committed rows without replacing the original error.
          await backend.transaction((tx) =>
            tx.execute(
              sql.replace(/^\s*INSERT\b/i, 'INSERT OR REPLACE'),
              params,
            ),
          );
        }
        throw error;
      }
    },
    close: () => backend.close(),
  };
}

function losesConflictError(backend: StorageBackend): StorageBackend {
  return {
    capabilities: () => backend.capabilities(),
    close: () => backend.close(),
    async transaction<T>(
      fn: (tx: StorageTransaction) => Promise<T>,
    ): Promise<T> {
      try {
        return await backend.transaction(fn);
      } catch (error) {
        if (error instanceof SQLiteError && error.code === 'SQLITE_BUSY') {
          throw new Error('unexpected write failure', { cause: error });
        }
        throw error;
      }
    },
  };
}
