import { describe, expect, test, vi } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  isProcessAlive,
  rejectionOf,
  tempDatabase,
  withDeadline,
} from '@fokink/mud-test-support';

import { portalData, portalStopFailed } from '../../benchmarks/game/cleanup.ts';
import {
  createPortalStop,
  portalStopBudgetMs,
  pumpLines,
} from '../../benchmarks/game/support.ts';
import type {
  PortalData,
  PortalHandle,
} from '../../benchmarks/game/support.ts';
import {
  CONTROL_TIMEOUT_MS,
  FORCE_EXIT_TIMEOUT_MS,
  SERVER_EXIT_TIMEOUT_MS,
} from '../../examples/game-slice/hot-switch/config.ts';
import { parsePortalLine } from '../../examples/game-slice/src/portal-log.ts';
import { messageOf } from '../../packages/core/src/shared/validation.ts';
import { waitForProcessExits } from './support/process-exit.ts';
import {
  realProcessTestTimeout,
  waitForFile,
} from './support/two-process-harness.ts';

/**
 * The Portal's loopback control endpoint: off unless asked for, and its
 * refusals are the contract the drill relies on.
 */
const WORKSPACE = join(import.meta.dir, '..', '..');
const PORTAL = join(WORKSPACE, 'examples', 'game-slice', 'src', 'portal.ts');
const READY_TIMEOUT_MS = 20_000;
/** createPortalStop waits for SIGTERM, SIGKILL, a 2s stdout drain and Server exit. */
const STOP_BUDGET_MS =
  portalStopBudgetMs() + FORCE_EXIT_TIMEOUT_MS + 2000 + SERVER_EXIT_TIMEOUT_MS;
const FIXTURE_SETTLE_TIMEOUT_MS = 1000;
const EOF_READY_TIMEOUT_MS = 1000;
const SILENT_WATCHDOG_MS = 500;

interface PortalRun {
  readonly listeningUrl: string;
  readonly controlUrl: string | undefined;
  readonly grantedPids: readonly number[];
  stop(): Promise<void>;
}

interface FixtureHandle {
  readonly child: Pick<Bun.Subprocess, 'pid' | 'exited' | 'kill'>;
  readonly stop: PortalHandle['stop'];
}

/** The caller transfers the directory even if readiness never yields a handle. */
async function startPortal(
  data: PortalData,
  control: boolean | 'health',
  options: {
    command?: string[];
    readyTimeoutMs?: number;
    onSpawn?: (handle: FixtureHandle) => void;
  } = {},
): Promise<PortalRun> {
  const pids = new Set<number>();
  const grantedPids: number[] = [];
  const ready = Promise.withResolvers<string>();
  let stop: PortalHandle['stop'] | undefined;
  try {
    const child = Bun.spawn({
      cmd: options.command ?? [process.execPath, 'run', PORTAL],
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'inherit',
      env: {
        ...process.env,
        PORTAL_PORT: '0',
        GAME_SLICE_DATA_DIR: data.directory,
        GAME_SLICE_CONTROL:
          control === 'health' ? 'health' : control ? '1' : '',
      },
    });
    let listeningUrl: string | undefined;
    let controlUrl: string | undefined;
    const pump = pumpLines(child.stdout, (text) => {
      const line = parsePortalLine(text);
      if (line?.kind === 'server-pid') {
        pids.add(line.pid);
        if (line.granted) grantedPids.push(line.pid);
      } else if (line?.kind === 'listening') {
        listeningUrl = line.url;
      } else if (line?.kind === 'control') {
        controlUrl = line.url;
      }
      if (
        listeningUrl !== undefined &&
        (!control || controlUrl !== undefined)
      ) {
        ready.resolve(listeningUrl);
      }
    });
    stop = createPortalStop(child, pids, pump, data);
    options.onSpawn?.({ child, stop });
    void pump.then(
      () =>
        ready.reject(
          new Error(
            'Portal stdout ended before listening/control addresses were ready',
          ),
        ),
      (error: unknown) => ready.reject(error),
    );
    const url = await withDeadline(
      ready.promise,
      options.readyTimeoutMs ?? READY_TIMEOUT_MS,
      'Portal listening/control addresses',
    );
    const stopPortal = stop;
    return {
      listeningUrl: url,
      controlUrl,
      grantedPids,
      async stop() {
        const result = await stopPortal();
        if (portalStopFailed(result)) {
          throw new Error(`Portal cleanup failed; ${result.dataCleanup}`);
        }
      },
    };
  } catch (cause) {
    let disposition: string;
    try {
      disposition =
        stop === undefined
          ? data.cleanup('not spawned')
          : (await stop()).dataCleanup;
    } catch (error) {
      throw new AggregateError(
        [cause, error],
        `${messageOf(cause)}; ${messageOf(error)}`,
        { cause: error },
      );
    }
    throw new Error(`${messageOf(cause)}; ${disposition}`, { cause });
  }
}

