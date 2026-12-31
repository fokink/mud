import { expect, test } from 'bun:test';

import { read } from 'mud-framework-core';
import { SqliteBackend } from 'mud-framework-storage-sqlite';
import { tempDatabase } from 'mud-framework-test-support';

import { openVoteBackend } from '../backend.ts';

test('migrates old subscriptions as expired once, preserving totals and subsequent leases', async () => {
  await using resources = new AsyncDisposableStack();
  const database = tempDatabase({ prefix: 'mud-vote-migration-' });
  resources.defer(() => database.remove());
  const old = SqliteBackend.open({ filename: database.path });
  try {
    await old.transaction(async (tx) => {
      await tx.execute(
        'CREATE TABLE vote_subscribers (session_id TEXT PRIMARY KEY)',
      );
      await tx.execute("INSERT INTO vote_subscribers VALUES ('legacy')");
      await tx.execute(`CREATE TABLE vote_totals (
        singleton INTEGER PRIMARY KEY, count INTEGER NOT NULL, total INTEGER NOT NULL
      )`);
      await tx.execute('INSERT INTO vote_totals VALUES (1, 2, 8)');
    });
  } finally {
    await old.close();
  }

  const migrated = await openVoteBackend(database.path);
  const expires = Date.now() + 60_000;
  try {
    await migrated.transaction((tx) =>
      tx.execute(
        "INSERT INTO vote_subscribers (session_id, expires_at_ms) VALUES ('new', ?)",
        [expires],
      ),
    );
  } finally {
    await migrated.close();
  }
  const reopened = await openVoteBackend(database.path);
  resources.defer(() => reopened.close());
  await reopened.transaction(async (tx) => {
    expect(
      await tx.read(read('SELECT * FROM vote_subscribers ORDER BY session_id')),
    ).toEqual([
      { session_id: 'legacy', expires_at_ms: 0 },
      { session_id: 'new', expires_at_ms: expires },
    ]);
    expect(await tx.read(read('SELECT count, total FROM vote_totals'))).toEqual(
      [{ count: 2, total: 8 }],
    );
  });
});
