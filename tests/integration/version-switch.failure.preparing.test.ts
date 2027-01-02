import { describe, expect, test, vi } from 'bun:test';

import {
  isProcessAlive,
  rejectionOf,
  tempDatabase,
  withDeadline,
} from '@fokink/mud-test-support';
import { isServerSwitchError } from '../../packages/core/src/index.ts';
import {
  holdHandshake,
  realProcessTestTimeout,
  serverCommand,
  spawnFor,
  spawnWithCommand,
  stopQuietly,
} from './support/two-process-harness.ts';
import { echoOnSocket, lastPid, pidsOf } from './support/version-switch.ts';
import {
  CLEANUP_BUDGET_MS,
  OPEN_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  START_TIMEOUT_MS,
  STOP_TIMEOUT_MS,
  SWITCH_TIMEOUT_MS,
  WAIT_MS,
  portalFor,
  switchFailureOf,
  withSwitchClient,
} from './version-switch.failure.helpers.ts';

async function expectPreviousServing(oldPid: number, socket: WebSocket) {
  expect(isProcessAlive(oldPid)).toBe(true);
  const after = await echoOnSocket(socket, 'after', REQUEST_TIMEOUT_MS);
  expect(after).toEqual({ id: 'after', ok: true, result: 'after' });
}

describe('version switch failure paths with real processes', () => {
  test(
    'a switch to a replacement spawned with stderr capture still promotes and serves',
    () =>
      withSwitchClient(async (portal, socket) => {
        const oldPid = lastPid(portal.logs, 'server ready');
        const before = await echoOnSocket(socket, 'before', REQUEST_TIMEOUT_MS);
        expect(before).toEqual({ id: 'before', ok: true, result: 'before' });

        const replacement = holdHandshake(
          spawnFor(portal.databasePath, 'echo', { stderrTailLines: 5 }),
          'activate',
        );
        const switching = portal.executor.switchTo({
          spawn: replacement.spawn,
        });
        void switching.catch(() => undefined);
        const activate = await withDeadline(
          replacement.release,
          WAIT_MS,
          'activation held',
        );
        // The child has prepared but cannot open storage or report ready yet.
        expect(Bun.peek.status(switching)).toBe('pending');
        expect(portal.executor.health().ready).toBe(false);
        activate();
        await withDeadline(switching, SWITCH_TIMEOUT_MS, 'switchTo');

        const newPid = lastPid(portal.logs, 'replacement server ready');
        expect(newPid).not.toBe(oldPid);
        expect(isProcessAlive(newPid)).toBe(true);
        // The switch waits for the old process's exit before it promotes,
        // so a resolving switch means the pid is already gone.
        expect(isProcessAlive(oldPid)).toBe(false);

        const after = await echoOnSocket(socket, 'after', REQUEST_TIMEOUT_MS);
        expect(after).toEqual({ id: 'after', ok: true, result: 'after' });
      }),
    realProcessTestTimeout({
      waitsMs: [
        START_TIMEOUT_MS,
        OPEN_TIMEOUT_MS,
        REQUEST_TIMEOUT_MS,
        SWITCH_TIMEOUT_MS,
        REQUEST_TIMEOUT_MS,
      ],
      cleanupMs: CLEANUP_BUDGET_MS,
    }),
  );

  test(
    'without stderr capture the rejection carries no tail',
    () =>
      withSwitchClient(async (portal, socket) => {
        const oldPid = lastPid(portal.logs, 'server ready');

        const error = await switchFailureOf(
          portal.executor.switchTo({
            // Negative control for the tail: the same failure with the default
            // stdio must not grow a field that consumers would branch on.
            spawn: spawnFor(portal.databasePath, 'boot-fail'),
          }),
        );
        const details = error.details;
        expect(details.stage).toBe('preparing');
        expect(details).not.toHaveProperty('stderrTail');
        expect(error.message).not.toContain('server stderr');

        await expectPreviousServing(oldPid, socket);
      }),
    realProcessTestTimeout({
      waitsMs: [
        START_TIMEOUT_MS,
        OPEN_TIMEOUT_MS,
        SWITCH_TIMEOUT_MS,
        REQUEST_TIMEOUT_MS,
      ],
      cleanupMs: CLEANUP_BUDGET_MS,
    }),
  );

  test(
    'the switch waits for captured stderr to drain before rejecting',
    () =>
      withSwitchClient(async (portal, socket) => {
        const oldPid = lastPid(portal.logs, 'server ready');

        const startedAt = performance.now();
        const sampledTails = new Set<readonly string[]>();
        let exitObservation:
          | {
              observed: boolean | undefined;
              tail: readonly string[] | undefined;
              mirrorState: string | undefined;
              switchSettled: boolean;
            }
          | undefined;
        let settled = false;
        const switching = portal.executor.switchTo({
          spawn: () => {
            // This test needs the fixture's actual stderr, not a quiet spawn.
            const spawned = spawnWithCommand(
              serverCommand(portal.databasePath, 'boot-fail'),
              { stderrTailLines: 5 },
            )();
            const readTail = spawned.stderrTail;
            void spawned.exited.then(
              () => {
                const observation = {
                  observed: spawned.lastExit()?.observed,
                  tail: spawned.stderrTail?.(),
                  mirrorState: spawned.stderrMirrorStatus?.()?.state,
                  switchSettled: settled,
                };
                exitObservation = observation;
                return observation;
              },
              () => undefined,
            );
            // Each real read produces a new frozen array. Record only the exact
            // snapshots handed to the switch, not the exit observer's own read.
            if (readTail === undefined) return spawned;
            return {
              ...spawned,
              stderrTail() {
                const lines = readTail();
                sampledTails.add(lines);
                return lines;
              },
            };
          },
        });
        const checkedFailure = switching.then(
          () => {
            settled = true;
            throw new Error('the switch unexpectedly resolved');
          },
          (error: unknown) => {
            settled = true;
            if (!isServerSwitchError(error)) {
              throw new Error(
                `expected a ServerSwitchError, got: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
            return error;
          },
        );
        void checkedFailure.catch(() => undefined);
        const error = await withDeadline(
          checkedFailure,
          SWITCH_TIMEOUT_MS,
          'switch rejection after stderr collectors settle',
        );
        if (exitObservation === undefined) {
          throw new Error(
            'the switch rejected before the replacement exit was observed',
          );
        }
        expect(exitObservation.observed).toBe(true);
        const collectedTail = exitObservation.tail;
        if (collectedTail === undefined) {
          throw new Error('the replacement carried no stderr tail');
        }
        expect(collectedTail.join('\n')).toContain(
          'server process failed: boot failed',
        );
        const mirrorState = exitObservation.mirrorState;
        if (mirrorState !== 'closing' && mirrorState !== 'closed') {
          throw new Error(
            `stderr mirror was not terminal: ${String(mirrorState)}`,
          );
        }
        expect(exitObservation.switchSettled).toBe(false);
        const elapsedMs = performance.now() - startedAt;
        const details = error.details;
        expect(details.stage).toBe('preparing');
        expect(details.previousServing).toBe(true);
        expect(details.rolledBack).toBe(false);
        expect(details.promoted).toBe(false);
        expect(details.closeAborted).toBe(false);
        expect(details.pendingExits).toBe(1);

        const tail = details.stderrTail;
        if (tail === undefined) {
          throw new Error('the rejection carried no stderr tail');
        }
        expect(tail.join('\n')).toContain('server process failed: boot failed');
        expect(tail.length).toBeLessThanOrEqual(5);
        expect(error.message).toContain('server process failed: boot failed');
        // Not the timeout path: the replacement died, which is a different
        // operational story from a slow start.
        expect(error.message).not.toContain('within');

        expect(Object.isFrozen(tail)).toBe(true);
        expect(tail).toEqual(collectedTail);
        expect([...sampledTails]).toContainEqual(tail);
        expect(sampledTails.has(tail)).toBe(false);

        await expectPreviousServing(oldPid, socket);
        // The old process was never retired, so it is the only ready Server
        // and no rollback restarted anything.
        expect(pidsOf(portal.logs, 'server ready')).toEqual([oldPid]);
        expect(pidsOf(portal.logs, 'replacement server ready')).toEqual([]);
        expect(elapsedMs).toBeLessThan(3000);
      }),
    realProcessTestTimeout({
      waitsMs: [
        START_TIMEOUT_MS,
        OPEN_TIMEOUT_MS,
        SWITCH_TIMEOUT_MS,
        WAIT_MS,
        REQUEST_TIMEOUT_MS,
      ],
      cleanupMs: CLEANUP_BUDGET_MS,
    }),
  );

  test(
    'switchTo before start and after close rejects with a plain Error',
    async () => {
      const database = tempDatabase({ prefix: 'mud-switch-failure-' });
      const portal = portalFor(database.path);
      let failure: unknown;
      try {
        const idleSpawn = vi.fn(spawnFor(database.path));
        const idle = await rejectionOf(
          portal.executor.switchTo({ spawn: idleSpawn }),
        );
        expect(idle.message).toBe('ipc executor cannot switch while idle');
        expect(isServerSwitchError(idle)).toBe(false);
        // The candidate factory is independent of the initial Server's factory.
        expect(idleSpawn).not.toHaveBeenCalled();
        expect(portal.spawns()).toBe(0);

        await portal.layer.start();
        await withDeadline(portal.layer.stop(), STOP_TIMEOUT_MS, 'layer stop');

        const closedSpawn = vi.fn(spawnFor(database.path));
        const closed = await rejectionOf(
          portal.executor.switchTo({ spawn: closedSpawn }),
        );
        expect(closed.message).toBe('ipc executor cannot switch while closed');
        expect(isServerSwitchError(closed)).toBe(false);
        expect(closedSpawn).not.toHaveBeenCalled();
        expect(portal.spawns()).toBe(1);
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        await stopQuietly(portal, { failure, remove: () => database.remove() });
      }
    },
    realProcessTestTimeout({
      waitsMs: [START_TIMEOUT_MS, STOP_TIMEOUT_MS],
      cleanupMs: CLEANUP_BUDGET_MS,
    }),
  );

  test(
    'a second switch while one is in flight is refused with a plain Error',
    async () => {
      const database = tempDatabase({ prefix: 'mud-switch-failure-' });
      const portal = portalFor(database.path);
      let failure: unknown;
      try {
        await portal.layer.start();
        const spawnsAfterStart = portal.spawns();
        // No response from the real child can interleave these synchronous calls.
        const first = portal.executor.switchTo({
          spawn: spawnFor(database.path),
        });
        const secondSpawn = vi.fn(spawnFor(database.path, 'echo'));
        const second = portal.executor.switchTo({ spawn: secondSpawn });

        const error = await withDeadline(
          rejectionOf(second),
          WAIT_MS,
          'second switch rejection',
        );
        expect(error.message).toBe(
          'an ipc executor switch is already in progress',
        );
        expect('details' in error).toBe(false);
        // The refused switch must not have spawned a second replacement beside
        // the one the first switch is still staging.
        expect(secondSpawn).not.toHaveBeenCalled();
        expect(portal.spawns()).toBe(spawnsAfterStart);

        await withDeadline(first, SWITCH_TIMEOUT_MS, 'first switchTo');
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        await stopQuietly(portal, { failure, remove: () => database.remove() });
      }
    },
    realProcessTestTimeout({
      waitsMs: [START_TIMEOUT_MS, WAIT_MS, SWITCH_TIMEOUT_MS],
      cleanupMs: CLEANUP_BUDGET_MS,
    }),
  );

  test(
    'a spawn that throws is a ServerSwitchError with previousServing true',
    () =>
      withSwitchClient(async (portal, socket) => {
        const oldPid = lastPid(portal.logs, 'server ready');

        const error = await switchFailureOf(
          portal.executor.switchTo({
            // `Bun.spawn` throws synchronously for a missing binary, which is
            // the failure the switch's own try/catch exists for.
            spawn: spawnWithCommand(['/nonexistent/bun-binary']),
          }),
        );
        const details = error.details;
        expect(details.stage).toBe('preparing');
        expect(details.previousServing).toBe(true);
        expect(details.rolledBack).toBe(false);
        expect(details.promoted).toBe(false);
        expect(details.pendingExits).toBe(1);
        expect(details.stderrTail).toBeUndefined();

        // A switch that never reached the handshake leaves the old process as
        // the current Server, so the same connection keeps working.
        await expectPreviousServing(oldPid, socket);
      }),
    realProcessTestTimeout({
      waitsMs: [
        START_TIMEOUT_MS,
        OPEN_TIMEOUT_MS,
        SWITCH_TIMEOUT_MS,
        REQUEST_TIMEOUT_MS,
      ],
      cleanupMs: CLEANUP_BUDGET_MS,
    }),
  );
});