async function withPortal(
  control: boolean | 'health',
  run: (portal: PortalRun) => Promise<void>,
  command?: string[],
): Promise<void> {
  await using resources = new AsyncDisposableStack();
  const db = tempDatabase({ prefix: 'game-slice-control-' });
  const portal = await startPortal(portalData(db.directory), control, {
    command,
  });
  resources.defer(() => portal.stop());
  await run(portal);
}

function fixtureData(directory: string): PortalData {
  // Preserve the PID for the independent exit check, but not an empty directory
  // if spawning the fixture itself failed.
  return portalData(directory, {
    keepReason: () =>
      existsSync(join(directory, 'pid')) ? 'fixture PID check' : undefined,
  });
}

function expectDataDisposition(
  failure: Error,
  directory: string,
  keepReason?: string,
): void {
  expect(existsSync(directory)).toBe(keepReason !== undefined);
  expect(failure.message).toContain(
    keepReason === undefined
      ? `removed data dir ${directory}`
      : `kept data dir ${directory} (${keepReason})`,
  );
}

async function finishFixture(
  dataDirectory: string,
  handle: FixtureHandle | undefined,
  failure: unknown,
  starting?: Promise<unknown>,
): Promise<void> {
  try {
    // The PID watchdog can fail before the fake readiness timer fires. Stop
    // via the spawn handle on the real clock; startup shares this same stop.
    if (handle) {
      const { exitCode } = await handle.stop();
      if (exitCode === undefined) handle.child.kill('SIGKILL');
      await waitForProcessExits(
        [handle.child.pid],
        FORCE_EXIT_TIMEOUT_MS,
        'fixture exit',
      );
    }
    if (starting !== undefined) {
      await withDeadline(
        starting.catch(() => undefined),
        FIXTURE_SETTLE_TIMEOUT_MS,
        'fixture startup settled',
      );
    }
    rmSync(dataDirectory, { recursive: true, force: true });
  } catch (error) {
    throw new AggregateError(
      failure === undefined ? [error] : [failure, error],
      `fixture cleanup failed; preserved ${dataDirectory}`,
      { cause: error },
    );
  }
}

interface SilentFixture {
  readonly dataDirectory: string;
  readonly pidPath: string;
  readonly spawned: Promise<string>;
  handle?: FixtureHandle;
  starting?: Promise<PortalRun>;
}

function silentFixture(parent = tmpdir()): SilentFixture {
  const dataDirectory = mkdtempSync(join(parent, 'control-silent-'));
  const pidPath = join(dataDirectory, 'pid');
  // Arm the real watchdog before freezing the parent's readiness timer.
  const spawned = waitForFile(
    pidPath,
    SILENT_WATCHDOG_MS,
    'fixture pid',
    (pid) => /^\d+$/.test(pid),
  );
  return { dataDirectory, pidPath, spawned };
}

async function runSilentFixture(
  fixture: SilentFixture,
  script: string,
  data = fixtureData(fixture.dataDirectory),
): Promise<void> {
  const { dataDirectory, pidPath, spawned } = fixture;
  const readyMs = 100;
  let testFailure: unknown;
  try {
    vi.useFakeTimers();
    try {
      fixture.starting = startPortal(data, false, {
        command: [process.execPath, '-e', script, pidPath],
        readyTimeoutMs: readyMs,
        onSpawn(handle) {
          fixture.handle = handle;
        },
      });
      void fixture.starting.catch(() => undefined);
      await spawned;
      vi.advanceTimersByTime(readyMs);
    } finally {
      vi.useRealTimers();
    }
    const failure = await rejectionOf(
      withDeadline(fixture.starting, SILENT_WATCHDOG_MS, 'outer watchdog'),
    );
    expect(failure.message).toContain('Portal listening');
    expect(failure.message).toContain(`kept data dir ${dataDirectory}`);
    expect(failure.message).toContain('fixture PID check');
    expect(isProcessAlive(Number(readFileSync(pidPath, 'utf8')))).toBe(false);
  } catch (error) {
    testFailure = error;
    throw error;
  } finally {
    await finishFixture(
      dataDirectory,
      fixture.handle,
      testFailure,
      fixture.starting,
    );
  }
}

