import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { SqliteBackend } from '@fokink/mud-storage-sqlite';
import {
  isRecord,
  recordingLogger,
  tick,
  tempDatabase,
  withDeadline,
} from '@fokink/mud-test-support';

import {
  CLOSE_WAIT_MS,
  GameClient,
  GameClientError,
} from '../../examples/game-slice/src/client-lib.ts';
import { greetingFrom } from '../../examples/game-slice/src/demo.ts';
import { gameExtension } from '../../examples/game-slice/src/game.ts';
import {
  clearPlayerSessionIfHolder,
  findPlayerByName,
  initializeWorld,
  upsertPlayerLogin,
} from '../../examples/game-slice/src/world.ts';
import type {
  ItemView,
  RoomSnapshot,
} from '../../examples/game-slice/src/world.ts';
import { requestOutcome } from '../../packages/core/src/server/request-runner.ts';
import { ServerStartup } from '../../packages/core/src/server/server-startup.ts';
import {
  received,
  requestMessage,
  startServer,
} from '../../packages/core/tests/support/server-process.ts';
import {
  cleanupPortalBudgetMs,
  FORCE_EXIT_TIMEOUT_MS,
  startPortal,
  startPortalBudgetMs,
  stopBudgetMs,
} from './support/game-slice-harness.ts';
import type { RunningPortal } from './support/game-slice-harness.ts';
import { realProcessTestTimeout } from './support/two-process-harness.ts';

const DEMO_ENTRY = join(
  import.meta.dir,
  '..',
  '..',
  'examples',
  'game-slice',
  'src',
  'demo.ts',
);
const REQUEST_TIMEOUT_MS = 5000;
const EVENT_TIMEOUT_MS = 5000;
const DEMO_EXIT_TIMEOUT_MS = 20_000;
const CLOSE_CONFIRM_WINDOW_MS = 1000;
const FAILED_DEMO_EXIT_TIMEOUT_MS = 2000;

interface LoginResult {
  readonly sessionId: string;
  readonly room: RoomSnapshot;
}

interface MoveResult {
  readonly moved: boolean;
  readonly replayed?: boolean;
  readonly room: RoomSnapshot;
}

interface TakeResult {
  readonly item: ItemView;
  readonly alreadyOwned: boolean;
}

interface InventoryResult {
  readonly items: ItemView[];
}

function emit(
  to: Bun.ServerWebSocket | undefined,
  event: string,
  payload: unknown,
): void {
  to?.send(
    JSON.stringify({ kind: 'event', eventId: `${event}:0`, event, payload }),
  );
}

interface DemoRun {
  readonly exited: Promise<number>;
  readonly stdout: Promise<string>;
  readonly stderr: Promise<string>;
}

/** Runs the demo against `url`; the child is reaped whatever `use` does. */
async function withDemo(
  url: string,
  use: (demo: DemoRun) => Promise<void>,
): Promise<void> {
  const child = Bun.spawn({
    cmd: [process.execPath, 'run', DEMO_ENTRY],
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, GAME_SLICE_URL: url },
  });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  try {
    await use({ exited: child.exited, stdout, stderr });
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
    await withDeadline(child.exited, FORCE_EXIT_TIMEOUT_MS, 'demo exit');
    await Promise.all([stdout, stderr]);
  }
}

