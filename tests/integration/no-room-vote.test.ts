import { describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join as joinPath } from 'node:path';

import {
  nextTurn,
  openClient,
  rejectionOf,
  tempDatabase,
  withDeadline,
} from '@fokink/mud-test-support';

import {
  finishVotePortal,
  startVotePortal,
  SWITCH_KEEPS_SERVING,
  SWITCH_PREVIOUS_LOST,
  SWITCH_PREVIOUS_RETIRED,
  SWITCH_CANDIDATE_HELLO_HELD,
  SWITCH_STARTED,
  VoteServerTracker,
} from './support/no-room-vote.ts';
import { waitForGone } from './support/portal-death-harness.ts';
import { frameReader } from './support/ws-frames.ts';
import type { FrameReader } from './support/ws-frames.ts';

const REQUEST_TIMEOUT_MS = 10_000;
const EVENT_TIMEOUT_MS = 10_000;
const SWITCH_TIMEOUT_MS = 20_000;

async function nextWithin(
  reader: FrameReader,
  description: string,
): Promise<Record<string, unknown>> {
  return reader.next(EVENT_TIMEOUT_MS, description);
}

async function join(
  socket: WebSocket,
  reader: FrameReader,
  id: string,
): Promise<Record<string, unknown>> {
  socket.send(JSON.stringify({ id, method: 'vote.join' }));
  return reader.next(REQUEST_TIMEOUT_MS, `${id} response`);
}

test('tracks every current-Server invalidation without clearing a serving rollback', async () => {
  const servers = new VoteServerTracker();
  const log = (msg: string, pid?: number) => {
    servers.track(JSON.stringify(pid === undefined ? { msg } : { msg, pid }));
    return servers.currentServerPid;
  };

  expect(log('server ready', 101)).toBe(101);
  // This failure is recoverable without a rollback: the previous process still
  // serves and must remain signalable.
  expect(log(SWITCH_KEEPS_SERVING)).toBe(101);
  expect(log('server process lost', 101)).toBeUndefined();
  expect(log('server process ready', 202)).toBeUndefined();
  expect(log('server ready', 202)).toBe(202);
  expect(
    log('server channel lost while the process was alive; killing it', 202),
  ).toBeUndefined();
  expect(log('server process ready', 303)).toBeUndefined();
  expect(log('replacement server ready', 303)).toBe(303);
  expect(log('previous server retired', 202)).toBe(303);
  expect(log('previous server retired', 303)).toBeUndefined();
  expect(log('server process ready', 404)).toBeUndefined();
  expect(log('server ready', 404)).toBe(404);
  const atRollback = servers.observeNextLog(
    SWITCH_PREVIOUS_LOST,
    () => servers.currentServerPid,
  );
  expect(log(SWITCH_PREVIOUS_LOST)).toBeUndefined();
  expect(log('server process ready', 505)).toBeUndefined();
  expect(log('server ready', 505)).toBe(505);
  expect(await atRollback).toBeUndefined();
  expect(log(SWITCH_PREVIOUS_RETIRED)).toBeUndefined();
  expect(log('server process ready', 606)).toBeUndefined();
  expect(log('server ready', 606)).toBe(606);

  const reason = 'server lost during shutdown';
  servers.track(
    JSON.stringify({ msg: SWITCH_KEEPS_SERVING, pid: 606, reason }),
  );
  expect(servers.currentServerPid).toBe(606);
  servers.track(
    JSON.stringify({
      msg: 'pending request failed',
      reason: 'executor closed',
    }),
  );
  expect(servers.currentServerPid).toBe(606);
  const lost = servers.waitForLog(reason);
  servers.track(JSON.stringify({ msg: 'pending request failed', reason }));
  expect(servers.currentServerPid).toBeUndefined();
  await lost;
  expect(servers.serverPids).toEqual([101, 202, 303, 404, 505, 606]);
});