function expectSilentStopped(fixture: SilentFixture): FixtureHandle {
  if (!fixture.handle || !fixture.starting)
    throw new Error('fixture did not start');
  expect(Bun.peek.status(fixture.handle.child.exited)).toBe('fulfilled');
  expect(isProcessAlive(fixture.handle.child.pid)).toBe(false);
  expect(Bun.peek.status(fixture.starting)).toBe('rejected');
  expect(vi.isFakeTimers()).toBe(false);
  return fixture.handle;
}

function unconfirmedChild(fixture: SilentFixture | undefined) {
  const child = fixture?.handle?.child;
  return child && Bun.peek.status(child.exited) !== 'fulfilled'
    ? child
    : undefined;
}

async function checkMissingPid(fixture: SilentFixture, data?: PortalData) {
  try {
    const failure = await rejectionOf(
      runSilentFixture(fixture, 'setInterval(() => {}, 1000)', data),
    );
    if (failure instanceof AggregateError) throw failure;
    expect(failure).toBe(await rejectionOf(fixture.spawned));
    expect(failure.message).toBe(`fixture pid within ${SILENT_WATCHDOG_MS}ms`);
    expectSilentStopped(fixture);
    expect(existsSync(fixture.dataDirectory)).toBe(false);
  } catch (failure) {
    // Only rescue a child finishFixture missed. Repeating a cached stop or
    // removing a retained directory can hide the original cleanup failure.
    const child = unconfirmedChild(fixture);
    if (!child) throw failure;
    try {
      child.kill('SIGKILL');
      await withDeadline(child.exited, FORCE_EXIT_TIMEOUT_MS, 'fixture exit');
      rmSync(fixture.dataDirectory, { recursive: true, force: true });
    } catch (error) {
      throw new AggregateError([failure, error], 'fixture rescue failed', {
        cause: error,
      });
    }
    throw failure;
  }
}

function post(
  url: string,
  body: string,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    signal,
  });
}