describe('game slice over a real Portal and Server', () => {
  test(
    'delivers room events and restores room and inventory after takeover',
    async () => {
      const database = tempDatabase({ prefix: 'mud-game-slice-' });
      const clients: GameClient[] = [];
      let portal: RunningPortal | undefined;
      let failure: unknown;
      try {
        portal = await startPortal(database.directory, {
          remove: () => database.remove(),
        });
        expect(portal.serverPids.length).toBeGreaterThan(0);

        const alice = await GameClient.connect({
          url: portal.url,
          timeoutMs: REQUEST_TIMEOUT_MS,
        });
        clients.push(alice);
        const bob = await GameClient.connect({
          url: portal.url,
          timeoutMs: REQUEST_TIMEOUT_MS,
        });
        clients.push(bob);

        const aliceLogin = await alice.call<LoginResult>('game.login', {
          name: 'alice',
        });
        expect(aliceLogin.sessionId).toBe('player:alice');
        expect(aliceLogin.room).toMatchObject({ id: 'square', you: 'alice' });

        const bobLogin = await bob.call<LoginResult>('game.login', {
          name: 'bob',
        });
        expect(bobLogin.room.id).toBe('square');

        // Same room: Alice's say reaches Bob as an event, not a response.
        const bobSawSay = bob.nextEvent(
          (event) => event.event === 'room.say',
          EVENT_TIMEOUT_MS,
        );
        const said = await alice.call('game.say', { text: 'hello bob' });
        expect(said).toEqual({ said: true });
        const sayEvent = await withDeadline(
          bobSawSay,
          EVENT_TIMEOUT_MS,
          'room.say event at bob',
        );
        expect(sayEvent.payload).toEqual({ from: 'alice', text: 'hello bob' });
        expect(sayEvent.eventId).toMatch(/:\d+$/);

        // Alice leaves the square: Bob, still there, receives room.left.
        const bobSawLeft = bob.nextEvent(
          (event) => event.event === 'room.left',
          EVENT_TIMEOUT_MS,
        );
        const aliceMoved = await alice.call<MoveResult>('game.move', {
          direction: 'north',
        });
        expect(aliceMoved.moved).toBe(true);
        expect(aliceMoved.room.id).toBe('market');
        const leftEvent = await withDeadline(
          bobSawLeft,
          EVENT_TIMEOUT_MS,
          'room.left event at bob',
        );
        expect(leftEvent.payload).toEqual({
          player: 'alice',
          direction: 'north',
          from: 'square',
          to: 'market',
        });

        // Bob follows her: Alice, already in the market, receives room.entered.
        const aliceSawEnter = alice.nextEvent(
          (event) => event.event === 'room.entered',
          EVENT_TIMEOUT_MS,
        );
        const bobMoved = await bob.call<MoveResult>('game.move', {
          direction: 'north',
        });
        expect(bobMoved.room.id).toBe('market');
        const enteredEvent = await withDeadline(
          aliceSawEnter,
          EVENT_TIMEOUT_MS,
          'room.entered event at alice',
        );
        expect(enteredEvent.payload).toMatchObject({
          player: 'bob',
          from: 'square',
          to: 'market',
        });

        // Persisted state: the bread moves from the market floor to Alice.
        const taken = await alice.call<TakeResult>('game.take', {
          item: 'bread',
        });
        expect(taken.item).toEqual({ id: 'bread', name: 'loaf of bread' });
        expect(taken.alreadyOwned).toBe(false);
        const inventory = await alice.call<InventoryResult>('game.inventory');
        expect(inventory.items.map((item) => item.id)).toContain('bread');

        // Same-name login on a new connection: takeover plus persistence. The
        // new connection sees the room and inventory committed by the old one.
        const aliceAgain = await GameClient.connect({
          url: portal.url,
          timeoutMs: REQUEST_TIMEOUT_MS,
        });
        clients.push(aliceAgain);
        const relogin = await aliceAgain.call<LoginResult>('game.login', {
          name: 'alice',
        });
        expect(relogin.sessionId).toBe('player:alice');
        expect(relogin.room.id).toBe('market');
        const inventoryAgain =
          await aliceAgain.call<InventoryResult>('game.inventory');
        expect(inventoryAgain.items.map((item) => item.id)).toContain('bread');

        // The old connection no longer holds the Session: a session
        // Handler is refused before it executes.
        const stale = await alice.call('game.look').then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(stale).toBeInstanceOf(GameClientError);
        if (stale instanceof GameClientError) {
          expect(stale.code).toBe('AUTH_REQUIRED');
        }

        // Its logout is refused by the same gate, and the new holder is intact.
        const staleLogout = await alice.call('game.logout').then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(staleLogout).toBeInstanceOf(GameClientError);
        if (staleLogout instanceof GameClientError) {
          expect(staleLogout.code).toBe('AUTH_REQUIRED');
        }
        const stillHeld = await aliceAgain.call<{ room: RoomSnapshot }>(
          'game.look',
        );
        expect(stillHeld.room.id).toBe('market');

        // The current holder's logout clears the online marker and succeeds.
        const logout = await aliceAgain.call<{
          loggedOut: boolean;
          superseded?: boolean;
        }>('game.logout');
        expect(logout).toEqual({ loggedOut: true });
        const afterLogout = await aliceAgain.call('game.look').then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(afterLogout).toBeInstanceOf(GameClientError);

        const exitCode = await portal.stop();
        expect(exitCode).toBe(0);
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        await Promise.allSettled(clients.map((client) => client.close()));
        await portal?.cleanup(failure);
      }
    },
    realProcessTestTimeout({
      waitsMs: [
        startPortalBudgetMs(),
        // Three connects and fourteen calls. Count each of the three client
        // close waits explicitly rather than absorbing them in the margin.
        17 * REQUEST_TIMEOUT_MS,
        3 * EVENT_TIMEOUT_MS,
        3 * CLOSE_WAIT_MS,
      ],
      // The body's stop() is memoised, so cleanup() spends it at most once.
      cleanupMs: stopBudgetMs() + cleanupPortalBudgetMs(),
    }),
  );
});

