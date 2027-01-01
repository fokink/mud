import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';

import { createJsonLogger, read } from '@fokink/mud-core';
import {
  parseJsonLine,
  rejectionOf,
  tempDatabase,
  throwingLogger,
} from '@fokink/mud-test-support';

import { SqliteBackend } from '../src/sqlite-backend.ts';
import type { SqliteBackendOptions } from '../src/sqlite-backend.ts';
import { sqliteContract } from './support/sqlite-contract.ts';

/** JSON logger writing into an array, so emitted events can be asserted. */
function captureLogger(): {
  logger: ReturnType<typeof createJsonLogger>;
  entries: () => Record<string, unknown>[];
} {
  const lines: string[] = [];
  const logger = createJsonLogger({
    sink: (line) => {
      lines.push(line);
    },
  });
  return {
    logger,
    entries: () => lines.map((line) => parseJsonLine(line, 'log line')),
  };
}

function errorCode(error: Error): string | undefined {
  if ('code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

sqliteContract('SqliteBackend');

describe('SqliteBackend', () => {
  test.each(['delete', '', 'WAL', null, 0])(
    'rejects invalid journalMode %p before opening the database',
    (value) => {
      // The assertion models JavaScript callers that bypass the literal union.
      const journalMode = value as SqliteBackendOptions['journalMode'];
      // A directory must not mask a configuration error with an open failure.
      const open = () =>
        SqliteBackend.open({ filename: import.meta.dir, journalMode });
      expect(open).toThrow(RangeError);
      expect(open).toThrow(/journalMode/);
    },
  );

  test.each([0, 2 ** 31 - 1])(
    'accepts busyTimeoutMs %i',
    async (busyTimeoutMs) => {
      const backend = SqliteBackend.open({ busyTimeoutMs });
      try {
        expect(
          await backend.transaction((tx) =>
            tx.read(read('PRAGMA busy_timeout')),
          ),
        ).toEqual([{ timeout: busyTimeoutMs }]);
      } finally {
        await backend.close();
      }
    },
  );

  test('rejects out-of-range busy timeouts before creating a file or switching it to WAL', async () => {
    const database = tempDatabase();
    try {
      const open = () =>
        SqliteBackend.open({ filename: database.path, busyTimeoutMs: 2 ** 31 });
      expect(open).toThrow(/busyTimeoutMs/);
      expect(await Bun.file(database.path).exists()).toBe(false);
      const original = new Database(database.path);
      original.run('CREATE TABLE original (v INTEGER)');
      original.close();
      expect(open).toThrow(RangeError);
      const reopened = new Database(database.path);
      try {
        expect(reopened.query('PRAGMA journal_mode').get()).toEqual({
          journal_mode: 'delete',
        });
      } finally {
        reopened.close();
      }
    } finally {
      database.remove();
    }
  });

  test('reads the logger option before opening a file', async () => {
    const database = tempDatabase();
    try {
      expect(() =>
        SqliteBackend.open({
          filename: database.path,
          get logger(): never {
            throw new Error('logger unavailable');
          },
        }),
      ).toThrow('logger unavailable');
      expect(await Bun.file(database.path).exists()).toBe(false);
    } finally {
      database.remove();
    }
  });

  test('a caller cannot change the backend declaration', async () => {
    const backend = SqliteBackend.open();
    try {
      const declaration = backend.capabilities();
      Reflect.set(declaration, 'concurrency', 'pooled');
      Reflect.set(declaration, 'transactions', 'none');
      Reflect.set(declaration, 'maxTransactionDurationMs', 1);
      expect(backend.capabilities()).toMatchObject({
        concurrency: 'single',
        transactions: 'full',
        maxTransactionDurationMs: Number.POSITIVE_INFINITY,
      });
    } finally {
      await backend.close();
    }
  });

  test('accepts an explicit memory journalMode', async () => {
    const backend = SqliteBackend.open({ journalMode: 'memory' });
    try {
      const journal = await backend.transaction((tx) =>
        tx.query<{ journal_mode: string }>(read('PRAGMA journal_mode')),
      );
      expect(journal).toEqual([{ journal_mode: 'memory' }]);
    } finally {
      await backend.close();
    }
  });

  test('reports the configured transaction ceiling', async () => {
    const backend = SqliteBackend.open({ maxTransactionDurationMs: 250 });
    try {
      expect(backend.capabilities().maxTransactionDurationMs).toBe(250);
    } finally {
      await backend.close();
    }
  });

  test('reuses one SQL with varying bindings across transactions', async () => {
    const backend = SqliteBackend.open();
    try {
      await backend.transaction(async (tx) => {
        await tx.execute('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        for (let i = 0; i < 8; i++) {
          await tx.execute('INSERT INTO t (id, v) VALUES (?, ?)', [
            i,
            `row-${i}`,
          ]);
        }
      });

      // The same statements run once per transaction: a reused statement must
      // rebind and re-execute cleanly instead of returning stale rows.
      for (let round = 0; round < 8; round++) {
        const rows = await backend.transaction((tx) =>
          tx.query<{ id: number; v: string }>(
            read('SELECT id, v FROM t WHERE id = ?'),
            [round],
          ),
        );
        expect(rows).toEqual([{ id: round, v: `row-${round}` }]);
      }

      const inserted = await backend.transaction((tx) =>
        tx.query<{ id: number }>(read('SELECT id FROM t ORDER BY id')),
      );
      expect(inserted).toHaveLength(8);
    } finally {
      await backend.close();
    }
  });

  test('stays correct when many distinct SQL statements are used', async () => {
    const backend = SqliteBackend.open();
    try {
      await backend.transaction(async (tx) => {
        await tx.execute('CREATE TABLE t (v INTEGER)');
        await tx.execute('INSERT INTO t (v) VALUES (7)');

        const sums: number[] = [];
        for (let i = 0; i < 400; i++) {
          const rows = await tx.query<{ sum: number }>(
            read(`SELECT v + ${i} AS sum FROM t`),
          );
          sums.push(rows[0].sum);
        }
        const expected: number[] = [];
        for (let i = 0; i < 400; i++) {
          expected.push(7 + i);
        }
        expect(sums).toEqual(expected);

        // The earliest SQL has long left the working set; repeating it must
        // still return the right rows.
        const again = await tx.query<{ sum: number }>(
          read('SELECT v + 0 AS sum FROM t'),
        );
        expect(again).toEqual([{ sum: 7 }]);
      });
    } finally {
      await backend.close();
    }
  });

  test('a parameterized query with params omitted rejects instead of returning stale rows', async () => {
    const backend = SqliteBackend.open();
    try {
      await backend.transaction(async (tx) => {
        await tx.execute('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        await tx.execute('INSERT INTO t (id, v) VALUES (?, ?)', [1, 'a']);
        await tx.execute('INSERT INTO t (id, v) VALUES (?, ?)', [2, 'b']);
      });

      // The first call binds the cached statement with a real parameter.
      const bound = await backend.transaction((tx) =>
        tx.query<{ id: number; v: string }>(
          read('SELECT id, v FROM t WHERE id = ?'),
          [1],
        ),
      );
      expect(bound).toEqual([{ id: 1, v: 'a' }]);

      // The same SQL without params: Bun reuses the cached statement's
      // previous bindings and would silently return row 1 again, so the guard
      // must reject the call instead.
      const error = await rejectionOf(
        backend.transaction((tx) =>
          tx.query<{ id: number; v: string }>(
            read('SELECT id, v FROM t WHERE id = ?'),
          ),
        ),
      );
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toMatch(/binding/);
    } finally {
      await backend.close();
    }
  });

  // read and query share the same SQLite reader; the stale-row test above
  // exercises query directly with an omitted binding on a warm statement.
  test.each(['read', 'write', 'execute'] as const)(
    '%s requires exactly the supported bindings even on a warm statement',
    async (operation) => {
      const backend = SqliteBackend.open();
      try {
        await backend.transaction((tx) => tx.execute('CREATE TABLE t (a, b)'));
        const run = (params?: readonly unknown[]) =>
          backend.transaction(async (tx) => {
            if (operation === 'read') {
              await tx.read(read('SELECT ?, ?'), params);
            } else {
              await tx[operation]('INSERT INTO t VALUES (?, ?)', params);
            }
          });
        await run([1, 'kept']);
        const sparse = [7];
        sparse.length = 2;
        for (const invalid of [
          undefined,
          [],
          [7],
          [7, 8, 9],
          sparse,
          [7, undefined],
          [7, {}],
        ]) {
          expect(await rejectionOf(run(invalid))).toBeInstanceOf(TypeError);
        }
        await run([2, null]);
        expect(
          await backend.transaction((tx) =>
            tx.read(read('SELECT * FROM t ORDER BY a')),
          ),
        ).toEqual(
          operation === 'read'
            ? []
            : [
                { a: 1, b: 'kept' },
                { a: 2, b: null },
              ],
        );
      } finally {
        await backend.close();
      }
    },
  );

  const sparseBindings: unknown[] = [];
  sparseBindings.length = 1;
  test.each([
    ['PRAGMA query_only = ON', [undefined], /unsupported SQLite binding/],
    ['PRAGMA query_only = ON', sparseBindings, /missing SQLite binding/],
    ['PRAGMA query_only = ON', [1], /bindings/],
    [
      '/* hint */ EXPLAIN QUERY /* plan */ PLAN pRaGmA main.query_only(ON);',
      [1],
      /bindings/,
    ],
  ] as const)(
    'rejects %s with %p before preparing a PRAGMA',
    async (sql, params, reason) => {
      const backend = SqliteBackend.open();
      try {
        const error = await rejectionOf(
          backend.transaction((tx) => tx.execute(sql, params)),
        );
        expect(error).toBeInstanceOf(TypeError);
        // Preparing query_only would make even the next BEGIN IMMEDIATE fail.
        await backend.transaction((tx) =>
          tx.execute('CREATE TABLE t AS SELECT ? AS pragma', [1]),
        );
        expect(
          await backend.transaction((tx) =>
            tx.read(read('SELECT pragma FROM t')),
          ),
        ).toEqual([{ pragma: 1 }]);
        expect(error.message).toMatch(reason);
      } finally {
        await backend.close();
      }
    },
  );

  test('accepts semicolons in SQLite quoted tokens, comments, parameters and trigger bodies', async () => {
    const backend = SqliteBackend.open();
    try {
      await backend.transaction(async (tx) => {
        await tx.execute('CREATE TABLE t (v TEXT)');
        const trigger = `CREATE TEMP TRIGGER log AFTER INSERT ON t BEGIN
          INSERT INTO t VALUES ('first;''row');
          INSERT INTO t VALUES (CASE WHEN NEW.v = 'input' THEN 'second' END);
        END; -- trailing ;`;
        await rejectionOf(
          Promise.resolve().then(() => tx.execute(`${trigger}\nSELECT 2`)),
        );
        await tx.execute(trigger);
        await tx.execute(
          'INSERT INTO t VALUES ($name::value(with;semicolon)); /* ; */',
          ['input'],
        );
        expect(
          await tx.query(
            read(
              'SELECT v AS [a;b], v AS "c;d", v AS `e;f` FROM t ORDER BY rowid;',
            ),
          ),
        ).toEqual(
          ['input', "first;'row", 'second'].map((v) => ({
            'a;b': v,
            'c;d': v,
            'e;f': v,
          })),
        );
      });
    } finally {
      await backend.close();
    }
  });

  test('rejects extra statements before even prepare-time PRAGMA side effects', async () => {
    const backend = SqliteBackend.open({ busyTimeoutMs: 123 });
    try {
      for (const sql of [
        '/* ; */ ; PRAGMA busy_timeout = 0',
        'PRAGMA busy_timeout = 0; /* ; */ ;',
        'PRAGMA busy_timeout = 0; invalid',
        'PRAGMA busy_timeout = 0; /* ; */ SELECT 1',
        'PRAGMA busy_timeout = 0\0; SELECT 1',
      ]) {
        await rejectionOf(backend.transaction((tx) => tx.execute(sql)));
        expect(
          await backend.transaction((tx) =>
            tx.read(read('PRAGMA busy_timeout')),
          ),
        ).toEqual([{ timeout: 123 }]);
      }
    } finally {
      await backend.close();
    }
  });

  test('a query that failed to prepare succeeds once its table exists', async () => {
    const backend = SqliteBackend.open();
    try {
      const error = await rejectionOf(
        backend.transaction((tx) => tx.query(read('SELECT v FROM t'))),
      );
      expect(error.message).toMatch(/no such table/i);

      await backend.transaction(async (tx) => {
        await tx.execute('CREATE TABLE t (v TEXT)');
        await tx.execute("INSERT INTO t (v) VALUES ('kept')");
      });

      const rows = await backend.transaction((tx) =>
        tx.query<{ v: string }>(read('SELECT v FROM t')),
      );
      expect(rows).toEqual([{ v: 'kept' }]);
    } finally {
      await backend.close();
    }
  });

  test('a cached query remains usable after an execution failure', async () => {
    const backend = SqliteBackend.open();
    const sql = 'SELECT abs(?) AS v';
    try {
      const first = await backend.transaction((tx) =>
        tx.query<{ v: number }>(read(sql), [1n]),
      );
      expect(first).toEqual([{ v: 1 }]);

      // The warmed SQL and valid binding count rule out a prepare or guard
      // failure: abs cannot represent the positive counterpart of this int64.
      const error = await rejectionOf(
        backend.transaction((tx) =>
          tx.query<{ v: number }>(read(sql), [-9223372036854775808n]),
        ),
      );
      expect(error.message).toMatch(/integer overflow/i);

      const reused = await backend.transaction((tx) =>
        tx.query<{ v: number }>(read(sql), [2n]),
      );
      expect(reused).toEqual([{ v: 2 }]);
    } finally {
      await backend.close();
    }
  });

  test('a statement cached by a successful query stays correct for later reuse', async () => {
    const backend = SqliteBackend.open();
    try {
      await backend.transaction(async (tx) => {
        await tx.execute('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        await tx.execute("INSERT INTO t (id, v) VALUES (1, 'first')");
      });

      // The query succeeds, so its statement stays in the cache.
      const first = await backend.transaction((tx) =>
        tx.query<{ v: string }>(read('SELECT v FROM t')),
      );
      expect(first).toEqual([{ v: 'first' }]);

      // A later transaction reuses the cached statement against changed data.
      await backend.transaction(async (tx) => {
        await tx.execute("UPDATE t SET v = 'second'");
      });
      const second = await backend.transaction((tx) =>
        tx.query<{ v: string }>(read('SELECT v FROM t')),
      );
      expect(second).toEqual([{ v: 'second' }]);
    } finally {
      await backend.close();
    }
  });

  test('close drains cleanly with a warm statement cache', async () => {
    const backend = SqliteBackend.open();
    try {
      await backend.transaction(async (tx) => {
        await tx.execute('CREATE TABLE t (v TEXT)');
        await tx.execute("INSERT INTO t (v) VALUES ('x')");
      });
      await backend.transaction((tx) => tx.query(read('SELECT v FROM t')));

      await backend.close();

      expect(() => backend.capabilities()).toThrow(/closed/);
    } finally {
      await backend.close();
    }
  });

  test('applies the pragmas it was opened with', async () => {
    const backend = SqliteBackend.open({ busyTimeoutMs: 1234 });
    try {
      const journal = await backend.transaction((tx) =>
        tx.query<{ journal_mode: string }>(read('PRAGMA journal_mode')),
      );
      const timeout = await backend.transaction((tx) =>
        tx.query<{ timeout: number }>(read('PRAGMA busy_timeout')),
      );
      const foreignKeys = await backend.transaction((tx) =>
        tx.query<{ foreign_keys: number }>(read('PRAGMA foreign_keys')),
      );

      // An in-memory database cannot use WAL; SQLite reports `memory`.
      expect(journal).toEqual([{ journal_mode: 'memory' }]);
      expect(timeout).toEqual([{ timeout: 1234 }]);
      expect(foreignKeys).toEqual([{ foreign_keys: 1 }]);
    } finally {
      await backend.close();
    }
  });

  test('surfaces unique constraint violations with a code', async () => {
    const backend = SqliteBackend.open();
    try {
      await backend.transaction(async (tx) => {
        await tx.execute('CREATE TABLE u (id INTEGER PRIMARY KEY, name TEXT)');
        await tx.execute('INSERT INTO u (id, name) VALUES (1, ?)', ['first']);
      });

      const error = await rejectionOf(
        backend.transaction(async (tx) => {
          await tx.execute('INSERT INTO u (id, name) VALUES (1, ?)', [
            'second',
          ]);
        }),
      );

      expect(error.message).toMatch(/UNIQUE/i);
      expect(errorCode(error)?.startsWith('SQLITE_CONSTRAINT')).toBe(true);
    } finally {
      await backend.close();
    }
  });

  test('logs a PRAGMA verification failure with expected and actual values', () => {
    const { logger, entries } = captureLogger();

    // An in-memory database cannot use WAL, so the readback disagrees.
    expect(() =>
      SqliteBackend.open({ filename: ':memory:', journalMode: 'wal', logger }),
    ).toThrow(/journal_mode/);

    const failures = entries().filter(
      (entry) => entry.msg === 'PRAGMA verification failed',
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      level: 'error',
      backend: 'sqlite',
      pragma: 'journal_mode',
      expected: 'wal',
      actual: 'memory',
    });
  });

  test.each(['execute', 'write'] as const)(
    '%s preserves automatic rollback errors and keeps queued and new transactions usable',
    async (operation) => {
      const { logger, entries } = captureLogger();
      const backend = SqliteBackend.open({ logger });
      try {
        await backend.transaction((tx) =>
          tx.execute('CREATE TABLE t (v TEXT UNIQUE ON CONFLICT ROLLBACK)'),
        );
        const rows = () =>
          backend.transaction((tx) => tx.read(read('SELECT v FROM t')));
        for (const caught of [false, true]) {
          let original: unknown;
          const conflict = backend.transaction(async (tx) => {
            await tx.execute("INSERT INTO t VALUES ('first')");
            try {
              await tx[operation]("INSERT INTO t VALUES ('first')");
            } catch (error) {
              original = error;
              if (!caught) throw error;
            }
            await rejectionOf(
              Promise.resolve().then(() =>
                tx.execute("INSERT INTO t VALUES ('late')"),
              ),
            );
            return 'false success';
          });
          const [error, queued] = await Promise.all([
            rejectionOf(conflict),
            rows(),
          ]);
          expect(original).toBe(error);
          expect(errorCode(error)).toBe('SQLITE_CONSTRAINT_UNIQUE');
          expect(queued).toEqual([]);
          expect(await rows()).toEqual([]);
        }
        expect(entries()).toEqual([]);
      } finally {
        await backend.close();
      }
    },
  );

  test('a deferred foreign key failure at COMMIT still rolls back the open transaction', async () => {
    const backend = SqliteBackend.open();
    try {
      await backend.transaction(async (tx) => {
        await tx.execute('CREATE TABLE parent (id INTEGER PRIMARY KEY)');
        await tx.execute(
          'CREATE TABLE child (id REFERENCES parent DEFERRABLE INITIALLY DEFERRED)',
        );
      });
      const failure = await rejectionOf(
        backend.transaction((tx) => tx.execute('INSERT INTO child VALUES (1)')),
      );
      expect(errorCode(failure)).toBe('SQLITE_CONSTRAINT_FOREIGNKEY');
      expect(
        await backend.transaction((tx) => tx.read(read('SELECT * FROM child'))),
      ).toEqual([]);
    } finally {
      await backend.close();
    }
  });

  test('logs a failed ROLLBACK and the reason the backend went unusable', async () => {
    const { logger, entries } = captureLogger();
    const backend = SqliteBackend.open({ logger });
    try {
      await rejectionOf(
        backend.transaction(async (tx) => {
          await tx.execute('CREATE TABLE t (v TEXT)');
          // Committing behind the backend's back makes its ROLLBACK fail.
          await tx.execute('COMMIT');
          throw new Error('handler failed after the commit');
        }),
      );

      const failures = entries().filter(
        (entry) => entry.msg === 'ROLLBACK failed; backend marked unusable',
      );
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ level: 'error', backend: 'sqlite' });
      expect(String(failures[0]?.unusableReason)).toMatch(/rollback failed/);
      expect(() => backend.transaction(async () => undefined)).toThrow(
        /unusable/,
      );
    } finally {
      await backend.close();
    }
  });

  test('keeps the PRAGMA failure when the injected logger throws', () => {
    // The log sits before the throw that reports the same failure. A logger
    // throw must not replace the startup error with the logger's own error.
    expect(() =>
      SqliteBackend.open({
        filename: ':memory:',
        journalMode: 'wal',
        logger: throwingLogger(),
      }),
    ).toThrow(/journal_mode/);
  });
});
