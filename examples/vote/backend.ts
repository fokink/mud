import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import type { StorageBackend, StorageTransaction } from 'mud-framework-core';
import { SqliteBackend } from 'mud-framework-storage-sqlite';

/** The tables are deliberately the whole state of this example. */
export async function openVoteBackend(
  databasePath: string,
): Promise<SqliteBackend> {
  mkdirSync(dirname(databasePath), { recursive: true });
  const backend = SqliteBackend.open({ filename: databasePath });
  try {
    await initializeVoteSchema(backend);
  } catch (error) {
    await backend.close().catch(() => undefined);
    throw error;
  }
  return backend;
}

async function initializeVoteSchema(backend: StorageBackend): Promise<void> {
  await backend.transaction(async (tx) => {
    await createSchema(tx);
    await tx.execute(
      `INSERT INTO vote_totals (singleton, count, total)
       VALUES (1, 0, 0)
       ON CONFLICT(singleton) DO NOTHING`,
    );
  });
}

async function createSchema(tx: StorageTransaction): Promise<void> {
  await tx.execute(
    `CREATE TABLE IF NOT EXISTS vote_subscribers (
       session_id TEXT PRIMARY KEY
     )`,
  );
  await tx.execute(
    `CREATE TABLE IF NOT EXISTS vote_totals (
       singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
       count INTEGER NOT NULL,
       total INTEGER NOT NULL
     )`,
  );
}
