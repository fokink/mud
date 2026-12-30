import { read } from 'mud-framework-core';
import type { StorageBackend } from 'mud-framework-core';
import { SqliteBackend } from 'mud-framework-storage-sqlite';

import { PostgresBackend } from '../../../packages/storage-postgres';

export const rows = read('SELECT id FROM work_entries ORDER BY id');

/** Each Server owns a private temporary table, including in parallel test runs. */
export async function openWorkEntries(
  backend: 'SQLite' | 'PostgreSQL',
): Promise<StorageBackend> {
  const url = process.env.MUD_TEST_POSTGRES_URL?.trim();
  if (backend === 'PostgreSQL' && !url)
    throw new Error('test PostgreSQL URL missing');
  const db =
    backend === 'SQLite'
      ? SqliteBackend.open()
      : PostgresBackend.open({ url, max: 1 });
  try {
    await db.transaction((tx) =>
      tx.execute('CREATE TEMP TABLE work_entries (id INTEGER PRIMARY KEY)'),
    );
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}