describe('process exit observation', () => {
  test('only a genuine timeout counts as a process still running', async () => {
    expect(await waitForGone(process.pid, 50)).toBeUndefined();
    const error = await rejectionOf(waitForGone(0, 50));
    expect(error.message).toContain('positive integer PIDs');
  });

  test('a PID alive again on recheck is an observation failure, not a timeout', async () => {
    using probe = spyOn(process, 'kill');
    // Only the first probe sees ESRCH. The real process is alive on recheck.
    probe.mockImplementationOnce(() => {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    });
    const error = await rejectionOf(waitForGone(process.pid, 3000));
    expect(error.message).toContain(
      `inconsistent exit observation: PID ${process.pid} is alive on recheck`,
    );
  });

  test.each([
    ['proc', 'readable /proc'],
    ['proc after startup', 'readable /proc'],
    ['environ read', 'readable /proc and /proc/<pid>/environ'],
    ['environ read after startup', 'readable /proc and /proc/<pid>/environ'],
    ['environ EOF', 'readable /proc and /proc/<pid>/environ'],
    ['libc', 'libc.so.6'],
    ['kernel', 'pidfd_open'],
  ])(
    'reports %s failure instead of confirming an empty PID set',
    (fault, expected) => {
      // Keep faults in built-in modules isolated from real process cleanup.
      const probe = Bun.spawnSync({
        cmd: [
          process.execPath,
          '--no-env-file',
          '-e',
          `
            import { mock } from 'bun:test';
            import fs from 'node:fs';
            import * as ffi from 'bun:ffi';
            const fault = process.argv[1];
            const afterStartup = fault.endsWith('after startup');
            let started = false;
            let environFd;
            if (fault.startsWith('proc')) {
              const list = fs.readdirSync;
              mock.module('node:fs', () => ({
                ...fs,
                readdirSync(path, ...args) {
                  if (path === '/proc' && (!afterStartup || started)) {
                    throw new Error('injected');
                  }
                  return list(path, ...args);
                },
              }));
            } else if (fault.startsWith('environ')) {
              const { openSync, readSync, closeSync } = fs;
              mock.module('node:fs', () => ({
                ...fs,
                openSync(path, ...args) {
                  const fd = openSync(path, ...args);
                  if (path === '/proc/self/environ') environFd = fd;
                  return fd;
                },
                readSync(fd, ...args) {
                  if (fd === environFd && (!afterStartup || started)) {
                    if (fault === 'environ EOF') return 0;
                    throw Object.assign(new Error('injected'), { code: 'EIO' });
                  }
                  return readSync(fd, ...args);
                },
                closeSync(fd) {
                  closeSync(fd);
                  if (fd === environFd) environFd = undefined;
                },
              }));
            } else {
              mock.module('bun:ffi', () => ({
                ...ffi,
                dlopen() {
                  if (fault === 'libc') throw new Error('injected');
                  return { symbols: { pidfd_open: () => -1 }, close() {} };
                },
              }));
            }
            try {
              const { waitForProcessExits } = await import(process.argv[2]);
              started = true;
              await waitForProcessExits([], 100, 'test exit');
            } catch (error) {
              if (started !== afterStartup) throw error;
              if (environFd !== undefined) throw new Error('unclosed environ fd');
              console.log(error.message);
            }
          `,
          fault,
          joinPath(import.meta.dir, 'support/process-exit.ts'),
        ],
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(probe.exitCode).toBe(0);
      expect(probe.stdout.toString()).toContain(expected);
    },
  );
});

function portalWithKnownPid(script: string): string[] {
  // Reuse the fixture PID so no live Server can independently block removal.
  return [
    process.execPath,
    '--no-env-file',
    '-e',
    `console.log(JSON.stringify({ msg: 'server ready', pid: process.pid }));
     ${script}`,
  ];
}

describe('vote Portal cleanup', () => {
  const exited = { exited: Promise.resolve(0), kill: () => undefined };

  test('preserves both the original failure and a failed stop, and keeps the database', async () => {
    const database = tempDatabase();
    const failure = new Error('failed assertion');
    const stopError = new Error('stop failed');
    try {
      const error = await rejectionOf(
        finishVotePortal(exited, new VoteServerTracker(), database, {
          failure,
          stop: () => Promise.reject(stopError),
          pumps: [],
        }),
      );
      if (!(error instanceof AggregateError)) throw error;
      expect(error.errors).toEqual([failure, stopError]);
      expect(existsSync(database.directory)).toBe(true);
    } finally {
      database.remove();
    }
  });

  test.each([
    ["process.kill(process.pid, 'SIGTERM')", 143, 'none'],
    ["process.kill(process.pid, 'SIGTERM')", 143, 'SIGKILL'],
    ["process.kill(process.pid, 'SIGKILL')", 137, 'none'],
    ['process.exit(0)', 0, 'SIGKILL'],
    ['process.exit(1)', 1, 'none'],
    ['process.exit(137)', 137, 'SIGKILL'],
  ] as const)(
    '%s before stop (code %i, expected signal: %s) keeps the database and both failures',
    async (exit, code, expectedSignal) => {
      const options =
        expectedSignal === 'none' ? undefined : { expectedSignal };
      const database = tempDatabase();
      try {
        const portal = await startVotePortal(database, {
          command: portalWithKnownPid(`
            console.log('vote portal: listening on ws://127.0.0.1:1/');
            console.log('vote portal: control on http://127.0.0.1:2/');
            ${exit};
          `),
        });
        await withDeadline(
          portal.child.exited,
          SWITCH_TIMEOUT_MS,
          'vote Portal exit',
        );
        const failure = new Error('failed assertion');
        const error = await rejectionOf(portal.stop(failure, options));
        if (!(error instanceof AggregateError)) throw error;
        expect(error.errors).toEqual([
          failure,
          new Error(`Portal did not exit normally: ${code}`),
        ]);
        expect(existsSync(database.directory)).toBe(true);
      } finally {
        database.remove();
      }
    },
    120_000,
  );

  test('a signal before startup keeps the database even with a known Server PID', async () => {
    const database = tempDatabase();
    try {
      const error = await rejectionOf(
        startVotePortal(database, {
          command: portalWithKnownPid("process.kill(process.pid, 'SIGTERM')"),
        }),
      );
      if (!(error instanceof AggregateError)) throw error;
      expect(error.errors.map(String)).toEqual([
        expect.stringContaining('exited before startup'),
        'Error: Portal did not exit normally: 143',
      ]);
      expect(existsSync(database.directory)).toBe(true);
    } finally {
      database.remove();
    }
  }, 120_000);

  test('an unconfirmed startup keeps the database and reports the startup failure', async () => {
    const database = tempDatabase();
    try {
      const error = await rejectionOf(
        startVotePortal(database, {
          command: [
            process.execPath,
            '--no-env-file',
            '-e',
            'console.log("early exit")',
          ],
        }),
      );
      if (!(error instanceof AggregateError)) throw error;
      expect(error.errors.map(String)).toEqual([
        expect.stringContaining('exited before startup'),
        expect.stringContaining('no vote Server PID'),
      ]);
      expect(existsSync(database.directory)).toBe(true);
    } finally {
      database.remove();
    }
  });

  test('a live PID first observed while draining output prevents removal', async () => {
    const database = tempDatabase();
    const servers = new VoteServerTracker();
    const server = Bun.spawn({
      cmd: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
      stdout: 'ignore',
      stderr: 'ignore',
    });
    try {
      const drained = Promise.withResolvers<void>();
      const cleanup = finishVotePortal(exited, servers, database, {
        pumps: [drained.promise],
      });
      await nextTurn();
      servers.track(JSON.stringify({ msg: 'server ready', pid: server.pid }));
      drained.resolve();
      const error = await rejectionOf(cleanup);
      if (!(error instanceof AggregateError)) throw error;
      expect(error.errors.map(String)).toContain(
        `Error: Server exits unconfirmed: ${server.pid}`,
      );
      expect(existsSync(database.directory)).toBe(true);
    } finally {
      server.kill('SIGKILL');
      await withDeadline(server.exited, 1000, 'late Server exit');
      database.remove();
    }
  });
});

test('invalidates the current PID when a v1-to-v1 switch loses its previous Server while preparing', async () => {
  const database = tempDatabase({ prefix: 'mud-no-room-vote-rollback-' });
  const portal = await startVotePortal(database, { holdCandidate: 'hello' });
  let failure: unknown;
  try {
    const started = portal.waitForLog(SWITCH_STARTED);
    const candidateHeld = portal.waitForLog(SWITCH_CANDIDATE_HELLO_HELD);
    // Recovery can grant a new Server before the HTTP response is consumed.
    const rolledBack = portal.observeNextLog(SWITCH_PREVIOUS_LOST, () => ({
      currentServerPid: portal.currentServerPid,
      signalSent: portal.signalCurrentServer(),
    }));
    const responsePromise = fetch(portal.controlUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 'v1' }),
    });
    await withDeadline(started, SWITCH_TIMEOUT_MS, 'v1-to-v1 switch start');
    await withDeadline(
      candidateHeld,
      SWITCH_TIMEOUT_MS,
      'candidate hello hold',
    );
    const previousPid = portal.currentServerPid;
    if (previousPid === undefined) {
      throw new Error('missing current vote Server while switch is preparing');
    }
    process.kill(previousPid, 'SIGKILL');

    const response = await withDeadline(
      responsePromise,
      SWITCH_TIMEOUT_MS,
      'v1-to-v1 rollback response',
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: 'switch failed',
    });
    const atRollback = await withDeadline(
      rolledBack,
      SWITCH_TIMEOUT_MS,
      'v1-to-v1 rollback',
    );
    expect(atRollback.currentServerPid).toBeUndefined();
    expect(atRollback.signalSent).toBe(false);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await portal.stop(failure);
  }
}, 120_000);

