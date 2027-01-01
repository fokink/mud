import { randomUUID } from 'node:crypto';

import { GameClient } from './client-lib.ts';
import type { GameEvent } from './client-lib.ts';
import { resolveUrl } from './client-url.ts';
import { V2_SAY_PREFIX } from './game.ts';
import type { RoomMoveEvent } from './game.ts';
import type { ItemView, RoomSnapshot } from './world.ts';

/**
 * Scripted two-player demo. It connects to an already running Portal, drives
 * two clients through the core slice (login, movement, room broadcast, item
 * pickup and drop) and fails with a non-zero exit code if any expectation
 * breaks. `GAME_SLICE_URL` or `PORTAL_PORT` selects the Portal; it does not
 * spawn one.
 *
 * Login keeps an existing player's room, so every run uses new player names to
 * start in the square. The bread is the one shared item the script moves; it
 * goes back to the market floor even when a later step fails.
 */
const EVENT_TIMEOUT_MS = 5000;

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

interface DropResult {
  readonly item: ItemView;
  readonly alreadyHere: boolean;
}

interface InventoryResult {
  readonly items: ItemView[];
}

function write(line: string): void {
  process.stdout.write(`${line}\n`);
}

function writeError(line: string): void {
  process.stderr.write(`${line}\n`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

// The demo shares its rooms with other players. Match the whole action before
// consuming the event, including when it arrived before the command response.
export function greetingFrom(player: string) {
  return ({ event, payload }: GameEvent): boolean => {
    if (
      event !== 'room.say' ||
      !isRecord(payload) ||
      payload.from !== player ||
      typeof payload.text !== 'string'
    ) {
      return false;
    }
    const text = payload.text.startsWith(V2_SAY_PREFIX)
      ? payload.text.slice(V2_SAY_PREFIX.length)
      : payload.text;
    return text === 'hello bob';
  };
}

function moveEvent(kind: 'room.left' | 'room.entered', move: RoomMoveEvent) {
  return ({ event, payload }: GameEvent): boolean =>
    event === kind &&
    isRecord(payload) &&
    payload.player === move.player &&
    payload.direction === move.direction &&
    payload.from === move.from &&
    payload.to === move.to;
}

function breadEvent(kind: 'item.taken' | 'item.dropped', player: string) {
  return ({ event, payload }: GameEvent): boolean =>
    event === kind &&
    isRecord(payload) &&
    payload.player === player &&
    payload.room === 'market' &&
    isRecord(payload.item) &&
    payload.item.id === 'bread';
}

function step(label: string): void {
  write(`demo: ${label}`);
}

async function main(): Promise<void> {
  const url = resolveUrl();
  const tag = randomUUID().slice(0, 8);
  const aliceName = `alice-${tag}`;
  const bobName = `bob-${tag}`;
  write(`demo: connecting to ${url} as ${aliceName} and ${bobName}`);
  const clients: GameClient[] = [];
  // Set before the take, cleared once the drop succeeds: a take can commit
  // even when its response never arrives.
  let breadHolder: GameClient | undefined;
  try {
    const alice = await GameClient.connect({ url });
    clients.push(alice);
    const bob = await GameClient.connect({ url });
    clients.push(bob);
    step('alice logs in (starts in the square)');
    const aliceLogin = await alice.call<LoginResult>('game.login', {
      name: aliceName,
    });
    assert(
      aliceLogin.sessionId === `player:${aliceName}`,
      `expected session player:${aliceName}, got ${aliceLogin.sessionId}`,
    );
    assert(
      aliceLogin.room.id === 'square',
      `expected alice in square, got ${aliceLogin.room.id}`,
    );

    step('bob logs in (also in the square)');
    const bobLogin = await bob.call<LoginResult>('game.login', {
      name: bobName,
    });
    assert(
      bobLogin.room.id === 'square',
      `expected bob in square, got ${bobLogin.room.id}`,
    );

    step('alice says hello; bob receives room.say');
    const bobSawSay = bob.nextEvent(greetingFrom(aliceName), EVENT_TIMEOUT_MS);
    const [sayResult] = await Promise.all([
      alice.call<{ said: boolean }>('game.say', { text: 'hello bob' }),
      bobSawSay,
    ]);
    assert(sayResult.said, 'game.say did not report success');

    step('alice moves north; bob receives room.left');
    const north = { direction: 'north', from: 'square', to: 'market' };
    const bobSawLeave = bob.nextEvent(
      moveEvent('room.left', { player: aliceName, ...north }),
      EVENT_TIMEOUT_MS,
    );
    const [aliceMoved] = await Promise.all([
      alice.call<MoveResult>('game.move', { direction: 'north' }),
      bobSawLeave,
    ]);
    assert(
      aliceMoved.room.id === 'market',
      `expected alice in market, got ${aliceMoved.room.id}`,
    );

    step('bob moves north; alice receives room.entered');
    const aliceSawEnter = alice.nextEvent(
      moveEvent('room.entered', { player: bobName, ...north }),
      EVENT_TIMEOUT_MS,
    );
    const [bobMoved] = await Promise.all([
      bob.call<MoveResult>('game.move', { direction: 'north' }),
      aliceSawEnter,
    ]);
    assert(
      bobMoved.room.id === 'market',
      `expected bob in market, got ${bobMoved.room.id}`,
    );

    step('alice takes the bread; bob receives item.taken');
    const bobSawTake = bob.nextEvent(
      breadEvent('item.taken', aliceName),
      EVENT_TIMEOUT_MS,
    );
    breadHolder = alice;
    const [takeResult] = await Promise.all([
      alice.call<TakeResult>('game.take', { item: 'bread' }),
      bobSawTake,
    ]);
    assert(
      takeResult.item.id === 'bread' && !takeResult.alreadyOwned,
      `unexpected take result: ${JSON.stringify(takeResult)}`,
    );

    step('alice inventory contains the bread');
    const inventory = await alice.call<InventoryResult>('game.inventory');
    assert(
      inventory.items.some((item) => item.id === 'bread'),
      `inventory is missing the bread: ${JSON.stringify(inventory.items)}`,
    );

    step('alice puts the bread back; bob receives item.dropped');
    const bobSawDrop = bob.nextEvent(
      breadEvent('item.dropped', aliceName),
      EVENT_TIMEOUT_MS,
    );
    const [dropResult] = await Promise.all([
      alice.call<DropResult>('game.drop', { item: 'bread' }),
      bobSawDrop,
    ]);
    breadHolder = undefined;
    assert(
      dropResult.item.id === 'bread' && !dropResult.alreadyHere,
      `unexpected drop result: ${JSON.stringify(dropResult)}`,
    );

    step('alice moves east; bob receives room.left');
    const bobSawLeaveAgain = bob.nextEvent(
      moveEvent('room.left', {
        player: aliceName,
        direction: 'east',
        from: 'market',
        to: 'smithy',
      }),
      EVENT_TIMEOUT_MS,
    );
    const [smithy] = await Promise.all([
      alice.call<MoveResult>('game.move', { direction: 'east' }),
      bobSawLeaveAgain,
    ]);
    assert(
      smithy.room.id === 'smithy',
      `expected alice in smithy, got ${smithy.room.id}`,
    );

    step('alice looks around the smithy');
    const look = await alice.call<{ room: RoomSnapshot }>('game.look');
    assert(
      look.room.id === 'smithy' && look.room.exits.includes('west'),
      `unexpected smithy snapshot: ${JSON.stringify(look.room)}`,
    );
  } finally {
    if (breadHolder !== undefined) {
      // Alice has not left the market yet; the drop is a no-op if the take
      // never committed.
      await Promise.allSettled([
        breadHolder.call('game.drop', { item: 'bread' }),
      ]);
    }
    await Promise.allSettled(
      clients.map((client) => client.call('game.logout')),
    );
    await Promise.allSettled(clients.map((client) => client.close()));
  }
  write('demo: all assertions passed');
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    writeError(`demo failed: ${messageOf(error)}`);
    process.exitCode = 1;
  }
}
