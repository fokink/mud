import { describe, expect, test } from 'bun:test';

import {
  isProcessAlive,
  rejectionOf,
  tempDatabase,
  withDeadline,
} from '@fokink/mud-test-support';
import { isServerSwitchError } from '../../packages/core/src/index.ts';
import type { SpawnedServer } from '../../packages/core/src/index.ts';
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
        expect(details.stderrTail).toBeUndefined();
        expect(error.message).not.toContain('server stderr');

        expect(isProcessAlive(oldPid)).toBe(true);
        const after = await echoOnSocket(socket, 'after', REQUEST_TIMEOUT_MS);
        expect(after).toEqual({ id: 'after', ok: true, result: 'after' });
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
        let replacement: SpawnedServer | undefined;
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
            replacement = spawned;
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
            return spawned;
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

        // The rejection observer already proved the collector was terminal.
        expect(Object.isFrozen(tail)).toBe(true);
        if (replacement === undefined) {
          throw new Error('the switch never spawned a replacement');
        }
        const capturedTail = replacement.stderrTail?.();
        expect(capturedTail).toBeDefined();
        expect(tail).not.toBe(capturedTail);

        expect(isProcessAlive(oldPid)).toBe(true);
        const after = await echoOnSocket(socket, 'after', REQUEST_TIMEOUT_MS);
        expect(after).toEqual({ id: 'after', ok: true, result: 'after' });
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
        const idle = await rejectionOf(
          portal.executor.switchTo({ spawn: spawnFor(database.path) }),
        );
        expect(idle.message).toBe('ipc executor cannot switch while idle');
        expect(isServerSwitchError(idle)).toBe(false);
        // Neither refusal may reach a spawn: there is no Server to switch away
        // from, and starting one here would be a new lifecycle step.
        expect(portal.spawns()).toBe(0);

        await portal.layer.start();
        await withDeadline(portal.layer.stop(), STOP_TIMEOUT_MS, 'layer stop');

        const closed = await rejectionOf(
          portal.executor.switchTo({ spawn: spawnFor(database.path) }),
        );
        expect(closed.message).toBe('ipc executor cannot switch while closed');
        expect(isServerSwitchError(closed)).toBe(false);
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
        let secondSpawnCalls = 0;
        const second = portal.executor.switchTo({
          spawn: () => {
            secondSpawnCalls += 1;
            return spawnFor(database.path, 'echo')();
          },
        });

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
        expect(secondSpawnCalls).toBe(0);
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
        expect(isProcessAlive(oldPid)).toBe(true);
        const after = await echoOnSocket(socket, 'after', REQUEST_TIMEOUT_MS);
        expect(after).toEqual({ id: 'after', ok: true, result: 'after' });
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
