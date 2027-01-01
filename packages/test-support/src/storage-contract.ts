import { describe, expect, test } from 'bun:test';

import { read as readStatement } from '@fokink/mud-core';
import type {
  ReadStatement,
  StorageBackend,
  StorageCapabilities,
  StorageTransaction,
} from '@fokink/mud-core';

import { withDeadline } from './assertions.ts';
import { deferred, tick } from './timing.ts';

export interface StorageContractFixture {
  backend: StorageBackend;
  /**
   * Persistent databases need independent cleanup after the backend closes,
   * dropping every table the factory received.
   */
  cleanup?: () => Promise<void>;
}

interface ExclusiveWriterVerification {
  kind: 'exclusive-writer';
  /** Each open returns an independent connection to the same isolated database. */
  create(): { open(): StorageBackend; cleanup(): void };
  isWriteConflict(error: unknown): boolean;
}

export interface StorageContractOptions {
  capabilities: StorageCapabilities;
  placeholder: (position: number) => string;
  closing: 'drain-admitted' | 'reject-handles';
  closeReturnsSamePromise: boolean;
  snapshotReadVerification:
    | { kind: 'concurrent-writer' }
    | ExclusiveWriterVerification;
  isUniqueViolation: (error: unknown) => boolean;
  /** Total deadline for acquiring a fixture and exercising one contract case. */
  operationTimeoutMs?: number;
  closeTimeoutMs?: number;
}

export type StorageContractFactory = (
  tables: readonly string[],
) => StorageContractFixture | Promise<StorageContractFixture>;

type Cleanup = () => void | Promise<void>;

async function finish(steps: Cleanup[], errors: unknown[]): Promise<void> {
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, 'contract: case and teardown failures');
  }
}

// A deadline alone cannot unwind an awaited callback. Release every gate
// owned by the contract before asking close() to drain or interrupt the driver.
function gate(signal: AbortSignal) {
  const release = deferred<void>();
  signal.addEventListener('abort', () => release.resolve(), { once: true });
  return {
    resolve: release.resolve,
    async wait() {
      signal.throwIfAborted();
      await release.promise;
      signal.throwIfAborted();
    },
  };
}

interface Row {
  id: number;
  name: string;
}

const select = (table: string): ReadStatement =>
  readStatement(`SELECT id, name FROM ${table} ORDER BY id`);

const createTable = (table: string): string =>
  `CREATE TABLE ${table} (id INTEGER PRIMARY KEY, name TEXT UNIQUE)`;

async function rejected(
  operation: () => unknown,
  contract: string,
): Promise<unknown> {
  const [outcome] = await Promise.allSettled([
    Promise.resolve().then(operation),
  ]);
  expect(outcome.status, `contract: ${contract}`).toBe('rejected');
  if (outcome.status !== 'rejected') {
    throw new Error(`contract: ${contract}`);
  }
  const reason: unknown = outcome.reason;
  return reason;
}

