import { describe, expect, test } from 'bun:test';

import { tempDatabase, withDeadline } from '@fokink/mud-test-support';

import {
  CLOSE_WAIT_MS,
  GameClient,
  GameClientError,
} from '../../examples/game-slice/src/client-lib.ts';
import type { RoomSnapshot } from '../../examples/game-slice/src/world.ts';
import {
  EVENT_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  type LoginResult,
  type InventoryResult,
  type MoveResult,
  type TakeResult,
} from './game-slice.helpers.ts';
import {
  cleanupPortalBudgetMs,
  startPortal,
  startPortalBudgetMs,
  stopBudgetMs,
} from './support/game-slice-harness.ts';
import type { RunningPortal } from './support/game-slice-harness.ts';
import { realProcessTestTimeout } from './support/two-process-harness.ts';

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
