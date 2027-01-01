import { SqliteBackend } from '@fokink/mud-storage-sqlite';

/**
 * Opens the players database and creates its schema. Keeping setup separate
 * from `server.ts` lets tests exercise the failure path in isolation.
 * `server.ts` starts the Server only when run directly.
 */
export async function openPlayersBackend(
  filename: string,
): Promise<SqliteBackend> {
  const backend = SqliteBackend.open({ filename });
  try {
    await backend.transaction(async (tx) => {
      await tx.execute(
        `CREATE TABLE IF NOT EXISTS players (
           name TEXT NOT NULL PRIMARY KEY,
           session_id TEXT NOT NULL,
           logged_in_at TEXT NOT NULL
         )`,
      );
    });
  } catch (error) {
    // The schema error is the diagnosis; a failed close must not replace it.
    await backend.close().catch(() => undefined);
    throw error;
  }
  return backend;
}