test('seals the current PID when a Portal stops with no pending requests', async () => {
  const database = tempDatabase({ prefix: 'mud-no-room-vote-stop-' });
  const portal = await startVotePortal(database);
  let failure: unknown;
  try {
    expect(portal.currentServerPid).toEqual(expect.any(Number));
    await portal.stop();
    expect(existsSync(database.directory)).toBe(false);
    expect(portal.currentServerPid).toBeUndefined();
    expect(portal.signalCurrentServer()).toBe(false);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await portal.stop(failure);
  }
}, 120_000);

test('seals the current PID when the Portal exits before its output pump observes loss', async () => {
  const database = tempDatabase({ prefix: 'mud-no-room-vote-exit-' });
  const portal = await startVotePortal(database);
  let failure: unknown;
  try {
    expect(portal.currentServerPid).toEqual(expect.any(Number));
    portal.child.kill('SIGKILL');
    await withDeadline(
      portal.child.exited,
      SWITCH_TIMEOUT_MS,
      'vote Portal forced exit',
    );
    expect(portal.child.signalCode).toBe('SIGKILL');
    expect(portal.currentServerPid).toBeUndefined();
    expect(portal.signalCurrentServer()).toBe(false);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await portal.stop(failure, { expectedSignal: 'SIGKILL' });
  }
  expect(existsSync(database.directory)).toBe(false);
}, 120_000);