export function storageBackendContract(
  name: string,
  create: StorageContractFactory,
  options: StorageContractOptions,
): void {
  const operationTimeoutMs = options.operationTimeoutMs ?? 2000;
  const closeTimeoutMs = options.closeTimeoutMs ?? 1000;
  const { capabilities, placeholder: bind } = options;

  const bounded = <T>(promise: Promise<T>, contract: string): Promise<T> =>
    withDeadline(promise, operationTimeoutMs, `contract: ${contract}`);

  const close = (backend: StorageBackend): Promise<void> =>
    withDeadline(
      Promise.resolve().then(() => backend.close()),
      closeTimeoutMs,
      'contract: close() must settle within its declared test budget',
    );

  const runCase = async <Fixture extends { cleanup?: Cleanup }>(
    acquire: () => Fixture | Promise<Fixture>,
    run: (fixture: Fixture, signal: AbortSignal) => Promise<void>,
    backends: (fixture: Fixture) => StorageBackend[],
  ): Promise<void> => {
    const stop = new AbortController();
    const errors: unknown[] = [];
    let acquired: Fixture | undefined;
    const teardown = (fixture: Fixture, pending?: Promise<void>): Cleanup[] => {
      // A driver may need close() to interrupt a pending operation. Give it a
      // bounded chance to unwind before removing the fixture's tables or file.
      const steps: Cleanup[] = backends(fixture).map(
        (backend) => () => close(backend),
      );
      if (pending && Bun.peek.status(pending) === 'pending') {
        steps.push(async () => {
          await withDeadline(
            Promise.allSettled([pending]),
            closeTimeoutMs,
            'contract: interrupted work must settle before fixture cleanup',
          );
        });
      }
      if (fixture.cleanup) {
        steps.push(() =>
          bounded(
            Promise.resolve().then(() => fixture.cleanup?.()),
            'fixture cleanup must settle',
          ),
        );
      }
      return steps;
    };
    const description = 'fixture creation and contract case must settle';
    const deadline = performance.now() + operationTimeoutMs;
    // Synchronous drivers can exhaust the budget without yielding to a timer.
    const checkDeadline = () => {
      if (performance.now() >= deadline) {
        throw new Error(
          `contract: ${description} within ${operationTimeoutMs}ms`,
        );
      }
    };
    const exercise = async (): Promise<void> => {
      const fixture = await acquire();
      // A slow factory can still produce a live resource after the test failed.
      if (stop.signal.aborted) {
        await finish(teardown(fixture), []);
        return;
      }
      acquired = fixture;
      checkDeadline();
      await run(fixture, stop.signal);
      checkDeadline();
    };
    // Race the case, not individual transactions: a nested timeout would lose
    // the driver's pending promise before teardown could wait for it.
    const work = Promise.resolve().then(exercise);
    try {
      await bounded(work, description);
    } catch (error) {
      errors.push(error);
    }
    stop.abort();
    await finish(acquired ? teardown(acquired, work) : [], errors);
  };

  type BackendCase = (
    backend: StorageBackend,
    table: string,
    other: string,
    signal: AbortSignal,
  ) => Promise<void>;

  const withBackend = (run: BackendCase): Promise<void> => {
    const table = `mud_contract_${crypto.randomUUID().replaceAll('-', '')}`;
    const other = `${table}_other`;
    return runCase(
      () => create([table, other]),
      ({ backend }, signal) => run(backend, table, other, signal),
      ({ backend }) => [backend],
    );
  };

  const withTable = (run: BackendCase): Promise<void> =>
    withBackend(async (backend, table, other, signal) => {
      await backend.transaction(async (tx) => {
        await tx.execute(createTable(table));
        await tx.execute(createTable(other));
      });
      signal.throwIfAborted();
      await run(backend, table, other, signal);
    });

  const insert = (table: string): string =>
    `INSERT INTO ${table} (id, name) VALUES (${bind(1)}, ${bind(2)})`;

  describe(`${name} StorageBackend contract`, () => {
    test('contract: capabilities must contain five legal, declared values', () =>
      withBackend(async (backend) => {
        const declared = backend.capabilities();
        expect(
          Object.keys(declared).toSorted(),
          'contract: capabilities must contain all five fields',
        ).toEqual([
          'concurrency',
          'maxTransactionDurationMs',
          'snapshotRead',
          'transactions',
          'uniqueConstraint',
        ]);
        expect(
          ['full', 'limited', 'none'],
          'contract: transactions must be full, limited or none',
        ).toContain(declared.transactions);
        expect(
          ['single', 'pooled'],
          'contract: concurrency must be single or pooled',
        ).toContain(declared.concurrency);
        expect(
          typeof declared.snapshotRead,
          'contract: snapshotRead must be boolean',
        ).toBe('boolean');
        expect(
          typeof declared.uniqueConstraint,
          'contract: uniqueConstraint must be boolean',
        ).toBe('boolean');
        expect(
          declared.maxTransactionDurationMs === Number.POSITIVE_INFINITY ||
            (Number.isFinite(declared.maxTransactionDurationMs) &&
              declared.maxTransactionDurationMs > 0),
          'contract: maxTransactionDurationMs must be positive or Infinity',
        ).toBe(true);
        expect(
          declared,
          'contract: capabilities must match the caller declaration',
        ).toEqual(capabilities);
      }));

    test('contract: read, query and execute must bind parameters and preserve every write', () =>
      withTable(async (backend, table) => {
        const rows: Row[] = [
          { id: 1, name: "O'Reilly'); SELECT 'not SQL'; --" },
          { id: 2, name: 'second' },
        ];
        await backend.transaction(async (tx) => {
          const result = await tx.execute(insert(table), [
            rows[0].id,
            rows[0].name,
          ] as const);
          expect(
            result,
            'contract: execute must resolve to undefined',
          ).toBeUndefined();
          await tx.execute(insert(table), [rows[1].id, rows[1].name]);
          expect(
            await tx.read<Row>(select(table)),
            'contract: every write in the same transaction must take effect',
          ).toEqual(rows);
        });
        await backend.transaction(async (tx) => {
          expect(
            await tx.read<Row>(select(table)),
            'contract: every committed write must remain visible',
          ).toEqual(rows);
          const lookup = readStatement(
            `SELECT id, name FROM ${table} WHERE id = ${bind(1)} AND name = ${bind(2)}`,
          );
          for (const operation of ['read', 'query'] as const) {
            const rebound = await Promise.all(
              rows.map((row) => tx[operation]<Row>(lookup, [row.id, row.name])),
            );
            expect(
              rebound,
              `contract: ${operation} must rebind every parameter`,
            ).toEqual(rows.map((row) => [row]));
          }
        });
      }));

    test.each(['read', 'query', 'write', 'execute'] as const)(
      'contract: %s must accept exactly one SQL statement per call',
      (operation) =>
        withTable(async (backend, table) => {
          const reading = operation === 'read' || operation === 'query';
          const batch = (bound: boolean) =>
            reading
              ? `SELECT ${bound ? bind(1) : '1'} AS a; SELECT 2 AS a`
              : `INSERT INTO ${table} VALUES (${bound ? bind(1) : '1'}, 'one'); INSERT INTO ${table} VALUES (2, 'two')`;
          const single = reading
            ? 'SELECT 1'
            : `INSERT INTO ${table} VALUES (1, 'one')`;
          for (const [sql, params] of [
            [batch(false), []],
            [batch(true), [1]],
            ['', []],
            ['/* empty */', []],
            ['; /* empty */', []],
            ['; SELECT 1', []],
            [';; SELECT 1', []],
            ['SELECT 1;;', []],
            ['SELECT 1; ;', []],
            [`/* ; */ ; ${single}`, []],
            [`${single}; /* ; */ ; -- ;`, []],
            [`${single}\0; SELECT 2`, []],
          ] as const) {
            // Catch at the statement boundary: a later rollback must not hide a
            // silently accepted batch, nor do we require a failed COMMIT to succeed.
            let refused = false;
            await Promise.allSettled([
              backend.transaction(async (tx) => {
                try {
                  if (reading) await tx[operation](readStatement(sql), params);
                  else await tx[operation](sql, params);
                } catch {
                  refused = true;
                }
              }),
            ]);
            expect(
              refused,
              `contract: ${operation} must reject a batch, empty statement or NUL: ${JSON.stringify(sql)}`,
            ).toBe(true);
            expect(
              await backend.transaction((tx) => tx.read(select(table))),
            ).toEqual([]);
          }
          await backend.transaction(async (tx) => {
            const sql = "/* ; */ SELECT 'a;''b' AS name; -- ;";
            const result = reading
              ? await tx[operation](readStatement(sql))
              : await tx[operation](sql);
            expect(result).toEqual(
              operation === 'execute' ? undefined : [{ name: "a;'b" }],
            );
          });
        }),
    );

    test('contract: write must return rows from RETURNING and an empty array otherwise', () =>
      withTable(async (backend, table) => {
        await backend.transaction(async (tx) => {
          expect(
            await tx.write<Row>(`${insert(table)} RETURNING id, name`, [
              1,
              'first',
            ]),
          ).toEqual([{ id: 1, name: 'first' }]);
          expect(await tx.write(insert(table), [2, 'second'])).toEqual([]);
        });
        expect(
          await backend.transaction((tx) => tx.read<Row>(select(table))),
        ).toEqual([
          { id: 1, name: 'first' },
          { id: 2, name: 'second' },
        ]);
      }));

    test('contract: a successful callback must commit and return its original result', () =>
      withTable(async (backend, table, other) => {
        const value = { result: 'original callback result' };
        const result = await backend.transaction(async (tx) => {
          await tx.execute(insert(table), [1, 'committed']);
          await tx.execute(insert(other), [1, 'other entity']);
          return value;
        });
        expect(
          result,
          'contract: callback result must pass through unchanged',
        ).toBe(value);
        expect(
          await backend.transaction(async (tx) => [
            await tx.read<Row>(select(table)),
            await tx.read<Row>(select(other)),
          ]),
          'contract: a successful callback must commit writes to every entity before resolving',
        ).toEqual([
          [{ id: 1, name: 'committed' }],
          [{ id: 1, name: 'other entity' }],
        ]);
      }));

    test.skipIf(capabilities.transactions !== 'full')(
      'contract: a failed full transaction must roll back every write',
      () =>
        withTable(async (backend, table, other) => {
          const failure = new Error(
            'callback failed after writing two entities',
          );
          const error = await rejected(
            () =>
              backend.transaction(async (tx) => {
                await tx.execute(insert(table), [1, 'first']);
                await tx.execute(insert(table), [2, 'second']);
                await tx.execute(insert(other), [1, 'other entity']);
                throw failure;
              }),
            'a failed transaction must reject',
          );
          expect(
            error,
            'contract: the original callback Error must pass through unchanged',
          ).toBe(failure);
          expect(
            await backend.transaction(async (tx) => [
              await tx.read<Row>(select(table)),
              await tx.read<Row>(select(other)),
            ]),
            'contract: a failed full transaction must roll back writes to every entity',
          ).toEqual([[], []]);
        }),
    );

    test.each([
      ['Error', new Error('original failure')],
      ['object', Object.freeze({ failure: true })],
      ['NaN', Number.NaN],
      ['undefined', undefined],
    ] as const)(
      'contract: callback rejection must preserve the original thrown value (%s)',
      (_label, failure: unknown) =>
        withBackend(async (backend) => {
          const error = await rejected(
            () =>
              backend.transaction(async () => {
                throw failure;
              }),
            'a throwing callback must reject',
          );
          expect(
            error,
            'contract: the original callback rejection must pass through unchanged',
          ).toBe(failure);
          // Callback failure must not disable a healthy backend.
          await backend.transaction(async () => undefined);
        }),
    );

    test.each(['fulfilled', 'rejected'] as const)(
      'contract: a %s callback must expire its handle before earlier promise reactions',
      (outcome) =>
        withTable(async (backend, table) => {
          const failure = new Error('callback rejected');
          const attempts = deferred<PromiseSettledResult<unknown>[]>();
          const transaction = backend.transaction((tx) => {
            const completion =
              outcome === 'fulfilled'
                ? Promise.resolve(1)
                : Promise.reject(failure);
            const attempt = (): void => {
              // Invoke all four synchronously in this reaction, before the backend
              // resumes its await, even if the driver throws instead of rejecting.
              void Promise.allSettled([
                (async () => tx.read(select(table)))(),
                (async () => tx.query(select(table)))(),
                (async () => tx.write(insert(table), [1, 'late write']))(),
                (async () => tx.execute(insert(table), [2, 'late execute']))(),
              ]).then(attempts.resolve);
            };
            void completion.then(attempt, attempt);
            return completion;
          });
          if (outcome === 'fulfilled') expect(await transaction).toBe(1);
          else
            expect(
              await rejected(() => transaction, 'the callback must reject'),
            ).toBe(failure);
          const results = await bounded(
            attempts.promise,
            'the earlier reaction must settle',
          );
          expect(results.map((result) => result.status)).toEqual([
            'rejected',
            'rejected',
            'rejected',
            'rejected',
          ]);
          expect(
            await backend.transaction((tx) => tx.read(select(table))),
          ).toEqual([]);
        }),
    );

    test.each(['commit', 'rollback'] as const)(
      'contract: a %s handle must reject reads and writes without side effects',
      (outcome) =>
        withTable(async (backend, table) => {
          const saved = deferred<StorageTransaction>();
          const failure = new Error('first callback failed');
          const first = backend.transaction(async (tx) => {
            saved.resolve(tx);
            if (outcome === 'rollback') {
              throw failure;
            }
          });
          if (outcome === 'rollback') {
            expect(
              await rejected(() => first, 'a throwing callback must reject'),
              'contract: the original callback Error must pass through unchanged',
            ).toBe(failure);
          } else {
            await first;
          }
          const stale = await bounded(
            saved.promise,
            'the callback must receive a transaction handle',
          );
          const attempt = async (): Promise<void> => {
            await rejected(
              () => stale.execute(insert(table), [2, 'stale']),
              'transaction handle must reject after callback settles (execute)',
            );
            await rejected(
              () => stale.write(insert(table), [3, 'stale write']),
              'transaction handle must reject after callback settles (write)',
            );
            await rejected(
              () => stale.read(select(table)),
              'transaction handle must reject after callback settles (read)',
            );
            await rejected(
              () => stale.query(select(table)),
              'transaction handle must reject after callback settles (query)',
            );
          };
          await attempt();
          await backend.transaction(async (tx) => {
            await tx.execute(insert(table), [1, 'current']);
            await attempt();
            expect(
              await tx.read<Row>(select(table)),
              'contract: a stale handle must not affect a later transaction',
            ).toEqual([{ id: 1, name: 'current' }]);
          });
          expect(
            await backend.transaction((tx) => tx.read<Row>(select(table))),
            'contract: stale handle writes must have no committed side effects',
          ).toEqual([{ id: 1, name: 'current' }]);
        }),
    );

    test.skipIf(!capabilities.uniqueConstraint).each([
      ['write', 'primary key', [1, 'duplicate']],
      ['execute', 'primary key', [1, 'duplicate']],
      ['write', 'UNIQUE constraint', [2, 'kept']],
      ['execute', 'UNIQUE constraint', [2, 'kept']],
    ] as const)(
      'contract: %s must propagate a %s violation as the original driver error',
      (operation, _constraint, conflicting) =>
        withTable(async (backend, table) => {
          await backend.transaction((tx) =>
            tx.execute(insert(table), [1, 'kept']),
          );
          let original: unknown;
          const error = await rejected(
            () =>
              backend.transaction(async (tx) => {
                try {
                  await tx[operation](insert(table), conflicting);
                } catch (failure) {
                  original = failure;
                  throw failure;
                }
              }),
            'a unique constraint violation must reject',
          );
          expect(
            error,
            'contract: a driver error must not be replaced during rollback',
          ).toBe(original);
          expect(
            options.isUniqueViolation(error),
            'contract: a unique violation must retain the native driver error, not a business code',
          ).toBe(true);
          expect(
            await backend.transaction((tx) => tx.read<Row>(select(table))),
            'contract: a unique violation must keep the existing row and not add the conflicting one',
          ).toEqual([{ id: 1, name: 'kept' }]);
        }),
    );

    test(`contract: ${capabilities.concurrency} concurrency must match its declaration`, () =>
      withTable(async (backend, table, _other, signal) => {
        const release = gate(signal);
        const started = [deferred<void>(), deferred<void>()];
        const events: string[] = [];
        let active = 0;
        let maximum = 0;
        const running = started.map((entered, index) =>
          backend.transaction(async (tx) => {
            active++;
            maximum = Math.max(maximum, active);
            events.push(`${index}:start`);
            entered.resolve();
            try {
              await release.wait();
              await tx.execute(insert(table), [index, `concurrent ${index}`]);
              events.push(`${index}:end`);
            } finally {
              active--;
            }
          }),
        );
        const settled = Promise.allSettled(running);
        try {
          if (capabilities.concurrency === 'single') {
            await bounded(
              started[0].promise,
              'the first single transaction must start',
            );
            await tick();
            expect(
              events,
              'contract: single transactions must not interleave while a callback awaits',
            ).toEqual(['0:start']);
          } else {
            await bounded(
              Promise.all(started.map((entered) => entered.promise)),
              'pooled transactions must start in parallel',
            );
            expect(maximum, 'contract: pooled transactions must overlap').toBe(
              2,
            );
          }
          release.resolve();
          await Promise.all(running);
          if (capabilities.concurrency === 'single') {
            expect(
              maximum,
              'contract: single must run at most one transaction at a time',
            ).toBe(1);
            expect(
              events,
              'contract: single transactions must complete in admission order',
            ).toEqual(['0:start', '0:end', '1:start', '1:end']);
          }
          expect(
            await backend.transaction((tx) => tx.read<Row>(select(table))),
            'contract: both concurrent transactions must retain their writes',
          ).toEqual([
            { id: 0, name: 'concurrent 0' },
            { id: 1, name: 'concurrent 1' },
          ]);
        } finally {
          release.resolve();
          await settled;
        }
      }));

    test.skipIf(capabilities.transactions !== 'full')(
      'contract: rollback must not erase a concurrently admitted transaction',
      () =>
        withTable(async (backend, table) => {
          const failure = new Error('rollback only this transaction');
          const failing = backend.transaction(async (tx) => {
            await tx.execute(insert(table), [1, 'rolled back']);
            throw failure;
          });
          const succeeding = backend.transaction((tx) =>
            tx.execute(insert(table), [2, 'committed']),
          );
          const outcomes = await Promise.allSettled([failing, succeeding]);
          expect(
            outcomes.map((outcome) => outcome.status),
            'contract: one rollback must not reject the other transaction',
          ).toEqual(['rejected', 'fulfilled']);
          expect(
            outcomes[0].status === 'rejected' ? outcomes[0].reason : undefined,
            'contract: the first write must succeed before the intended rollback',
          ).toBe(failure);
          expect(
            await backend.transaction((tx) => tx.read<Row>(select(table))),
            'contract: rollback must not erase another transaction write',
          ).toEqual([{ id: 2, name: 'committed' }]);
        }),
    );

    const verification = options.snapshotReadVerification;
    if (verification.kind === 'exclusive-writer') {
      test('contract: snapshotRead must exclude competing writes until the reader commits', async () => {
        expect(capabilities.snapshotRead).toBe(true);
        // Register cleanup as each resource opens, so even a failed second open
        // closes the first connection before removing the shared database.
        const opened: StorageBackend[] = [];
        await runCase(
          () => verification.create(),
          async (fixture) => {
            const reader = fixture.open();
            opened.push(reader);
            const writer = fixture.open();
            opened.push(writer);
            const table = 'snapshot_rows';
            const rows = (tx: StorageTransaction) =>
              tx.query<Row>(select(table));
            const write = () =>
              writer.transaction((tx) =>
                tx.execute(`UPDATE ${table} SET name = ${bind(1)}`, ['after']),
              );
            await writer.transaction(async (tx) => {
              await tx.execute(createTable(table));
              await tx.execute(insert(table), [1, 'before']);
            });
            await reader.transaction(async (tx) => {
              const first = await rows(tx);
              expect(first).toEqual([{ id: 1, name: 'before' }]);
              const conflict = await rejected(
                write,
                'a competing write must be refused',
              );
              expect(await rows(tx)).toEqual(first);
              expect(
                verification.isWriteConflict(conflict),
                'contract: the writer must report a lock conflict',
              ).toBe(true);
            });
            // The writer must commit once the reader releases its lock.
            await write();
            expect(await reader.transaction(rows)).toEqual([
              { id: 1, name: 'after' },
            ]);
          },
          () => opened.toReversed(),
        );
      });
    } else {
      test(`contract: repeated reads must ${capabilities.snapshotRead ? 'retain a consistent snapshot' : 'remain usable without assuming a snapshot'}`, () =>
        withTable(async (backend, table, _other, signal) => {
          await backend.transaction((tx) =>
            tx.execute(insert(table), [1, 'before']),
          );
          const before = [{ id: 1, name: 'before' }];
          const after = [{ id: 1, name: 'after' }];
          const read = deferred<void>();
          const resume = gate(signal);
          const reader = backend.transaction(async (tx) => {
            const first = await tx.read<Row>(select(table));
            read.resolve();
            expect(
              first,
              'contract: the initial read must see the committed row',
            ).toEqual(before);
            await resume.wait();
            const second = await tx.read<Row>(select(table));
            if (capabilities.snapshotRead) {
              expect(
                second,
                'contract: snapshotRead true must preserve repeated reads',
              ).toEqual(before);
            } else {
              expect(
                [before, after],
                'contract: the second read must see a valid version of the row',
              ).toContainEqual(second);
            }
          });
          const readerSettled = Promise.allSettled([reader]);
          let writer: Promise<void> | undefined;
          try {
            await bounded(read.promise, 'the first read must finish');
            writer = backend.transaction((tx) =>
              tx.execute(
                `UPDATE ${table} SET name = ${bind(1)} WHERE id = ${bind(2)}`,
                ['after', 1],
              ),
            );
            if (
              capabilities.snapshotRead ||
              capabilities.concurrency === 'pooled'
            ) {
              await writer;
            } else {
              await tick();
            }
            resume.resolve();
            await Promise.all([reader, writer]);
            expect(
              await backend.transaction((tx) => tx.read<Row>(select(table))),
              'contract: the intervening writer must eventually commit',
            ).toEqual(after);
          } finally {
            resume.resolve();
            await Promise.allSettled([readerSettled, writer]);
          }
        }));
    }

    test('contract: close must be idempotent and bounded', () =>
      withTable(async (backend, table) => {
        await backend.transaction((tx) => tx.query(select(table)));
        const first = backend.close();
        const second = backend.close();
        if (options.closeReturnsSamePromise) {
          expect(
            second,
            'contract: repeated close calls must share the declared Promise identity',
          ).toBe(first);
        }
        await withDeadline(
          Promise.all([first, second]),
          closeTimeoutMs,
          'contract: close() must settle within its declared test budget',
        );
        const third = backend.close();
        if (options.closeReturnsSamePromise) {
          expect(
            third,
            'contract: close after completion must retain the declared Promise identity',
          ).toBe(first);
        }
        await withDeadline(
          third,
          closeTimeoutMs,
          'contract: repeated close must remain safe and bounded',
        );
      }));

    test(`contract: closing must reject new work and ${options.closing}`, () =>
      withTable(async (backend, table, _other, signal) => {
        const entered = deferred<StorageTransaction>();
        const release = gate(signal);
        const queuedEntered = deferred<void>();
        const releaseQueued = gate(signal);
        const running = backend.transaction(async (tx) => {
          entered.resolve(tx);
          await release.wait();
        });
        const settled = Promise.allSettled([running]);
        let admitted: Promise<Row[]> | undefined;
        let closing: Promise<void> | undefined;
        try {
          const tx = await bounded(
            entered.promise,
            'a transaction must start before closing',
          );
          const events: string[] = [];
          const record = (event: string) => () => {
            events.push(event);
          };
          if (options.closing === 'drain-admitted') {
            void running.then(record('running'), record('running failed'));
            admitted = backend.transaction(async (queued) => {
              queuedEntered.resolve();
              await releaseQueued.wait();
              await queued.execute(insert(table), [3, 'admitted']);
              return queued.read<Row>(select(table));
            });
            void admitted.then(record('admitted'), record('admitted failed'));
          }
          closing = backend.close();
          void closing.then(record('closed'), record('close failed'));
          const expectEntrancesRejected = async (): Promise<void> => {
            await rejected(
              () => backend.capabilities(),
              'capabilities must reject during and after close',
            );
            let invoked = false;
            await rejected(
              () =>
                backend.transaction(async (fresh) => {
                  invoked = true;
                  await fresh.execute(insert(table), [99, 'forbidden']);
                }),
              'new transactions must reject during and after close',
            );
            expect(
              invoked,
              'contract: close must reject new work before its callback can write',
            ).toBe(false);
          };
          await expectEntrancesRejected();
          const attempts = await Promise.allSettled([
            Promise.resolve().then(() =>
              tx.execute(insert(table), [1, 'active']),
            ),
            Promise.resolve().then(() => tx.query<Row>(select(table))),
            Promise.resolve().then(() => tx.read<Row>(select(table))),
            Promise.resolve().then(() =>
              tx.write(insert(table), [2, 'active write']),
            ),
          ]);
          const status =
            options.closing === 'drain-admitted' ? 'fulfilled' : 'rejected';
          expect(
            attempts.map((attempt) => attempt.status),
            'contract: acquired handles must follow the declared closing policy',
          ).toEqual([status, status, status, status]);
          if (options.closing === 'drain-admitted') {
            for (const read of [attempts[1], attempts[2]]) {
              expect(
                read.status === 'fulfilled' ? read.value : undefined,
                'contract: admitted reads must observe executed writes during close',
              ).toEqual([{ id: 1, name: 'active' }]);
            }
            await tick();
            expect(
              events,
              'contract: draining close must wait for admitted callbacks',
            ).toEqual([]);
          }
          release.resolve();
          if (admitted) {
            await bounded(
              Promise.all([running, queuedEntered.promise]),
              'the active transaction must commit and the queue must start',
            );
            await tick();
            expect(
              events,
              'contract: close must still wait for the queued callback',
            ).toEqual(['running']);
            releaseQueued.resolve();
          }
          await withDeadline(
            closing,
            closeTimeoutMs,
            'contract: the original close must settle',
          );
          if (admitted) {
            expect(
              events,
              'contract: close must follow both successful transactions',
            ).toEqual(['running', 'admitted', 'closed']);
          }
          await expectEntrancesRejected();
          await rejected(
            () => tx.execute(insert(table), [4, 'after close']),
            'closed transaction handles must reject writes',
          );
          await rejected(
            () => tx.query(select(table)),
            'closed transaction handles must reject reads',
          );
          if (options.closing === 'drain-admitted') {
            if (!admitted) {
              throw new Error('contract: an admitted transaction must exist');
            }
            expect(
              await admitted,
              'contract: close must drain admitted writes without admitting new writes',
            ).toEqual([
              { id: 1, name: 'active' },
              { id: 2, name: 'active write' },
              { id: 3, name: 'admitted' },
            ]);
          }
        } finally {
          release.resolve();
          releaseQueued.resolve();
          await Promise.allSettled([settled, admitted, closing]);
        }
      }));
  });
}
