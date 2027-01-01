import { describe, expect, test } from 'bun:test';

import { SqliteBackend } from '@fokink/mud-storage-sqlite';
import { tempDatabase } from '@fokink/mud-test-support';

import {
  clearPlayerSessionIfHolder,
  findPlayerByName,
  initializeWorld,
  upsertPlayerLogin,
} from '../../examples/game-slice/src/world.ts';

describe('holder guard', () => {
  test('a stale connection cannot clear the new holder session', async () => {
    const database = tempDatabase({ prefix: 'mud-game-slice-holder-' });
    const backend = SqliteBackend.open({ filename: database.path });
    try {
      await initializeWorld(backend);
      // Deterministic version of the login/logout race: the second upsert is
      // the takeover, and the first connection's later cleanup must lose.
      await backend.transaction(async (tx) => {
        await upsertPlayerLogin(
          tx,
          'alice',
          'player:alice',
          'square',
          'connection-old',
        );
        await upsertPlayerLogin(
          tx,
          'alice',
          'player:alice',
          'square',
          'connection-new',
        );

        expect(
          await clearPlayerSessionIfHolder(tx, 'alice', 'connection-old'),
        ).toBe(false);
        const kept = await findPlayerByName(tx, 'alice');
        expect(kept?.session_id).toBe('player:alice');
        expect(kept?.holder_connection_id).toBe('connection-new');

        expect(
          await clearPlayerSessionIfHolder(tx, 'alice', 'connection-new'),
        ).toBe(true);
        const cleared = await findPlayerByName(tx, 'alice');
        expect(cleared?.session_id).toBeNull();
        expect(cleared?.holder_connection_id).toBeNull();
      });
    } finally {
      await backend.close();
      database.remove();
    }
  });
});