describe('no-room vote across a real Portal and Server switch', () => {
  test('keeps both sockets and unexpired leases, accumulates one SQLite total, and broadcasts one event id', async () => {
    const database = tempDatabase({ prefix: 'mud-no-room-vote-' });
    const portal = await startVotePortal(database);
    let alice: WebSocket | undefined;
    let bob: WebSocket | undefined;
    let failure: unknown;
    try {
      alice = await openClient(portal.url, { timeoutMs: REQUEST_TIMEOUT_MS });
      bob = await openClient(portal.url, { timeoutMs: REQUEST_TIMEOUT_MS });
      const aliceFrames = frameReader(alice);
      const bobFrames = frameReader(bob);

      const aliceJoin = await join(alice, aliceFrames, 'alice-join');
      const bobJoin = await join(bob, bobFrames, 'bob-join');
      expect(aliceJoin).toMatchObject({
        id: 'alice-join',
        ok: true,
        result: { sessionId: expect.any(String) },
      });
      expect(bobJoin).toMatchObject({
        id: 'bob-join',
        ok: true,
        result: { sessionId: expect.any(String) },
      });

      alice.send(
        JSON.stringify({
          id: 'alice-submit',
          method: 'vote.submit',
          payload: { value: 3 },
        }),
      );
      const aliceFirstResponse = await nextWithin(
        aliceFrames,
        'A first vote response',
      );
      const aliceFirstEvent = await nextWithin(
        aliceFrames,
        'A first vote event',
      );
      const bobFirstEvent = await nextWithin(bobFrames, 'B first vote event');
      expect(aliceFirstResponse).toEqual({
        id: 'alice-submit',
        ok: true,
        result: { version: 'v1', count: 1, total: 3 },
      });
      expect(aliceFirstEvent).toMatchObject({
        kind: 'event',
        event: 'vote.total',
        payload: { version: 'v1', count: 1, total: 3 },
      });
      expect(bobFirstEvent).toMatchObject({
        kind: 'event',
        event: 'vote.total',
        payload: { version: 'v1', count: 1, total: 3 },
      });

      const switchResponse = await withDeadline(
        fetch(portal.controlUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ version: 'v2' }),
        }),
        SWITCH_TIMEOUT_MS,
        'Server switch to v2',
      );
      expect(switchResponse.status).toBe(200);
      expect(await switchResponse.json()).toEqual({
        ok: true,
        version: 'v2',
      });
      expect(alice.readyState).toBe(WebSocket.OPEN);
      expect(bob.readyState).toBe(WebSocket.OPEN);

      bob.send(
        JSON.stringify({
          id: 'bob-submit',
          method: 'vote.submit',
          payload: { value: 5 },
        }),
      );
      // Reading B's frames in this order is the wire-level proof that the
      // originating connection gets its response before its event.
      const bobSecondResponse = await nextWithin(
        bobFrames,
        'B second vote response',
      );
      const bobSecondEvent = await nextWithin(bobFrames, 'B second vote event');
      const aliceSecondEvent = await nextWithin(
        aliceFrames,
        'A second vote event',
      );
      expect(bobSecondResponse).toEqual({
        id: 'bob-submit',
        ok: true,
        result: { version: 'v2', count: 2, total: 8 },
      });
      expect(bobSecondEvent).toMatchObject({
        kind: 'event',
        event: 'vote.total',
        payload: { version: 'v2', count: 2, total: 8 },
      });
      expect(aliceSecondEvent).toMatchObject({
        kind: 'event',
        event: 'vote.total',
        payload: { version: 'v2', count: 2, total: 8 },
      });
      expect(bobSecondEvent.eventId).toEqual(aliceSecondEvent.eventId);
      expect(typeof bobSecondEvent.eventId).toBe('string');
      expect(portal.serverPids).toHaveLength(2);
      expect(portal.currentServerPid).toBe(portal.serverPids[1]);
      const snapshots = new Set<string>();
      for (let i = 0; i < 2; i += 1) {
        if (i === 1) {
          // Receiving a WebSocket frame does not mean the Server processed its
          // only credit. A lease renewal travels behind that credit on the
          // same ordered IPC channel, unlike a second OS signal.
          const rejoin = await join(alice, aliceFrames, 'alice-rejoin');
          expect(rejoin).toEqual({ ...aliceJoin, id: 'alice-rejoin' });
        }
        expect(portal.signalCurrentServer()).toBe(true);
        const a = await nextWithin(aliceFrames, 'A autonomous snapshot');
        const b = await nextWithin(bobFrames, 'B autonomous snapshot');
        expect(a).toEqual({
          kind: 'event',
          eventId: expect.stringMatching(/^work:.+#0$/),
          event: 'vote.snapshot',
          payload: { version: 'v2', count: 2, total: 8 },
        });
        expect(b).toEqual(a);
        snapshots.add(String(a.eventId));
      }
      expect(snapshots.size).toBe(2);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      alice?.close();
      bob?.close();
      await portal.stop(failure);
    }
  }, 120_000);
});
