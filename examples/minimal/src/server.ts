import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { read, runServerProcess } from '@fokink/mud-core';
import type { Extension } from '@fokink/mud-core';
import type { SqliteBackend } from '@fokink/mud-storage-sqlite';

import { openPlayersBackend } from './backend.ts';

// Resolved from this module, not the working directory: `bun run` from the
// repository root must still put the database under `examples/minimal/data/`.
const DATA_DIRECTORY = fileURLToPath(new URL('../data/', import.meta.url));
const DATABASE_PATH = join(DATA_DIRECTORY, 'world.sqlite');
const PLAYER_SESSION_PREFIX = 'player:';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readPlayerName(payload: unknown): string {
  const name = isRecord(payload) ? payload.name : undefined;
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('player.login requires a non-empty string payload.name');
  }
  return name.trim();
}

/**
 * The whole business example. It demonstrates assembly and the access gate,
 * not authentication: any non-empty name logs in, and nothing
 * checks a password or a role.
 */
export function playersExtension(): Extension {
  return {
    name: 'players',
    requires: { transactions: 'full', uniqueConstraint: true },
    register: (registrar) => {
      registrar.register(
        'player.login',
        async (ctx, payload) => {
          const name = readPlayerName(payload);
          // One row per name means one Session per name. Binding the same id
          // moves Portal's route to the new connection on successful login.
          const sessionId = `${PLAYER_SESSION_PREFIX}${name}`;
          ctx.bindSession(sessionId);
          await ctx.storage.execute(
            `INSERT INTO players (name, session_id, logged_in_at)
             VALUES (?, ?, ?)
             ON CONFLICT(name) DO UPDATE SET
               session_id = excluded.session_id,
               logged_in_at = excluded.logged_in_at`,
            [name, sessionId, new Date().toISOString()],
          );
          return { player: name, sessionId };
        },
        { access: 'public', mayChangeSession: true },
      );

      // Default access is `session`: without a bound Session this is rejected
      // before the handler runs.
      registrar.register('player.whoami', async (ctx) => {
        const sessionId = ctx.sessionId ?? '';
        // Keep the stable Session id and player primary key together. Older
        // databases may contain a row whose legacy Session id happens to be
        // the same as this name-derived id; selecting by Session alone would
        // bind `whoami` to that unrelated row.
        const rows = await ctx.storage.query<{ name: string }>(
          read('SELECT name FROM players WHERE session_id = ? AND name = ?'),
          [
            sessionId,
            sessionId.startsWith(PLAYER_SESSION_PREFIX)
              ? sessionId.slice(PLAYER_SESSION_PREFIX.length)
              : '',
          ],
        );
        const player = rows[0]?.name;
        if (player === undefined) {
          throw new Error('bound Session has no player');
        }
        return { sessionId, player };
      });

      registrar.register(
        'player.logout',
        (ctx) => {
          // Removing the route is a Session change, so it needs both a Session
          // to end and the explicit permission below.
          ctx.unbindSession();
          return Promise.resolve({ loggedOut: true });
        },
        { access: 'session', mayChangeSession: true },
      );
    },
  };
}

async function openBackend(): Promise<SqliteBackend> {
  // Runs after `activate` and before `ready`, so no business
  // request can arrive before the directory and schema exist.
  mkdirSync(DATA_DIRECTORY, { recursive: true });
  return openPlayersBackend(DATABASE_PATH);
}

if (import.meta.main) {
  try {
    await runServerProcess({
      createBackend: openBackend,
      extensions: [playersExtension()],
      timeoutMs: 5000,
    });
  } catch (error) {
    // A non-zero exit is what process management and the Portal use to tell an
    // abnormal stop from the orderly shutdown path.
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`server stopped abnormally: ${message}\n`);
    process.exitCode = 1;
  }
}
