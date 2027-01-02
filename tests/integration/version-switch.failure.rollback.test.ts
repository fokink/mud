import { describe, expect, test, vi } from 'bun:test';

import {
  isProcessAlive,
  nextTurn,
  openClient,
  rejectionOf,
  tempDatabase,
  withDeadline,
} from '@fokink/mud-test-support';
import { isServerSwitchError } from '../../packages/core/src/index.ts';
import { waitForProcessExits } from './support/process-exit.ts';
import {
  call,
  pidsInLogs,
  realProcessTestTimeout,
  serverPids,
  spawnFor,
  spawnInline,
  stopQuietly,
  urlOf,
  waitForFile,
  waitForLog,
} from './support/two-process-harness.ts';
import {
  echoOnSocket,
  lastPid,
  lineOf,
  pidsOf,
} from './support/version-switch.ts';
import {
  CLEANUP_BUDGET_MS,
  OPEN_TIMEOUT_MS,
  PREPARE_THEN_MARK,
  READY_TIMEOUT_WARN,
  REQUEST_TIMEOUT_MS,
  START_TIMEOUT_MS,
  STOP_TIMEOUT_MS,
  SWITCH_ROLLBACK,
  SWITCH_TIMEOUT_MS,
  WAIT_MS,
  gone,
  portalFor,
  startSwitchWithQueuedProbe,
  switchFailureOf,
  waitForActivation,
} from './version-switch.failure.helpers.ts';

