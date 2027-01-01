import { describe, expect, test } from 'bun:test';

import { SqliteBackend } from '@fokink/mud-storage-sqlite';
import {
  isRecord,
  recordingLogger,
  tick,
  tempDatabase,
  withDeadline,
} from '@fokink/mud-test-support';

import { gameExtension } from '../../examples/game-slice/src/game.ts';
import {
  findPlayerByName,
  initializeWorld,
} from '../../examples/game-slice/src/world.ts';
import { requestOutcome } from '../../packages/core/src/server/request-runner.ts';
import { ServerStartup } from '../../packages/core/src/server/server-startup.ts';
import {
  received,
  requestMessage,
  startServer,
} from '../../packages/core/tests/support/server-process.ts';
import { REQUEST_TIMEOUT_MS } from './game-slice.helpers.ts';

describe('game slice move replay', () => {
  test('replays the same events in the same order for fixed membership and addresses only the current members after a logout', async () => {
    const database = tempDatabase({ prefix: 'mud-game-slice-replay-' });
    const backend = SqliteBackend.open({ filename: database.path });
    let harness: ReturnType<typeof startServer> | undefined;
    try {
      await initializeWorld(backend);
      let reply: (() => void) | undefined;
      const server = startServer({
        backend,
        extensions: [gameExtension()],
        onPortalMessage(raw) {
          if (isRecord(raw) && raw.type === 'result') {
            reply?.();
          }
        },
      });
      harness = server;
      await withDeadline(
        server.ready,
        REQUEST_TIMEOUT_MS,
        'game replay server did not confirm the grant',
      );

      async function command(
        requestId: string,
        attemptId: number,
        name: string,
        method: string,
        payload: unknown,
        replayCount = 0,
      ) {
        const answered = Promise.withResolvers<void>();
        reply = answered.resolve;
        const offset = server.messages.length;
        server.portal.send(
          requestMessage({
            requestId,
            attemptId,
            connectionId: `connection:${name}`,
            method,
            payload,
            replayCount,
            ...(method === 'game.login' ? {} : { sessionId: `player:${name}` }),
          }),
        );
        await withDeadline(
          answered.promise,
          REQUEST_TIMEOUT_MS,
          `${method} result`,
        );
        await tick();
        reply = undefined;
        const messages = received(server.messages.slice(offset));
        const outcome = messages.find((message) => message.type === 'result');
        expect(outcome).toMatchObject({ requestId, attemptId, ok: true });
        return {
          outcome,
          events: outcome?.ok === true ? (outcome.events ?? []) : [],
        };
      }

      // Insert in reverse name order to pin the existing ORDER BY, not row order.
      await command('login-beta', 1, 'beta', 'game.login', { name: 'beta' });
      await command('login-alpha', 2, 'alpha', 'game.login', { name: 'alpha' });
      await command('login-mover', 3, 'mover', 'game.login', { name: 'mover' });
      const payload = {
        player: 'mover',
        direction: 'north',
        from: 'square',
        to: 'market',
      };
      const first = await command('move-request', 4, 'mover', 'game.move', {
        direction: 'north',
      });
      expect(first.outcome).toMatchObject({
        result: { moved: true, room: { id: 'market' } },
      });
      expect(first.events).toEqual([
        {
          targets: [
            { kind: 'session', sessionId: 'player:alpha' },
            { kind: 'session', sessionId: 'player:beta' },
          ],
          event: 'room.left',
          payload,
        },
      ]);

      const sameMembers = await command(
        'move-request',
        4,
        'mover',
        'game.move',
        { direction: 'north' },
        1,
      );
      expect(sameMembers.outcome).toMatchObject({
        result: { moved: true, replayed: true, room: { id: 'market' } },
      });
      expect(sameMembers.events).toEqual(first.events);

      await command('logout-alpha', 5, 'alpha', 'game.logout', undefined);
      const fewerMembers = await command(
        'move-request',
        4,
        'mover',
        'game.move',
        { direction: 'north' },
        2,
      );
      expect(fewerMembers.outcome).toMatchObject({
        result: { moved: true, replayed: true, room: { id: 'market' } },
      });
      expect(fewerMembers.events).toEqual([
        {
          targets: [{ kind: 'session', sessionId: 'player:beta' }],
          event: 'room.left',
          payload,
        },
      ]);
    } finally {
      if (harness === undefined) {
        await backend.close();
      } else {
        await harness.stop();
      }
      database.remove();
    }
  });
});

async function startGame(resources: AsyncDisposableStack) {
  const db = SqliteBackend.open({ filename: ':memory:' });
  const startup = new ServerStartup({
    logger: recordingLogger().logger,
    onFailure: () => undefined,
    options: {
      createBackend: () => db,
      extensions: [gameExtension()],
      timeoutMs: REQUEST_TIMEOUT_MS,
    },
  });
  resources.defer(() => startup.resources.close(REQUEST_TIMEOUT_MS));
  const { runtime } = await startup.run();
  await initializeWorld(db);
  let id = 0;
  const call = (
    method: string,
    payload: unknown,
    sessionId?: string,
    connectionId = 'a',
  ) =>
    requestOutcome(runtime.dispatcher, {
      method,
      payload,
      connectionId,
      sessionId,
      requestId: String(++id),
      attemptId: id,
    });
  expect(await call('game.login', { name: 'alice' })).toMatchObject({
    ok: true,
    sessionChange: { type: 'bind', sessionId: 'player:alice' },
  });
  return { db, call, dispatcher: runtime.dispatcher };
}

