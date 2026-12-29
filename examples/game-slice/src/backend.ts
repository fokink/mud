import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SqliteBackend } from 'mud-framework-storage-sqlite';

import { initializeWorld } from './world.ts';

const DEFAULT_DATA_DIRECTORY = fileURLToPath(
  new URL('../data/', import.meta.url),
);

/**
 * Only the Server opens the database, after `activate` and before `ready`.
 * The example and its instrumented benchmark entry must seed the same world.
 */
export async function openGameBackend(): Promise<SqliteBackend> {
  const override = process.env.GAME_SLICE_DATA_DIR;
  const directory =
    override !== undefined && override.length > 0
      ? override
      : DEFAULT_DATA_DIRECTORY;
  mkdirSync(directory, { recursive: true });
  const backend = SqliteBackend.open({
    filename: join(directory, 'game.sqlite'),
  });
  try {
    await initializeWorld(backend);
  } catch (error) {
    await backend.close().catch(() => undefined);
    throw error;
  }
  return backend;
}
