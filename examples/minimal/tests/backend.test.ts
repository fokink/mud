import { expect, spyOn, test } from 'bun:test';

import { read } from '@fokink/mud-core';
import { SqliteBackend } from '@fokink/mud-storage-sqlite';
import { rejectionOf } from '@fokink/mud-test-support';

import { openPlayersBackend } from '../src/backend.ts';

test('creates the players table and returns the open backend', async () => {
  const backend = await openPlayersBackend(':memory:');
  try {
    const tables = await backend.transaction((tx) =>
      tx.query<{ name: string }>(
        read("SELECT name FROM sqlite_master WHERE type = 'table'"),
      ),
    );
    expect(tables.map((table) => table.name)).toEqual(['players']);
  } finally {
    await backend.close();
  }
});

test.each(['succeeds', 'fails'] as const)(
  'a schema failure closes the backend once and rethrows the original error when close %s',
  async (outcome) => {
    const schemaError = new Error('schema failed');
    // Dispose the spies first so cleanup always calls the real, idempotent close.
    await using opened = new AsyncDisposableStack();
    using transaction = spyOn(SqliteBackend.prototype, 'transaction');
    transaction.mockImplementation(function (this: SqliteBackend) {
      opened.defer(() => this.close());
      return Promise.reject(schemaError);
    });
    using close = spyOn(SqliteBackend.prototype, 'close');
    if (outcome === 'fails') close.mockRejectedValue(new Error('close failed'));

    expect(await rejectionOf(openPlayersBackend(':memory:'))).toBe(schemaError);
    expect(close).toHaveBeenCalledTimes(1);
  },
);