describe('game-slice control endpoint', () => {
  test('a rejected spawn releases the control data without a handle', async () => {
    const db = tempDatabase({ prefix: 'health-control-' });
    try {
      const failure = await rejectionOf(
        startPortal(portalData(db.directory), 'health', { command: [] }),
      );
      expectDataDisposition(failure, db.directory);
      expect(failure.cause).toBeInstanceOf(TypeError);
    } finally {
      db.remove();
    }
  });

  test.each([
    { code: 0, keepReason: undefined },
    { code: 7, keepReason: 'Portal exit 7' },
  ])(
    'reports the control data disposition after exit $code before readiness',
    async ({ code, keepReason }) => {
      const db = tempDatabase({ prefix: 'switch-control-' });
      try {
        const failure = await rejectionOf(
          startPortal(portalData(db.directory), true, {
            command: [process.execPath, '-e', `process.exit(${code})`],
            readyTimeoutMs: EOF_READY_TIMEOUT_MS,
          }),
        );
        expect(failure.message).toContain('before listening');
        expectDataDisposition(failure, db.directory, keepReason);
      } finally {
        db.remove();
      }
    },
    realProcessTestTimeout({
      waitsMs: [EOF_READY_TIMEOUT_MS],
      cleanupMs: STOP_BUDGET_MS,
    }),
  );

  test.each([
    { reason: 'a rejected spawn', command: [], cause: expect.any(TypeError) },
    {
      reason: 'exit 0 before readiness',
      command: [process.execPath, '-e', 'process.exit(0)'],
      cause: expect.objectContaining({
        message: expect.stringContaining('before listening'),
      }),
    },
  ])(
    'releases fixture data without a PID after $reason',
    async ({ command, cause }) => {
      const db = tempDatabase();
      try {
        const failure = await rejectionOf(
          startPortal(fixtureData(db.directory), false, {
            command: [...command],
            readyTimeoutMs: EOF_READY_TIMEOUT_MS,
          }),
        );
        expect(failure).not.toBeInstanceOf(AggregateError);
        expect(failure.cause).toEqual(cause);
        expectDataDisposition(failure, db.directory);
      } finally {
        db.remove();
      }
    },
    realProcessTestTimeout({
      waitsMs: [EOF_READY_TIMEOUT_MS],
      cleanupMs: STOP_BUDGET_MS,
    }),
  );

  test(
    'reaps a Server named only on the final unterminated line and reports forced retention',
    async () => {
      // Own the stand-in Server here so a regression cannot leave it orphaned.
      await using resources = new AsyncDisposableStack();
      const db = tempDatabase();
      resources.defer(() => db.remove());
      const server = Bun.spawn([
        process.execPath,
        '-e',
        'setInterval(() => {}, 1000)',
      ]);
      resources.defer(async () => {
        server.kill('SIGKILL');
        await withDeadline(
          server.exited,
          FORCE_EXIT_TIMEOUT_MS,
          'fixture Server exit',
        );
      });
      const failure = await rejectionOf(
        startPortal(portalData(db.directory), true, {
          command: [
            process.execPath,
            '-e',
            `require('node:fs').writeSync(1, process.argv[1])`,
            JSON.stringify({ msg: 'server process ready', pid: server.pid }),
          ],
          readyTimeoutMs: EOF_READY_TIMEOUT_MS,
        }),
      );
      expect(failure.message).toContain('before listening');
      expect(isProcessAlive(server.pid)).toBe(false);
      expect(failure.message).toContain(
        `kept data dir ${db.directory} (forced`,
      );
      expect(existsSync(db.directory)).toBe(true);
    },
    realProcessTestTimeout({
      waitsMs: [EOF_READY_TIMEOUT_MS],
      cleanupMs: STOP_BUDGET_MS + FORCE_EXIT_TIMEOUT_MS,
    }),
  );

  test('preserves both errors in order when startup and cleanup throw synchronously', async () => {
    const startupError = new Error('fixture directory unavailable');
    const cleanupError = new Error('fixture cleanup failed');
    const data: PortalData = {
      get directory(): never {
        throw startupError;
      },
      cleanup(stop) {
        expect(stop).toBe('not spawned');
        throw cleanupError;
      },
    };
    const failure = await rejectionOf(startPortal(data, true));
    if (!(failure instanceof AggregateError)) throw failure;
    expect(failure.errors).toHaveLength(2);
    expect(failure.errors[0]).toBe(startupError);
    expect(failure.errors[1]).toBe(cleanupError);
    expect(failure.cause).toBe(cleanupError);
  });

  test(
    'reports both failures and retains the data when startup cleanup throws',
    async () => {
      const db = tempDatabase();
      const cleanupError = new Error('fixture cleanup failed');
      try {
        const data = portalData(db.directory, {
          afterStop() {
            throw cleanupError;
          },
        });
        const failure = await rejectionOf(
          startPortal(data, true, {
            command: [process.execPath, '-e', 'process.exit(0)'],
            readyTimeoutMs: EOF_READY_TIMEOUT_MS,
          }),
        );
        expect(failure).toBeInstanceOf(AggregateError);
        if (!(failure instanceof AggregateError)) throw failure;
        expect(failure.errors).toHaveLength(2);
        expect(failure.errors[0]).toBeInstanceOf(Error);
        expect(messageOf(failure.errors[0])).toContain('before listening');
        expect(failure.errors[1]).toBe(failure.cause);
        expect(failure.message).toContain('before listening');
        expect(failure.message).toContain(cleanupError.message);
        expect(failure.message).toContain(`kept data dir ${db.directory}`);
        expect(failure.cause).toMatchObject({ cause: cleanupError });
        if (!(failure.cause instanceof Error)) throw failure;
        expect(failure.cause.cause).toBe(cleanupError);
        expect(existsSync(db.directory)).toBe(true);
      } finally {
        db.remove();
      }
    },
    realProcessTestTimeout({
      waitsMs: [EOF_READY_TIMEOUT_MS],
      cleanupMs: STOP_BUDGET_MS,
    }),
  );

  test(
    'rejects EOF before listening while the child is alive',
    async () => {
      const dataDirectory = mkdtempSync(join(tmpdir(), 'control-eof-'));
      const pidPath = join(dataDirectory, 'pid');
      let handle: FixtureHandle | undefined;
      let testFailure: unknown;
      try {
        let failure: unknown;
        try {
          await startPortal(fixtureData(dataDirectory), false, {
            onSpawn(spawned) {
              handle = spawned;
            },
            command: [
              process.execPath,
              '-e',
              `
            const fs = require('node:fs');
            process.once('SIGTERM', () => process.exit(0));
            fs.writeFileSync(process.argv[1], String(process.pid));
            fs.closeSync(1);
            setInterval(() => {}, 1000);
          `,
              pidPath,
            ],
            readyTimeoutMs: EOF_READY_TIMEOUT_MS,
          });
        } catch (error) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(Error);
        const message = messageOf(failure);
        expect(message).toContain('before listening');
        expect(message).toContain(
          `kept data dir ${dataDirectory} (fixture PID check)`,
        );
        expect(existsSync(dataDirectory)).toBe(true);
        expect(isProcessAlive(Number(readFileSync(pidPath, 'utf8')))).toBe(
          false,
        );
      } catch (error) {
        testFailure = error;
        throw error;
      } finally {
        await finishFixture(dataDirectory, handle, testFailure);
      }
    },
    realProcessTestTimeout({
      waitsMs: [EOF_READY_TIMEOUT_MS],
      // The failed start runs the stop itself before it rejects.
      cleanupMs: STOP_BUDGET_MS + FORCE_EXIT_TIMEOUT_MS,
    }),
  );

  const silentTimeout = realProcessTestTimeout({
    waitsMs: [
      SILENT_WATCHDOG_MS,
      SILENT_WATCHDOG_MS,
      FIXTURE_SETTLE_TIMEOUT_MS,
    ],
    cleanupMs: STOP_BUDGET_MS + FORCE_EXIT_TIMEOUT_MS,
  });

  test(
    'bounds a listening read when the child prints no next chunk',
    () =>
      runSilentFixture(
        silentFixture(),
        `
        require('node:fs').writeFileSync(process.argv[1], String(process.pid));
        setInterval(() => {}, 1000);
      `,
      ),
    silentTimeout,
  );

  test(
    'stops a silent child that never writes its PID and preserves the wait error',
    () => checkMissingPid(silentFixture()),
    silentTimeout,
  );

  for (const fault of ['directory removal', 'cached stop']) {
    // Only the removal fault relies on chmod denying writes to the parent.
    // Root can bypass those bits, so it cannot reliably induce EACCES here.
    test.skipIf(fault === 'directory removal' && process.geteuid?.() === 0)(
      `preserves the PID wait and ${fault} errors after the silent child exits`,
      async () => {
        using cleanup = new DisposableStack();
        const parent = tempDatabase();
        let fixture: SilentFixture | undefined;
        cleanup.defer(() => {
          if (!unconfirmedChild(fixture)) parent.remove();
        });
        fixture = silentFixture(parent.directory);
        const stopError = new Error('fixture stop failed');
        let data: PortalData | undefined;
        if (fault === 'directory removal') {
          chmodSync(parent.directory, 0o500);
          cleanup.defer(() => chmodSync(parent.directory, 0o700));
        } else {
          data = portalData(fixture.dataDirectory, {
            afterStop() {
              throw stopError;
            },
          });
        }
        const failure = await rejectionOf(checkMissingPid(fixture, data));
        if (!(failure instanceof AggregateError)) throw failure;
        const handle = expectSilentStopped(fixture);
        const waitError = await rejectionOf(fixture.spawned);
        expect(waitError.message).toBe(
          `fixture pid within ${SILENT_WATCHDOG_MS}ms`,
        );
        expect(failure.errors).toHaveLength(2);
        expect(failure.errors[0]).toBe(waitError);
        expect(failure.errors[1]).toBe(failure.cause);
        if (fault === 'directory removal') {
          expect(failure.cause).toMatchObject({ code: 'EACCES' });
        } else {
          expect(failure.cause).toBe(await rejectionOf(handle.stop()));
          expect(failure.cause).toMatchObject({ cause: stopError });
        }
        expect(existsSync(fixture.dataDirectory)).toBe(true);
      },
      silentTimeout,
    );
  }

  test(
    'is off by default',
    () =>
      withPortal(false, async (portal) => {
        expect(portal.listeningUrl).toStartWith('ws://127.0.0.1:');
        expect(portal.grantedPids.length).toBeGreaterThan(0);
        expect(portal.controlUrl).toBeUndefined();
      }),
    realProcessTestTimeout({
      waitsMs: [READY_TIMEOUT_MS],
      cleanupMs: STOP_BUDGET_MS,
    }),
  );

  test.each([true, 'health'] as const)(
    'reports the event backlog over loopback GET only (control=%p)',
    (control) =>
      withPortal(control, async (portal) => {
        const url = portal.controlUrl;
        if (!url) throw new Error('missing control URL');
        expect(url).toStartWith('http://127.0.0.1:');
        expect(url).toEndWith(control === 'health' ? '/health' : '/switch');
        const health = new URL('/health', url);
        const signal = AbortSignal.timeout(CONTROL_TIMEOUT_MS);
        const response = await fetch(health, { signal });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          eventBacklog: {
            connections: 0,
            frames: 0,
            bytes: 0,
            backlogDisconnects: 0,
          },
        });
        const denied = await post(health.href, '{}', signal);
        expect(denied.status).toBe(405);
        expect(denied.headers.get('allow')).toBe('GET');
        if (control === 'health') {
          const attempt = await post(
            new URL('/switch', url).href,
            '{"version":"v2"}',
            signal,
          );
          expect(attempt.status).toBe(404);
        }
      }),
    realProcessTestTimeout({
      waitsMs: [READY_TIMEOUT_MS, CONTROL_TIMEOUT_MS],
      cleanupMs: STOP_BUDGET_MS,
    }),
  );

  test.each([
    { entry: PORTAL, duration: 'durationMs' },
    {
      entry: join(WORKSPACE, 'benchmarks/game/switch/portal.ts'),
      duration: 'durationNs',
    },
  ])(
    'keeps replacement errors out of the $duration control response',
    ({ entry, duration }) => {
      const command = [
        process.execPath,
        '-e',
        `
            import { IpcExecutor } from '@fokink/mud-core';
            const switchTo = IpcExecutor.prototype.switchTo;
            IpcExecutor.prototype.switchTo = function () {
              return switchTo.call(this, {
                spawn() { throw new Error('internal detail\\n    at fixture.ts:1:2'); },
              });
            };
            await import(process.argv[1]);
          `,
        entry,
      ];
      return withPortal(
        true,
        async (portal) => {
          if (!portal.controlUrl) throw new Error('missing control URL');
          const response = await post(
            portal.controlUrl,
            '{"version":"v2"}',
            AbortSignal.timeout(CONTROL_TIMEOUT_MS),
          );
          expect(response.status).toBe(500);
          expect(await response.json()).toEqual({
            ok: false,
            error: 'switch failed',
            [duration]: expect.any(Number),
            ...(entry === PORTAL
              ? { fromPid: portal.grantedPids[0], toPid: portal.grantedPids[0] }
              : {}),
          });
        },
        command,
      );
    },
    realProcessTestTimeout({
      waitsMs: [READY_TIMEOUT_MS, CONTROL_TIMEOUT_MS],
      cleanupMs: STOP_BUDGET_MS,
    }),
  );

  test(
    'refuses unknown paths, methods and bodies, and serialises switches',
    () =>
      withPortal(true, async (portal) => {
        const url = portal.controlUrl;
        expect(portal.listeningUrl).toStartWith('ws://127.0.0.1:');
        expect(url).toBeDefined();
        if (url === undefined) {
          throw new Error('expected the control address after readiness');
        }
        expect(url).toStartWith('http://127.0.0.1:');
        const other = url.replace(/\/switch$/, '/other');
        // One deadline for every control request, the winning switch included.
        const signal = AbortSignal.timeout(CONTROL_TIMEOUT_MS);
        expect((await fetch(other, { signal })).status).toBe(404);
        expect((await fetch(url, { signal })).status).toBe(405);
        expect((await post(url, 'not json', signal)).status).toBe(400);
        expect((await post(url, '{"version":"v9"}', signal)).status).toBe(400);

        // Five concurrent switches: one wins, the rest are refused.
        const statuses = await Promise.all(
          Array.from({ length: 5 }, () =>
            post(url, '{"version":"v2"}', signal),
          ),
        );
        const codes = statuses
          .map((response) => response.status)
          .toSorted((left, right) => left - right);
        expect(codes.filter((code) => code === 200)).toHaveLength(1);
        expect(codes.filter((code) => code === 409)).toHaveLength(4);
        const winner = statuses.find((response) => response.status === 200);
        const body: unknown = await winner?.json();
        expect(body).toMatchObject({ ok: true });
      }),
    realProcessTestTimeout({
      waitsMs: [READY_TIMEOUT_MS, CONTROL_TIMEOUT_MS],
      cleanupMs: STOP_BUDGET_MS,
    }),
  );
});