test('replaying a committed logout with its old Session still returns a successful unbind', async () => {
  await using resources = new AsyncDisposableStack();
  const { db, dispatcher } = await startGame(resources);
  const request = {
    method: 'game.logout',
    payload: undefined,
    connectionId: 'a',
    sessionId: 'player:alice',
    requestId: 'logout',
  };
  const committed = await requestOutcome(dispatcher, {
    ...request,
    attemptId: 2,
  });
  expect(committed).toEqual({
    ok: true,
    result: { loggedOut: true },
    sessionChange: { type: 'unbind' },
  });
  expect(
    await db.transaction((tx) => findPlayerByName(tx, 'alice')),
  ).toMatchObject({ session_id: null, holder_connection_id: null });
  // The first result never reached Portal: replay with the original binding.
  expect(
    await requestOutcome(dispatcher, { ...request, attemptId: 3 }),
  ).toEqual(committed);
});

test('logging in as another player leaves only the new identity online', async () => {
  await using resources = new AsyncDisposableStack();
  const { db, call } = await startGame(resources);
  expect(
    await call('game.login', { name: 'bob' }, 'player:alice'),
  ).toMatchObject({
    ok: true,
    sessionChange: { type: 'bind', sessionId: 'player:bob' },
    result: { room: { you: 'bob', players: [] } },
  });
  expect(
    await db.transaction((tx) => findPlayerByName(tx, 'alice')),
  ).toMatchObject({ session_id: null, holder_connection_id: null });
  expect(await call('game.say', { text: 'alone' }, 'player:bob')).toEqual({
    ok: true,
    result: { said: true },
  });
});

test('a late identity change or logout cannot clear a takeover', async () => {
  await using resources = new AsyncDisposableStack();
  const { db, call } = await startGame(resources);
  expect(
    await call('game.login', { name: 'alice' }, undefined, 'b'),
  ).toMatchObject({ ok: true });
  expect(await call('game.logout', undefined, 'player:alice')).toEqual({
    ok: true,
    result: { loggedOut: false, superseded: true },
    sessionChange: { type: 'unbind' },
  });
  expect(
    await call('game.login', { name: 'bob' }, 'player:alice'),
  ).toMatchObject({ ok: true, result: { room: { players: ['alice'] } } });
  expect(
    await db.transaction((tx) => findPlayerByName(tx, 'alice')),
  ).toMatchObject({ session_id: 'player:alice', holder_connection_id: 'b' });
});

for (const count of [1024, 1025]) {
  test.each([
    { action: 'items', leaving: count },
    { action: 'move', leaving: count },
    { action: 'move', leaving: 512 },
  ])(
    `broadcasts $action to all ${count} other players ($leaving in the starting room)`,
    async ({ action, leaving }) => {
      await using resources = new AsyncDisposableStack();
      const { db, call } = await startGame(resources);
      await db.transaction((tx) =>
        tx.execute(
          `WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM ids WHERE n < ?)
           INSERT INTO players (name, room_id, session_id)
           SELECT printf('p%04d', n), CASE WHEN n <= ? THEN 'square' ELSE 'market' END,
             printf('player:p%04d', n) FROM ids`,
          [count, leaving],
        ),
      );
      const targets = Array.from({ length: count }, (_, i) => ({
        kind: 'session' as const,
        sessionId: `player:p${String(i + 1).padStart(4, '0')}`,
      }));
      if (action !== 'items') {
        const moved = await call(
          'game.move',
          { direction: 'north' },
          'player:alice',
        );
        expect(moved).toMatchObject({
          ok: true,
          result: { moved: true, room: { id: 'market' } },
        });
        if (!moved.ok) throw new Error(moved.error.code);
        const payload = {
          player: 'alice',
          direction: 'north',
          from: 'square',
          to: 'market',
        };
        const expected = [
          { event: 'room.left', targets: targets.slice(0, leaving), payload },
        ];
        if (leaving < count) {
          expected.push({
            event: 'room.entered',
            targets: targets.slice(leaving),
            payload,
          });
        }
        expect(moved.events).toHaveLength(expected.length);
        expect(moved.events).toEqual(expected);
        expect(
          await db.transaction((tx) => findPlayerByName(tx, 'alice')),
        ).toMatchObject({ room_id: 'market' });
        return;
      }
      const payload = {
        player: 'alice',
        room: 'square',
        item: { id: 'sword', name: 'rusty sword' },
      };
      const taken = await call('game.take', { item: 'sword' }, 'player:alice');
      expect(taken.ok).toBe(true);
      if (!taken.ok) throw new Error(taken.error.code);
      expect(taken.events).toHaveLength(1);
      expect(taken.events).toEqual([{ event: 'item.taken', targets, payload }]);
      const dropped = await call(
        'game.drop',
        { item: 'sword' },
        'player:alice',
      );
      expect(dropped).toEqual({
        ok: true,
        result: { item: payload.item, alreadyHere: false },
        events: [{ event: 'item.dropped', targets, payload }],
      });
    },
  );
}