describe('game slice demo against a real Portal', () => {
  test(
    'passes again on the data a previous run left behind',
    async () => {
      const database = tempDatabase({ prefix: 'mud-game-slice-demo-' });
      let portal: RunningPortal | undefined;
      let failure: unknown;
      try {
        portal = await startPortal(database.directory, {
          remove: () => database.remove(),
        });
        for (const run of [1, 2]) {
          await withDemo(portal.url, async (demo) => {
            const exitCode = await withDeadline(
              demo.exited,
              DEMO_EXIT_TIMEOUT_MS,
              `demo run ${run} exit`,
            );
            expect({ run, exitCode, stderr: await demo.stderr }).toEqual({
              run,
              exitCode: 0,
              stderr: '',
            });
            expect(await demo.stdout).toContain(
              'demo: all assertions passed\n',
            );
          });
        }
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        await portal?.cleanup(failure);
      }
    },
    realProcessTestTimeout({
      // Two demo runs, each awaited to exit and then reaped.
      waitsMs: [
        startPortalBudgetMs(),
        2 * (DEMO_EXIT_TIMEOUT_MS + FORCE_EXIT_TIMEOUT_MS),
      ],
      cleanupMs: stopBudgetMs() + cleanupPortalBudgetMs(),
    }),
  );
});

test('demo greeting accepts v1 and v2 but not v3', () => {
  const matches = greetingFrom('alice');
  const accepts = (text: string): boolean =>
    matches({
      eventId: 'say:0',
      event: 'room.say',
      payload: { from: 'alice', text },
    });
  expect(accepts('[v3] hello bob')).toBe(false);
  expect(accepts('[v2] hello bob')).toBe(true);
  expect(accepts('hello bob')).toBe(true);
});

