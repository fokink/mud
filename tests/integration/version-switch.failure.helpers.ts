import { expect } from 'bun:test';

import {
  isProcessAlive,
  openClient,
  rejectionOf,
  tempDatabase,
  withDeadline,
} from '@fokink/mud-test-support';

import { isServerSwitchError } from '../../packages/core/src/index.ts';
import type {
  ServerSwitchError,
  SpawnedServer,
} from '../../packages/core/src/index.ts';
import { waitForProcessExits } from './support/process-exit.ts';
import {
  callOnSocket,
  createPortal,
  holdHandshake,
  observeNextRequest,
  probeExecutions,
  stopQuietly,
  stopQuietlyBudgetMs,
  urlOf,
  waitForFile,
} from './support/two-process-harness.ts';
import type { Portal } from './support/two-process-harness.ts';
import { lineOf } from './support/version-switch.ts';

export const REQUEST_TIMEOUT_MS = 10_000;
export const SWITCH_TIMEOUT_MS = 15_000;
export const STOP_TIMEOUT_MS = 20_000;
export const WAIT_MS = 5_000;
export const START_TIMEOUT_MS = 10_000;
export const OPEN_TIMEOUT_MS = 5_000;
export const SHUTDOWN_TIMEOUT_MS = 1_000;
export const CLEANUP_BUDGET_MS = stopQuietlyBudgetMs({
  shutdownTimeoutMs: SHUTDOWN_TIMEOUT_MS,
});

export const SWITCH_ROLLBACK =
  'server switch failed after the previous server retired; restarting the previous version';
export const READY_TIMEOUT_WARN =
  'replacement server did not reach its barrier before the switch timeout';

/**
 * Records `activated <pid>` outside the process when `activate` arrives, then
 * stays alive without ever reporting `ready`. The file is evidence the switch
 * got past the previous process's retirement before a timeout or close.
 */
export const PREPARE_THEN_MARK = [
  "const { appendFileSync } = require('node:fs');",
  "process.on('message', (message) => {",
  "  if (message?.type === 'hello') {",
  "    process.send({ type: 'prepared', pid: process.pid });",
  '    return;',
  '  }',
  "  if (message?.type === 'activate') {",
  '    appendFileSync(process.argv[1], `activated ${process.pid}\\n`);',
  '  }',
  '});',
  'setInterval(() => {}, 1000);',
].join('\n');

export async function waitForActivation(evidencePath: string): Promise<number> {
  const contents = await waitForFile(
    evidencePath,
    WAIT_MS,
    'the stub to receive activate',
    (text) => text.includes('activated') && text.endsWith('\n'),
  );
  const pid = /^activated ([1-9]\d*)\n/m.exec(contents)?.[1];
  if (pid === undefined) {
    throw new Error('the stub activation evidence carried no pid');
  }
  return Number(pid);
}

/** Keep hello held until the caller is ready to promote or trigger rollback. */
export async function startSwitchWithQueuedProbe(
  portal: Portal,
  socket: WebSocket,
  options: {
    oldPid: number;
    spawn: () => SpawnedServer;
    helloTimeoutMs: number;
    observeTimeoutMs: number;
    openTimeoutMs: number;
    requestTimeoutMs: number;
  },
) {
  const replacement = holdHandshake(options.spawn);
  const switching = portal.executor.switchTo({ spawn: replacement.spawn });
  void switching.catch(() => undefined);
  const releaseHello = await withDeadline(
    replacement.release,
    options.helloTimeoutMs,
    'replacement hello to be held',
  );
  const observed = observeNextRequest(portal.executor, 'during');
  const during = callOnSocket(
    socket,
    { id: 'during', method: 'execution.probe', payload: 'during' },
    options.requestTimeoutMs,
  );
  void during.catch(() => undefined);
  const duringRequest = await withDeadline(
    observed,
    options.observeTimeoutMs,
    'during request to reach the executor',
  );

  // A second connection must see the slot occupied by `during`. A pending
  // promise on the original socket alone would not prove it reached the buffer.
  const witness = await openClient(urlOf(portal), {
    timeoutMs: options.openTimeoutMs,
  });
  try {
    expect(
      await callOnSocket(
        witness,
        { id: 'capacity', method: 'echo' },
        options.requestTimeoutMs,
      ),
    ).toMatchObject({
      id: 'capacity',
      ok: false,
      error: { code: 'FRAMEWORK_QUEUE_FULL' },
    });
  } finally {
    witness.close();
  }
  expect(
    lineOf(portal.logs, 'request refused: pending buffer is full'),
  ).toMatchObject({
    clientRequestId: 'capacity',
    pending: 1,
    limit: 1,
  });
  expect(portal.executor.health()).toEqual({
    state: 'recovering',
    ready: false,
  });
  expect(isProcessAlive(options.oldPid)).toBe(true);
  expect(probeExecutions(portal.databasePath)).toEqual([]);

  return {
    switching,
    releaseHello,
    async expectExecutedOnceBy(pid: number) {
      const expectedExecution = {
        pid,
        requestId: duringRequest.requestId,
        clientRequestId: 'during',
        payload: 'during',
      };
      expect(await during).toEqual({
        id: 'during',
        ok: true,
        result: expectedExecution,
      });
      expect(probeExecutions(portal.databasePath)).toEqual([expectedExecution]);
    },
  };
}

/** Waits for the operating system's process-reaping notification. */
export async function gone(pid: number): Promise<void> {
  await waitForProcessExits([pid], WAIT_MS, `pid ${String(pid)} to exit`);
}

/**
 * Arms the rejection wait at once, so no path can leave the switch promise
 * unobserved while `close()` runs, and fails the test unless the failure is the
 * structured one callers are documented to receive.
 */
export function switchFailureOf(
  switching: Promise<void>,
): Promise<ServerSwitchError> {
  return withDeadline(
    rejectionOf(switching),
    SWITCH_TIMEOUT_MS,
    'switchTo rejection',
  ).then((error) => {
    if (!isServerSwitchError(error)) {
      throw new Error(`expected a ServerSwitchError, got: ${error.message}`);
    }
    return error;
  });
}

export function portalFor(
  databasePath: string,
  options: {
    startTimeoutMs?: number;
    restartBackoffMs?: number;
    maxPending?: number;
  } = {},
): Portal {
  return createPortal({
    databasePath,
    behavior: 'echo',
    timeoutMs: 5000,
    startTimeoutMs: options.startTimeoutMs ?? START_TIMEOUT_MS,
    shutdownTimeoutMs: SHUTDOWN_TIMEOUT_MS,
    maxPending: options.maxPending,
    ...(options.restartBackoffMs === undefined
      ? {}
      : { restartBackoffMs: options.restartBackoffMs }),
  });
}

/** Each trial owns one socket, closed before Portal and database cleanup. */
export async function withSwitchClient(
  run: (portal: Portal, socket: WebSocket) => Promise<void>,
): Promise<void> {
  const database = tempDatabase({ prefix: 'mud-switch-failure-' });
  const portal = portalFor(database.path);
  let socket: WebSocket | undefined;
  let failure: unknown;
  try {
    await portal.layer.start();
    socket = await openClient(urlOf(portal), { timeoutMs: OPEN_TIMEOUT_MS });
    await run(portal, socket);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    socket?.close();
    await stopQuietly(portal, { failure, remove: () => database.remove() });
  }
}
