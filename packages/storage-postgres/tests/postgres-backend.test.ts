import { describe, expect, spyOn, test } from 'bun:test';
import { SQL } from 'bun';

import { read } from '@fokink/mud-core';
import type { StorageTransaction } from '@fokink/mud-core';
import {
  deferred,
  rejectionOf,
  storageBackendContract,
  withDeadline,
} from '@fokink/mud-test-support';

import { PostgresBackend } from '../src/index.ts';
import {
  captureLogger,
  copyActivity,
  dropTables,
  pendingCopy,
  postgresUrl,
  waitForCopyState,
  withTable,
} from './postgres-backend.helpers.ts';

function expectActiveCopy(
  table: string,
  activity: Awaited<ReturnType<typeof copyActivity>>,
) {
  expect(activity).toMatchObject({
    state: 'active',
    query: `COPY ${table} (id) FROM STDIN`,
    wait_event: 'ClientRead',
  });
}

async function expectCopyCleared(monitor: PostgresBackend, table: string) {
  expect(await copyActivity(monitor, table)).toBeUndefined();
  expect(
    await monitor.transaction((tx) =>
      tx.query(read(`SELECT id FROM ${table}`)),
    ),
  ).toEqual([]);
}

describe.skipIf(postgresUrl === undefined || postgresUrl === '')(
  'PostgresBackend',
  () => {
    storageBackendContract(
      'PostgresBackend',
      (tables) => ({
        backend: PostgresBackend.open({ url: postgresUrl, max: 2 }),
        cleanup: () => dropTables(tables),
      }),
      {
        capabilities: {
          transactions: 'full',
          concurrency: 'pooled',
          snapshotRead: false,
          uniqueConstraint: true,
          maxTransactionDurationMs: Number.POSITIVE_INFINITY,
        },
        placeholder: (position) => `$${position}`,
        closing: 'reject-handles',
        closeReturnsSamePromise: true,
        snapshotReadVerification: { kind: 'concurrent-writer' },
        isUniqueViolation: (error) =>
          error instanceof SQL.PostgresError && error.errno === '23505',
        closeTimeoutMs: 1000,
      },
    );

    test('rejects empty statements around PostgreSQL tokens before executing a write', async () => {
      await withTable(async (backend, table) => {
        const insert = `INSERT INTO ${table} VALUES (1, $q$;;--$q$) RETURNING id AS x$tag$`;
        await backend.transaction(async (tx) => {
          for (const sql of [
            `/* outer /* ; */ ; */ ; ${insert}`,
            `${insert}; /* outer /* ; */ ; */ ; -- ;`,
            `${insert}; -- ;\r;`,
          ]) {
            expect(await rejectionOf(tx.execute(sql))).toBeInstanceOf(
              SyntaxError,
            );
          }
          expect(await tx.read(read(`SELECT * FROM ${table}`))).toEqual([]);
        });
      });
    });

    test('leaves dollar-quoted SQL and comments to the server parser, even without prepared statement caching', async () => {
      const url = new URL(postgresUrl!);
      url.searchParams.set('prepare', 'false');
      const backend = PostgresBackend.open({ url: url.toString() });
      try {
        await backend.transaction(async (tx) => {
          await tx.execute('DO $$ BEGIN PERFORM 1; PERFORM 2; END $$;');
          await tx.execute(`CREATE FUNCTION pg_temp.sql_body() RETURNS int
            LANGUAGE SQL BEGIN ATOMIC SELECT 1; SELECT 2; END;`);
          expect(
            await tx.query(
              read(String.raw`SELECT pg_temp.sql_body() AS n, E'one' -- ;;
                '\';;--' AS part;`),
            ),
          ).toEqual([{ n: 2, part: "one';;--" }]);
          expect(
            await tx.query(
              read(
                String.raw`/* outer /* ;; */ ; */ SELECT E'a\';;--' AS "x"";;--", 'a'';;--' AS name; -- ;;`,
              ),
            ),
          ).toEqual([{ 'x";;--': "a';;--", name: "a';;--" }]);
          expect(
            await tx.query(
              read(
                'SELECT $2::int AS second, $1::int AS first, $txt$;--;$1$txt$ AS name /* outer /* ; */ ; */;',
              ),
              [1, 2],
            ),
          ).toEqual([{ second: 2, first: 1, name: ';--;$1' }]);
        });
        const error = await rejectionOf(
          backend.transaction((tx) => tx.execute('SELECT 1; SELECT 2')),
        );
        expect(error).toMatchObject({ errno: '42601' });
      } finally {
        await backend.close();
      }
    });

    test('connect waits for a connection, and a later abort leaves the backend usable', async () => {
      const controller = new AbortController();
      const backend = await PostgresBackend.connect({
        url: postgresUrl,
        max: 1,
        signal: controller.signal,
      });
      try {
        controller.abort(new Error('the start already returned'));

        const rows = await backend.transaction((tx) =>
          tx.query<{ one: number }>(read('SELECT 1 AS one')),
        );

        expect(rows).toEqual([{ one: 1 }]);
      } finally {
        await backend.close();
      }
    });

    test('commits only after the handler returns, using READ COMMITTED', async () => {
      await withTable(async (backend, table) => {
        const observer = PostgresBackend.open({ url: postgresUrl });
        try {
          const result = await backend.transaction(async (tx) => {
            await tx.execute(
              `INSERT INTO ${table} (id, name) VALUES ($1, $2)`,
              [1, 'committed'],
            );
            const visible = await observer.transaction((other) =>
              other.query(read(`SELECT id FROM ${table}`)),
            );
            expect(visible).toEqual([]);
            expect(
              await tx.query<{ transaction_isolation: string }>(
                read('SHOW transaction_isolation'),
              ),
            ).toEqual([{ transaction_isolation: 'read committed' }]);
            return 'handler result';
          });
          expect(result).toBe('handler result');
          expect(
            await observer.transaction((tx) =>
              tx.query(read(`SELECT id, name FROM ${table}`)),
            ),
          ).toEqual([{ id: 1, name: 'committed' }]);
        } finally {
          await observer.close();
        }
      });
    });

    test('rejects an aborted commit when the handler catches a unique violation', async () => {
      await withTable(async (backend, table) => {
        const error = await rejectionOf(
          backend.transaction(async (tx) => {
            await tx.execute(
              `INSERT INTO ${table} (id, name) VALUES ($1, $2)`,
              [1, 'not committed'],
            );
            const conflict = await rejectionOf(
              tx.execute(`INSERT INTO ${table} (id, name) VALUES ($1, $2)`, [
                1,
                'duplicate',
              ]),
            );
            expect(conflict).toMatchObject({
              code: 'ERR_POSTGRES_SERVER_ERROR',
              errno: '23505',
            });
            return 'handler result';
          }),
        );
        expect(error).toMatchObject({
          code: 'ERR_POSTGRES_COMMIT_ROLLED_BACK',
        });
        expect(
          await backend.transaction((tx) =>
            tx.query(read(`SELECT id FROM ${table}`)),
          ),
        ).toEqual([]);
      });
    });

    test('propagates NaN after rollback without disabling new transactions or logging unavailability', async () => {
      const { logger, entries } = captureLogger();
      const failure: unknown = Number.NaN;
      await withTable(
        async (backend, table) => {
          const [result] = await Promise.allSettled([
            backend.transaction(async (tx) => {
              await tx.execute(
                `INSERT INTO ${table} (id, name) VALUES ($1, $2)`,
                [1, 'rolled back'],
              );
              throw failure;
            }),
          ]);
          if (result.status !== 'rejected') {
            throw new Error('expected the transaction to reject');
          }
          expect(Number.isNaN(result.reason)).toBe(true);
          expect(
            await backend.transaction((tx) =>
              tx.query(read(`SELECT id FROM ${table}`)),
            ),
          ).toEqual([]);
          expect(
            entries().filter((entry) => entry.unusableReason !== undefined),
          ).toEqual([]);
        },
        { logger },
      );
    });

    test('logs a failed rollback, preserves the original Error and rejects new transactions', async () => {
      const { logger, entries } = captureLogger();
      const credentialSentinel = `test-secret-${crypto.randomUUID()}`;
      const connectionStringSentinel = `host=example.invalid user=test password=${credentialSentinel} dbname=test`;
      const urlSentinel = `postgresql://test:${credentialSentinel}@example.invalid/test`;
      const failure = Object.assign(
        new Error(
          `handler failed after connection loss: ${connectionStringSentinel} ${urlSentinel}`,
        ),
        {
          password: credentialSentinel,
          connectionString: connectionStringSentinel,
          url: urlSentinel,
        },
      );
      await withTable(
        async (backend, table) => {
          const terminator = PostgresBackend.open({ url: postgresUrl });
          try {
            const error = await rejectionOf(
              backend.transaction(async (tx) => {
                await tx.execute(
                  `INSERT INTO ${table} (id, name) VALUES ($1, $2)`,
                  [1, 'not committed'],
                );
                const [row] = await tx.query<{ pid: number }>(
                  read('SELECT pg_backend_pid() AS pid'),
                );
                expect(
                  await terminator.transaction((other) =>
                    other.write<{ terminated: boolean }>(
                      'SELECT pg_terminate_backend($1, 1000) AS terminated',
                      [row.pid],
                    ),
                  ),
                ).toEqual([{ terminated: true }]);
                throw failure;
              }),
            );
            expect(error).toBe(failure);
            const failures = entries().filter(
              (entry) =>
                entry.msg === 'ROLLBACK failed; new transactions disabled',
            );
            expect(failures).toHaveLength(1);
            expect(failures[0]).toMatchObject({
              level: 'error',
              backend: 'postgres',
              code: 'ERR_POSTGRES_SERVER_ERROR',
              errno: '57P01',
            });
            expect(String(failures[0]?.unusableReason)).toMatch(
              /rollback failed/,
            );
            const serializedEntries = JSON.stringify(entries());
            for (const sensitiveValue of [
              credentialSentinel,
              connectionStringSentinel,
              urlSentinel,
              postgresUrl,
            ]) {
              if (sensitiveValue !== undefined && sensitiveValue !== '') {
                expect(serializedEntries.includes(sensitiveValue)).toBe(false);
              }
            }
            const unusableError = await rejectionOf(
              backend.transaction(async () => undefined),
            );
            expect(unusableError.message).toMatch(/unusable/);
            expect(
              await terminator.transaction((tx) =>
                tx.query(read(`SELECT id FROM ${table}`)),
              ),
            ).toEqual([]);
          } finally {
            await terminator.close();
          }
        },
        { logger },
      );
    });

    test.each(['write', 'execute'] as const)(
      '%s propagates a unique violation unchanged with errno 23505',
      async (operation) => {
        await withTable(async (backend, table) => {
          await backend.transaction((tx) =>
            tx.execute(`INSERT INTO ${table} (id, name) VALUES ($1, $2)`, [
              1,
              'kept',
            ]),
          );
          let original: unknown;
          const error = await rejectionOf(
            backend.transaction(async (tx) => {
              try {
                await tx[operation](
                  `INSERT INTO ${table} (id, name) VALUES ($1, $2)`,
                  [1, 'duplicate'],
                );
              } catch (failure) {
                original = failure;
                throw failure;
              }
            }),
          );
          expect(error === original).toBe(true);
          if (!(error instanceof SQL.PostgresError)) {
            throw new TypeError(
              `expected SQL.PostgresError, got ${error.name}`,
            );
          }
          expect(error.errno).toBe('23505');
          expect(error.code).toBe('ERR_POSTGRES_SERVER_ERROR');
          expect(error.constraint).toBe(`${table}_pkey`);
          expect(
            await backend.transaction((tx) =>
              tx.query(read(`SELECT id, name FROM ${table}`)),
            ),
          ).toEqual([{ id: 1, name: 'kept' }]);
        });
      },
    );

    test('runs two transactions concurrently on different PostgreSQL connections', async () => {
      await withTable(
        async (backend, table) => {
          const release = deferred<void>();
          const started = [deferred<number>(), deferred<number>()];
          const transactions = started.map((entered, index) =>
            backend.transaction(async (tx) => {
              const [row] = await tx.query<{ pid: number }>(
                read('SELECT pg_backend_pid() AS pid'),
              );
              entered.resolve(row.pid);
              await release.promise;
              await tx.execute(
                `INSERT INTO ${table} (id, name) VALUES ($1, $2)`,
                [index, 'parallel'],
              );
            }),
          );
          try {
            const pids = await withDeadline(
              Promise.all(started.map((entered) => entered.promise)),
              2000,
              'both transactions must start in parallel',
            );
            expect(new Set(pids).size).toBe(2);
            release.resolve();
            await Promise.all(transactions);
            expect(
              await backend.transaction((tx) =>
                tx.query(read(`SELECT id FROM ${table} ORDER BY id`)),
              ),
            ).toEqual([{ id: 0 }, { id: 1 }]);
          } finally {
            release.resolve();
            await Promise.allSettled(transactions);
          }
        },
        { max: 2 },
      );
    });

    test('close respects its timeout while a PostgreSQL query is running', async () => {
      // Let withTable close the monitor, not re-await a timed-out close.
      await withTable(async (monitor, table) => {
        const backend = PostgresBackend.open({
          url: postgresUrl,
          closeTimeoutSeconds: 0.05,
        });
        const copy = pendingCopy(backend, table);
        using close = spyOn(backend['sql'], 'close');
        using release = spyOn(copy, 'release');
        let closing: Promise<void> | undefined;
        try {
          await waitForCopyState(monitor, table, 'active');
          expectActiveCopy(table, await copyActivity(monitor, table));

          const startedAt = performance.now();
          closing = backend.close();
          const completion = Promise.allSettled([closing]).then(([result]) => ({
            elapsedMs: performance.now() - startedAt,
            result,
          }));
          const initialStatus = Bun.peek.status(closing);
          const repeated = backend.close();
          const deadlineMs = 500;
          const { elapsedMs, result } = await withDeadline(
            completion,
            deadlineMs,
            'close must settle without an explicit COPY release',
          );
          expect(initialStatus).toBe('pending');
          expect(repeated).toBe(closing);
          expect(close).toHaveBeenCalledTimes(1);
          expect(close.mock.calls).toStrictEqual([[{ timeout: 0.05 }]]);
          expect(close.mock.results[0].value).toBe(closing);
          expect(result).toEqual({ status: 'fulfilled', value: undefined });
          expect(release).not.toHaveBeenCalled();
          // The spy checks the exact 50 ms budget. Allow 10 ms of tolerance
          // rather than racing a JS timer against Bun SQL's native clock.
          expect(elapsedMs).toBeGreaterThanOrEqual(40);
          expect(elapsedMs).toBeLessThanOrEqual(deadlineMs);

          await copy.release();
          const [outcome] = await copy.settled;
          expect(outcome).toMatchObject({
            status: 'rejected',
            reason: { code: 'ERR_POSTGRES_CONNECTION_CLOSED' },
          });
          await waitForCopyState(monitor, table, 'closed');
          await expectCopyCleared(monitor, table);
        } finally {
          if (release.mock.calls.length === 0) await copy.release();
          else await copy.settled;
          if (!closing) await backend.close();
        }
        expect(release).toHaveBeenCalledTimes(1);
      });
    }, 10000);

    test('closing immediately rejects acquired transaction handles without side effects', async () => {
      await withTable(async (backend, table) => {
        const saved = deferred<StorageTransaction>();
        const release = deferred<void>();
        const running = backend.transaction(async (tx) => {
          saved.resolve(tx);
          await release.promise;
        });
        const settled = Promise.allSettled([running]);
        let closing: Promise<void> | undefined;
        try {
          const tx = await withDeadline(
            saved.promise,
            2000,
            'the transaction must start',
          );
          const attempts = () =>
            withDeadline(
              Promise.allSettled([
                tx.execute(`INSERT INTO ${table} (id) VALUES ($1)`, [1]),
                tx.query(read(`SELECT id FROM ${table}`)),
              ]),
              500,
              'acquired handles must reject promptly',
            );
          closing = backend.close();
          expect((await attempts()).map((attempt) => attempt.status)).toEqual([
            'rejected',
            'rejected',
          ]);
          release.resolve();
          await closing;
          expect((await attempts()).map((attempt) => attempt.status)).toEqual([
            'rejected',
            'rejected',
          ]);
        } finally {
          release.resolve();
          await settled;
          await closing;
        }
        const observer = PostgresBackend.open({ url: postgresUrl });
        try {
          expect(
            await observer.transaction((tx) =>
              tx.query(read(`SELECT id FROM ${table}`)),
            ),
          ).toEqual([]);
        } finally {
          await observer.close();
        }
      });
    });

    test('rejects new operations during confirmed closing and after close completes', async () => {
      await withTable(async (backend, table) => {
        const copy = pendingCopy(backend, table);
        const settled = copy.settled;
        const monitor = PostgresBackend.open({ url: postgresUrl });
        let closeSettled = false;
        const noteCloseSettled = () => {
          closeSettled = true;
        };
        const expectNewOperationsRejected = async () => {
          expect(() => backend.capabilities()).toThrow(/closing or closed/);
          let invoked = false;
          const error = await withDeadline(
            rejectionOf(
              backend.transaction(async () => {
                invoked = true;
              }),
            ),
            500,
            'new transactions must be rejected',
          );
          expect(error.message).toMatch(/closing or closed/);
          expect(invoked).toBe(false);
        };
        try {
          await waitForCopyState(monitor, table, 'active');
          const closing = backend.close();
          void closing.then(noteCloseSettled, noteCloseSettled);
          expectActiveCopy(table, await copyActivity(monitor, table));
          expect(closeSettled).toBe(false);
          expect(backend.close()).toBe(closing);
          await expectNewOperationsRejected();
          expect(closeSettled).toBe(false);
          await copy.release();
          await withDeadline(
            closing,
            2000,
            'close must finish after COPY abort',
          );
          expect(closeSettled).toBe(true);
          await expectNewOperationsRejected();
          const [outcome] = await withDeadline(
            settled,
            2000,
            'the aborted COPY transaction must settle',
          );
          expect(outcome.status).toBe('rejected');
          await expectCopyCleared(monitor, table);
        } finally {
          try {
            await copy.release();
          } finally {
            await Promise.allSettled([backend.close(), copy.running]);
            await monitor.close();
          }
        }
      });
    }, 10000);
  },
);