describe('game slice demo cleanup', () => {
  test.each([
    'second-connect',
    'game.login',
    'game.say',
    'game.move',
    'game.take',
    'game.inventory',
    'game.look',
  ] as const)(
    '%s failure closes acquired clients and reports only the primary error',
    async (failAt) => {
      const acquiredClients = failAt === 'second-connect' ? 1 : 2;
      let attempts = 0;
      // Login order: the demo logs Alice in first, then Bob.
      const players: { name: string; socket: Bun.ServerWebSocket }[] = [];
      const methods: string[] = [];
      const drops: { by: string | undefined; payload: unknown }[] = [];
      const closeInfo: { code: number; reason: string }[] = [];
      const closed =
        Promise.withResolvers<readonly { code: number; reason: string }[]>();
      const wrongGreetingChecked = Promise.withResolvers<void>();
      const bread = { id: 'bread', name: 'loaf of bread' };
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request, listener) {
          attempts += 1;
          if (attempts <= acquiredClients && listener.upgrade(request)) {
            return undefined;
          }
          return new Response('second connection refused', { status: 503 });
        },
        websocket: {
          message(socket, raw) {
            const frame: unknown = JSON.parse(String(raw));
            if (!isRecord(frame) || typeof frame.id !== 'string') {
              return;
            }
            const { id, method, payload } = frame;
            methods.push(String(method));
            const [alice, bob] = players;
            const answer = (result: unknown): void => {
              socket.send(JSON.stringify({ id, ok: true, result }));
            };
            if (method === failAt) {
              socket.send(
                JSON.stringify({
                  id,
                  ok: false,
                  error: {
                    code: 'DEMO_FAILURE',
                    message: `refused ${String(method)}`,
                  },
                }),
              );
            } else if (method === 'game.logout') {
              answer({});
            } else if (
              method === 'game.login' &&
              isRecord(payload) &&
              typeof payload.name === 'string'
            ) {
              players.push({ name: payload.name, socket });
              answer({
                sessionId: `player:${payload.name}`,
                room: { id: 'square' },
              });
            } else if (method === 'game.say' && isRecord(payload)) {
              answer({ said: true });
              if (failAt === 'game.look') {
                emit(bob?.socket, 'room.say', {
                  from: 'third',
                  text: payload.text,
                });
                emit(bob?.socket, 'room.say', {
                  from: alice?.name,
                  text: '[v3] hello bob',
                });
                // Check the client is still waiting after only unrelated and
                // wrong-version frames, then release the matching frame.
                void (async () => {
                  await tick();
                  if (methods.at(-1) !== 'game.say') {
                    wrongGreetingChecked.reject(
                      new Error('v3 greeting was accepted before v2 frame'),
                    );
                  } else {
                    wrongGreetingChecked.resolve();
                  }
                  emit(bob?.socket, 'room.say', {
                    from: alice?.name,
                    text: `[v2] ${String(payload.text)}`,
                  });
                })();
              } else {
                emit(bob?.socket, 'room.say', {
                  from: alice?.name,
                  text: payload.text,
                });
              }
            } else if (method === 'game.move' && isRecord(payload)) {
              const east = payload.direction === 'east';
              const mover = socket === alice?.socket ? alice : bob;
              const move = {
                player: mover?.name,
                direction: payload.direction,
                from: east ? 'market' : 'square',
                to: east ? 'smithy' : 'market',
              };
              answer({ moved: true, room: { id: move.to } });
              const target = mover === alice ? bob : alice;
              const event = mover === alice ? 'room.left' : 'room.entered';
              emit(target?.socket, event, { ...move, player: 'third' });
              emit(target?.socket, event, { ...move, to: 'tavern' });
              emit(target?.socket, event, move);
            } else if (method === 'game.take') {
              answer({ item: bread, alreadyOwned: false });
              emit(bob?.socket, 'item.taken', {
                player: 'third',
                item: bread,
                room: 'market',
              });
              emit(bob?.socket, 'item.taken', {
                player: alice?.name,
                item: bread,
                room: 'market',
              });
            } else if (method === 'game.inventory') {
              answer({ items: [bread] });
            } else if (method === 'game.drop') {
              drops.push({
                by: players.find((player) => player.socket === socket)?.name,
                payload,
              });
              answer({ item: bread, alreadyHere: false });
              emit(bob?.socket, 'item.dropped', {
                player: alice?.name,
                item: { id: 'sword' },
                room: 'market',
              });
              emit(bob?.socket, 'item.dropped', {
                player: alice?.name,
                item: bread,
                room: 'market',
              });
            } else {
              socket.send(
                JSON.stringify({
                  id,
                  ok: false,
                  error: { code: 'UNEXPECTED', message: String(method) },
                }),
              );
            }
          },
          close(_socket, code, reason) {
            closeInfo.push({ code, reason });
            if (closeInfo.length === acquiredClients) {
              closed.resolve(closeInfo);
            }
          },
        },
      });
      try {
        await withDemo(`ws://127.0.0.1:${server.port}/`, async (demo) => {
          if (failAt === 'game.look') {
            await withDeadline(
              wrongGreetingChecked.promise,
              CLOSE_CONFIRM_WINDOW_MS,
              'wrong greeting remains pending',
            );
          }
          const confirmedCloses = await withDeadline(
            closed.promise,
            CLOSE_CONFIRM_WINDOW_MS,
            'demo client close callbacks',
          );

          expect(confirmedCloses).toEqual(
            Array.from({ length: acquiredClients }, () => ({
              code: 1000,
              reason: 'client closed',
            })),
          );
          const beforeTake = [
            'game.login',
            'game.login',
            'game.say',
            'game.move',
            'game.move',
          ];
          const reached = {
            'second-connect': [],
            'game.login': ['game.login'],
            'game.say': ['game.login', 'game.login', 'game.say'],
            'game.move': ['game.login', 'game.login', 'game.say', 'game.move'],
            // From the take on, a failure puts the bread back before logout.
            'game.take': [...beforeTake, 'game.take', 'game.drop'],
            'game.look': [
              ...beforeTake,
              'game.take',
              'game.inventory',
              'game.drop',
              'game.move',
              'game.look',
            ],
            'game.inventory': [
              ...beforeTake,
              'game.take',
              'game.inventory',
              'game.drop',
            ],
          }[failAt];
          expect(methods).toEqual([
            ...reached,
            ...Array.from({ length: acquiredClients }, () => 'game.logout'),
          ]);
          expect(drops).toEqual(
            failAt === 'game.take' ||
              failAt === 'game.inventory' ||
              failAt === 'game.look'
              ? [{ by: players[0]?.name, payload: { item: 'bread' } }]
              : [],
          );
          expect(attempts).toBe(2);
          expect(
            await withDeadline(
              demo.exited,
              FAILED_DEMO_EXIT_TIMEOUT_MS,
              'failed demo exit',
            ),
          ).toBe(1);
          const primaryError =
            failAt === 'second-connect'
              ? `could not connect to ws://127.0.0.1:${server.port}/`
              : `refused ${failAt}`;
          const diagnostics = await demo.stderr;
          expect(diagnostics).toContain(`demo failed: ${primaryError}\n`);
          expect(diagnostics).toBe(`demo failed: ${primaryError}\n`);
        });
      } finally {
        await server.stop(true);
      }
    },
    realProcessTestTimeout({
      waitsMs: [CLOSE_CONFIRM_WINDOW_MS, FAILED_DEMO_EXIT_TIMEOUT_MS],
      // withDemo reaps the demo process whatever the body did.
      cleanupMs: FORCE_EXIT_TIMEOUT_MS,
    }),
  );
});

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
