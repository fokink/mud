import { describe, expect, test } from 'bun:test';

import {
  isRecord,
  tick,
  tempDatabase,
  withDeadline,
} from '@fokink/mud-test-support';

import { greetingFrom } from '../../examples/game-slice/src/demo.ts';
import {
  CLOSE_CONFIRM_WINDOW_MS,
  DEMO_EXIT_TIMEOUT_MS,
  FAILED_DEMO_EXIT_TIMEOUT_MS,
  FORCE_EXIT_TIMEOUT_MS,
  emit,
  withDemo,
} from './game-slice.helpers.ts';
import {
  cleanupPortalBudgetMs,
  startPortal,
  startPortalBudgetMs,
  stopBudgetMs,
} from './support/game-slice-harness.ts';
import type { RunningPortal } from './support/game-slice-harness.ts';
import { realProcessTestTimeout } from './support/two-process-harness.ts';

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
