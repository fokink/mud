import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { read } from 'mud-framework-core';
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
       session_id TEXT PRIMARY KEY,
       expires_at_ms INTEGER NOT NULL DEFAULT 0
     )`,
  );
  // A pre-lease row carries no evidence of a recent join. Expire it rather
  // than renewing every historical connection on the first upgrade.
  const lease = await tx.read(
    read(
      "SELECT 1 FROM pragma_table_info('vote_subscribers') WHERE name = 'expires_at_ms'",
    ),
  );
  if (lease.length === 0) {
    await tx.execute(
      'ALTER TABLE vote_subscribers ADD COLUMN expires_at_ms INTEGER NOT NULL DEFAULT 0',
    );
  }
  await tx.execute(
    'CREATE INDEX IF NOT EXISTS vote_subscribers_expiry ON vote_subscribers (expires_at_ms)',
  );
  await tx.execute(
    `CREATE TABLE IF NOT EXISTS vote_totals (
       singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
       count INTEGER NOT NULL,
       total INTEGER NOT NULL
     )`,
  );
}
