import { afterAll } from 'bun:test';

import { read } from '@fokink/mud-core';
import type { StorageBackend, StorageTransaction } from '@fokink/mud-core';
import {
  deferred,
  sleep,
  storageBackendContract,
  withDeadline,
} from '@fokink/mud-test-support';

import { SqliteBackend } from '../../src/sqlite-backend.ts';

// Each child runs only the case named by the parent. Use real SQL for the
// rows, but allow a writer inside the read callback to model both snapshots.
const fault = process.env.MUD_STORAGE_CONTRACT_DEFECT ?? '';
const timed = [
  'late factory',
  'blocking factory',
  'slow operations',
  'needs close',
  'setup needs close',
].includes(fault);
const snapshotRead = fault === 'wrong snapshot' || fault === 'snapshot changed';
const disposed = deferred<void>();
const capabilities = {
  transactions: 'full',
  concurrency: 'pooled',
  snapshotRead,
  uniqueConstraint: true,
  maxTransactionDurationMs: Number.POSITIVE_INFINITY,
} as const;

storageBackendContract(
  'Probe',
  async () => {
    if (fault === 'late factory') await sleep(120);
    if (fault === 'blocking factory') Bun.sleepSync(60);
    const database = SqliteBackend.open();
    let active: StorageTransaction | undefined;
    let reads = 0;
    let calls = 0;
    const stopped = deferred<void>();
    const backend: StorageBackend = {
      capabilities: () => capabilities,
      async transaction<T>(fn: (tx: StorageTransaction) => Promise<T>) {
        calls++;
        if (fault === 'three failures') throw new Error('body failure');
        if (fault === 'slow operations') await sleep(24);
        if (
          (fault === 'needs close' && calls === 2) ||
          (fault === 'setup needs close' && calls === 1)
        ) {
          await withDeadline(
            stopped.promise,
            300,
            'close must interrupt pending work',
          );
          // Closing initiates cancellation; the caller settles on a later turn.
          await sleep(5);
          process.stdout.write('driver stopped\n');
          throw new Error('driver interrupted');
        }
        if (active) return fn(active);
        return database.transaction(async (tx) => {
          active = tx;
          try {
            return await fn({
              ...tx,
              read: (sql, params) => {
                reads++;
                const wrong =
                  (fault === 'wrong snapshot' && reads <= 2) ||
                  (fault === 'wrong first' && reads === 1) ||
                  (fault === 'wrong second' && reads === 2);
                const stable = fault === 'stable view' && reads === 2;
                if (wrong || stable) {
                  return tx.read(read('SELECT 1 AS id, ? AS name'), [
                    wrong ? 'wrong' : 'before',
                  ]);
                }
                return tx.read(sql, params);
              },
            });
          } finally {
            active = undefined;
          }
        });
      },
      async close() {
        stopped.resolve();
        await database.close();
        process.stdout.write('backend closed\n');
        if (fault === 'three failures') throw new Error('close failure');
      },
    };
    return {
      backend,
      cleanup: async () => {
        process.stdout.write('fixture cleaned\n');
        disposed.resolve();
        if (fault === 'three failures') throw new Error('cleanup failure');
      },
    };
  },
  {
    capabilities,
    closing: 'reject-handles',
    closeReturnsSamePromise: false,
    placeholder: () => '?',
    snapshotReadVerification: { kind: 'concurrent-writer' },
    isUniqueViolation: () => false,
    operationTimeoutMs: timed ? 40 : undefined,
  },
);

afterAll(() =>
  withDeadline(disposed.promise, 500, 'a late fixture must still be disposed'),
);