describe('version switch failure paths with real processes', () => {
  test(
    'a replacement that fails after activate rolls back to the previous version without dropping the connection',
    async () => {
      const database = tempDatabase({ prefix: 'mud-switch-failure-' });
      const portal = portalFor(database.path, {
        restartBackoffMs: 25,
        maxPending: 1,
      });
      let socket: WebSocket | undefined;
      let failure: unknown;
      try {
        await portal.layer.start();
        socket = await openClient(urlOf(portal), {
          timeoutMs: OPEN_TIMEOUT_MS,
        });
        const oldPid = lastPid(portal.logs, 'server ready');

        const probe = await startSwitchWithQueuedProbe(portal, socket, {
          oldPid,
          spawn: spawnFor(database.path, 'required-extension-fail', {
            stderrTailLines: 5,
          }),
          helloTimeoutMs: WAIT_MS,
          observeTimeoutMs: WAIT_MS,
          openTimeoutMs: OPEN_TIMEOUT_MS,
          requestTimeoutMs: REQUEST_TIMEOUT_MS,
        });

        // Only now may the replacement prepare, retire the old Server and
        // activate the real extension failure that triggers a fresh rollback.
        probe.releaseHello();
        const error = await switchFailureOf(probe.switching);
        const details = error.details;
        expect(details.stage).toBe('activating');
        expect(details.previousServing).toBe(false);
        expect(details.rolledBack).toBe(true);
        expect(details.promoted).toBe(false);
        expect(details.closeAborted).toBe(false);
        // The previous Server's exit was confirmed before activate; only the
        // killed replacement can still be unconfirmed, so the count is 0 or 1.
        expect(details.pendingExits).toBeLessThanOrEqual(1);

        await waitForFile(
          `${database.path}.startup-error`,
          WAIT_MS,
          'the replacement startup failure reason',
          (contents) => contents.includes('required extension "pooled-only"'),
        );
        await waitForLog(
          portal.logs,
          () => serverPids(portal.logs).length >= 2,
          WAIT_MS,
          'the rollback Server to report ready',
        );
        const readyPids = serverPids(portal.logs);
        expect(readyPids).toContain(oldPid);
        const rollbackPid = readyPids.at(-1);
        if (rollbackPid === undefined) {
          throw new Error('the rollback Server reported no pid');
        }
        expect(rollbackPid).not.toBe(oldPid);
        // The replacement never reached `ready`, so it must not be in the list
        // the rollback would have come from.
        expect(pidsOf(portal.logs, 'replacement server ready')).toEqual([]);

        await gone(oldPid);
        expect(isProcessAlive(rollbackPid)).toBe(true);
        await waitForLog(
          portal.logs,
          () => portal.executor.health().ready,
          WAIT_MS,
          'the rollback Server to become healthy',
        );
        expect(portal.executor.health().state).toBe('ready');

        await probe.expectExecutedOnceBy(rollbackPid);
        const after = await echoOnSocket(socket, 'after', REQUEST_TIMEOUT_MS);
        expect(after).toEqual({ id: 'after', ok: true, result: 'after' });
        expect(
          portal.logs.lines.filter((line) => line.msg === 'request timed out'),
        ).toEqual([]);
        expect(lineOf(portal.logs, SWITCH_ROLLBACK).phase).toBe('activating');
        socket.close();
        const spawnsBeforeStop = portal.spawns();
        const auditedPids = pidsInLogs(portal.logs);
        await withDeadline(portal.layer.stop(), STOP_TIMEOUT_MS, 'layer stop');
        // Settle both kernel exits and their executor callbacks before auditing
        // spawns; a closed executor has no remaining Server event producer.
        await withDeadline(
          Promise.all([
            waitForProcessExits(
              auditedPids,
              WAIT_MS,
              'every logged pid to exit',
            ),
            ...portal.servers.map((server) => server.exited),
          ]),
          WAIT_MS,
          'every Server exit and callback',
        );
        expect(portal.executor.health().state).toBe('closed');
        expect(portal.spawns()).toBe(spawnsBeforeStop);
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        socket?.close();
        await stopQuietly(portal, { failure, remove: () => database.remove() });
      }
    },
    realProcessTestTimeout({
      waitsMs: [
        START_TIMEOUT_MS,
        OPEN_TIMEOUT_MS,
        WAIT_MS,
        WAIT_MS,
        OPEN_TIMEOUT_MS,
        REQUEST_TIMEOUT_MS,
        SWITCH_TIMEOUT_MS,
        WAIT_MS,
        WAIT_MS,
        WAIT_MS,
        WAIT_MS,
        REQUEST_TIMEOUT_MS,
        REQUEST_TIMEOUT_MS,
        STOP_TIMEOUT_MS,
        WAIT_MS,
      ],
      cleanupMs: CLEANUP_BUDGET_MS,
    }),
  );

  test(
    'a replacement that never becomes ready times out and rolls back',
    async () => {
      const database = tempDatabase({ prefix: 'mud-switch-failure-' });
      const readyMs = 2000;
      const portal = portalFor(database.path, { startTimeoutMs: readyMs });
      const evidencePath = `${database.path}.switch-stub`;
      const evidencePids: number[] = [];
      let failure: unknown;
      try {
        await portal.layer.start();
        const oldPid = lastPid(portal.logs, 'server ready');

        // Arm the filesystem watchdog on the real clock before the switch.
        const activated = waitForActivation(evidencePath);
        let switching: Promise<void>;
        vi.useFakeTimers();
        try {
          switching = portal.executor.switchTo({
            spawn: spawnInline(
              `console.error('stub: prepared but never activating');\n${PREPARE_THEN_MARK}`,
              { args: [evidencePath], stderrTailLines: 5 },
            ),
          });
          void switching.catch(() => undefined);
          evidencePids.push(await activated);
          vi.advanceTimersByTime(readyMs - 1);
          await nextTurn();
          expect(Bun.peek.status(switching)).toBe('pending');
          vi.advanceTimersByTime(1);
        } finally {
          // The timeout continuation kills a real child and schedules recovery.
          // Keep those exit and restart timers on the wall clock.
          vi.useRealTimers();
        }
        const error = await switchFailureOf(switching);
        expect(error.message).toContain(
          `replacement did not become ready within ${readyMs}ms`,
        );
        const details = error.details;
        expect(details.stage).toBe('activating');
        expect(details.rolledBack).toBe(true);
        expect(details.promoted).toBe(false);
        expect(details.closeAborted).toBe(false);
        expect(details.pendingExits).toBeGreaterThanOrEqual(1);
        // The tail is read at the kill, before any exit is recorded.
        const tail = details.stderrTail;
        if (tail === undefined) {
          throw new Error('the rejection carried no stderr tail');
        }
        expect(tail.join('\n')).toContain(
          'stub: prepared but never activating',
        );
        expect(Object.isFrozen(tail)).toBe(true);
        expect(error.message).toContain('stub: prepared but never activating');

        const stagedPid = lastPid(portal.logs, READY_TIMEOUT_WARN);
        expect(evidencePids).toEqual([stagedPid]);
        // The abandoned process must be killed, not merely abandoned: the
        // rollback may only start once its exit is confirmed.
        await gone(stagedPid);

        await waitForLog(
          portal.logs,
          () => serverPids(portal.logs).length >= 2,
          WAIT_MS,
          'the rollback Server to report ready',
        );
        const rollbackPid = serverPids(portal.logs).at(-1);
        if (rollbackPid === undefined) {
          throw new Error('the rollback Server reported no pid');
        }
        expect(rollbackPid).not.toBe(oldPid);
        expect(isProcessAlive(rollbackPid)).toBe(true);
        await waitForLog(
          portal.logs,
          () => portal.executor.health().ready,
          WAIT_MS,
          'the rollback Server to become healthy',
        );
        expect(
          await call(
            urlOf(portal),
            {
              id: 'after',
              method: 'echo',
              payload: 'after',
            },
            REQUEST_TIMEOUT_MS,
          ),
        ).toEqual({ id: 'after', ok: true, result: 'after' });
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        await stopQuietly(portal, {
          extraPids: evidencePids,
          failure,
          remove: () => database.remove(),
        });
      }
    },
    realProcessTestTimeout({
      waitsMs: [
        START_TIMEOUT_MS,
        SWITCH_TIMEOUT_MS,
        WAIT_MS,
        WAIT_MS,
        WAIT_MS,
        WAIT_MS,
        REQUEST_TIMEOUT_MS,
      ],
      cleanupMs: CLEANUP_BUDGET_MS,
    }),
  );

  test(
    'close() aborts a switch waiting for ready and confirms the replacement exit',
    async () => {
      const database = tempDatabase({ prefix: 'mud-switch-failure-' });
      const portal = portalFor(database.path);
      const evidencePath = `${database.path}.switch-stub`;
      const evidencePids: number[] = [];
      let socket: WebSocket | undefined;
      let failure: unknown;
      try {
        await portal.layer.start();
        socket = await openClient(urlOf(portal), {
          timeoutMs: OPEN_TIMEOUT_MS,
        });
        const oldPid = lastPid(portal.logs, 'server ready');

        const switching = portal.executor.switchTo({
          spawn: spawnInline(PREPARE_THEN_MARK, { args: [evidencePath] }),
        });
        const switchFailure = switchFailureOf(switching);

        // The evidence file is written by the stub when `activate` arrives, so
        // waiting for it proves the switch is past the old process's
        // retirement and parked on `ready`.
        const stubPid = await waitForActivation(evidencePath);
        evidencePids.push(stubPid);

        await withDeadline(portal.layer.stop(), STOP_TIMEOUT_MS, 'layer stop');

        const error = await switchFailure;
        const details = error.details;
        expect(details.stage).toBe('activating');
        expect(details.closeAborted).toBe(true);
        expect(details.previousServing).toBe(false);
        expect(details.rolledBack).toBe(false);
        expect(details.promoted).toBe(false);
        expect(details.pendingExits).toBeGreaterThanOrEqual(1);

        expect(portal.executor.health().state).toBe('closed');
        // `close()` owns the cleanup after an abort: it must not return while
        // the activated replacement may still hold storage.
        await gone(oldPid);
        await gone(stubPid);

        const afterClose = await rejectionOf(
          portal.executor.switchTo({ spawn: spawnFor(database.path) }),
        );
        expect(afterClose.message).toBe(
          'ipc executor cannot switch while closed',
        );
        expect(isServerSwitchError(afterClose)).toBe(false);
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        socket?.close();
        await stopQuietly(portal, {
          extraPids: evidencePids,
          failure,
          remove: () => database.remove(),
        });
      }
    },
    realProcessTestTimeout({
      waitsMs: [
        START_TIMEOUT_MS,
        OPEN_TIMEOUT_MS,
        WAIT_MS,
        STOP_TIMEOUT_MS,
        SWITCH_TIMEOUT_MS,
        WAIT_MS,
        WAIT_MS,
      ],
      cleanupMs: CLEANUP_BUDGET_MS,
    }),
  );
});
