import { SQLiteError } from 'bun:sqlite';

import type { StorageBackend } from 'mud-framework-core';
import {
  storageBackendContract,
  tempDatabase,
} from 'mud-framework-test-support';

import { SqliteBackend } from '../../src/sqlite-backend.ts';

/** Run the same contract against SQLite and the deliberately faulty wrappers. */
export function sqliteContract(
  name: string,
  wrap: (backend: StorageBackend) => StorageBackend = (backend) => backend,
): void {
  storageBackendContract(
    name,
    () => ({ backend: wrap(SqliteBackend.open()) }),
    {
      capabilities: {
        transactions: 'full',
        concurrency: 'single',
        snapshotRead: true,
        uniqueConstraint: true,
        maxTransactionDurationMs: Number.POSITIVE_INFINITY,
      },
      placeholder: () => '?',
      closing: 'drain-admitted',
      closeReturnsSamePromise: true,
      snapshotReadVerification: {
        kind: 'exclusive-writer',
        create() {
          // A second transaction on the same backend would queue behind the reader.
          // Use two connections to the same file and fail immediately on contention.
          const database = tempDatabase({ prefix: 'mud-sqlite-snapshot-' });
          return {
            open: () =>
              wrap(
                SqliteBackend.open({
                  filename: database.path,
                  busyTimeoutMs: 0,
                }),
              ),
            cleanup: () => database.remove(),
          };
        },
        isWriteConflict: (error) =>
          error instanceof SQLiteError && error.code === 'SQLITE_BUSY',
      },
      isUniqueViolation: (error) =>
        error instanceof SQLiteError &&
        error.code?.startsWith('SQLITE_CONSTRAINT') === true,
    },
  );
}
