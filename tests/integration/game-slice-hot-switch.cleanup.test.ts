import { describe, expect, spyOn, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { rejectionOf, withDeadline } from '@fokink/mud-test-support';

import {
  FORCE_EXIT_TIMEOUT_MS,
  PORTAL_READY_TIMEOUT_MS,
  SERVER_EXIT_TIMEOUT_MS,
} from '../../examples/game-slice/hot-switch/config.ts';
import {
  cleanUp,
  finish,
} from '../../examples/game-slice/hot-switch/lifecycle.ts';
import {
  awaitPortalReady,
  spawnPortal,
} from '../../examples/game-slice/hot-switch/portal.ts';
import type {
  PortalProcessHandle,
  RunningPortal,
} from '../../examples/game-slice/hot-switch/portal.ts';
import * as support from '../../examples/game-slice/hot-switch/support.ts';
import {
  finishChild,
  readProcessOutput,
  SETTLE_TIMEOUT_MS,
  WORKSPACE,
} from './support/game-slice-hot-switch.lifecycle.ts';
import { realProcessTestTimeout } from './support/two-process-harness.ts';

function trackFixture(
  child: PortalProcessHandle['child'],
  dataDirectory: string,
): PortalProcessHandle {
  // Keep the real stdout pump, killNow and EOF barrier, replacing only the entry point.
  const spawn = spyOn(Bun, 'spawn').mockReturnValueOnce(child);
  try {
    return spawnPortal(dataDirectory);
  } finally {
    spawn.mockRestore();
  }
}

describe('hot-switch drill lifecycle', () => {
  test.each([
    'unconfirmed',
    'null exit code',
    'nonzero exit',
    'forced',
    'survivor',
    'throw',
  ] as const)(
    'cleanup preserves data when stop reports %s',
    async (outcome) => {
      const dataDirectory = mkdtempSync(join(tmpdir(), 'drill-cleanup-'));
      let stops = 0;
      const portal: RunningPortal = {
        url: 'ws://127.0.0.1:1/',
        controlUrl: 'http://127.0.0.1:1/switch',
        initialPid: process.pid,
        notePid: () => undefined,
        killNow: () => undefined,
        stop: () => {
          stops += 1;
          if (outcome === 'throw') {
            return Promise.reject(new Error('stop failed'));
          }
          return Promise.resolve({
            exitCode:
              outcome === 'unconfirmed'
                ? undefined
                : outcome === 'null exit code'
                  ? null
                  : outcome === 'nonzero exit'
                    ? 1
                    : 0,
            forced: outcome === 'forced',
            pids: [process.pid],
            survivors: outcome === 'survivor' ? [process.pid] : [],
          });
        },
      };
      const output = spyOn(support, 'write').mockReturnValue(undefined);
      try {
        const problems = await cleanUp({
          run: undefined,
          portal,
          dataDirectory,
        });
        expect(stops).toBe(1);
        expect(existsSync(dataDirectory)).toBe(true);
        expect(problems.join('\n')).toContain(`preserved ${dataDirectory}`);
      } finally {
        output.mockRestore();
        rmSync(dataDirectory, { recursive: true, force: true });
      }
    },
  );

  const UNREADY_FIXTURE_EXIT_TIMEOUT_MS = 1000;

  test.each(['SIGKILL', 'exit 1'] as const)(
    'startup failure preserves data after %s despite clean stdout teardown',
    async (outcome) => {
      const dataDirectory = mkdtempSync(
        join(tmpdir(), 'drill-startup-failure-'),
      );
      const child = Bun.spawn({
        cmd: [
          process.execPath,
          '-e',
          outcome === 'SIGKILL'
            ? 'setInterval(() => {}, 1000)'
            : 'process.exit(1)',
        ],
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'inherit',
      });
      try {
        const spawned = trackFixture(child, dataDirectory);
        void spawned.ready.catch(() => undefined);
        if (outcome === 'exit 1') {
          // cleanUp calls killNow immediately; let the nonzero exit win first.
          await withDeadline(
            child.exited,
            UNREADY_FIXTURE_EXIT_TIMEOUT_MS,
            'natural Portal failure',
          );
          expect(child.exitCode).toBe(1);
          expect(child.signalCode).toBeNull();
        }
        const problems = await cleanUp({
          run: undefined,
          portal: undefined,
          process: spawned,
          dataDirectory,
          startupFailure: true,
        });
        if (outcome === 'SIGKILL') {
          expect(child.exitCode).toBeNull();
          expect(child.signalCode).toBe('SIGKILL');
        }
        expect(existsSync(dataDirectory)).toBe(true);
        expect(problems.join('\n')).toContain(`preserved ${dataDirectory}`);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
        await withDeadline(
          child.exited,
          UNREADY_FIXTURE_EXIT_TIMEOUT_MS,
          'startup failure fixture exit',
        );
        rmSync(dataDirectory, { recursive: true, force: true });
      }
    },
    realProcessTestTimeout({
      waitsMs: [
        UNREADY_FIXTURE_EXIT_TIMEOUT_MS,
        FORCE_EXIT_TIMEOUT_MS,
        SERVER_EXIT_TIMEOUT_MS,
      ],
      cleanupMs: UNREADY_FIXTURE_EXIT_TIMEOUT_MS,
    }),
  );

  test.each(['live Server', 'no Server'] as const)(
    'finish after an unready Portal exits zero (%s)',
    async (outcome) => {
      const dataDirectory = mkdtempSync(join(tmpdir(), 'drill-startup-zero-'));
      const previousExitCode = process.exitCode ?? 0;
      using output = spyOn(support, 'write').mockReturnValue(undefined);
      using errors = spyOn(support, 'writeError').mockReturnValue(undefined);
      let server: Bun.Subprocess<'ignore', 'ignore', 'inherit'> | undefined;
      let child: PortalProcessHandle['child'] | undefined;
      try {
        let line = '';
        if (outcome === 'live Server') {
          server = Bun.spawn({
            cmd: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
            stdin: 'ignore',
            stdout: 'ignore',
            stderr: 'inherit',
          });
          line = JSON.stringify({
            msg: 'server process ready',
            pid: server.pid,
          });
        }
        child = Bun.spawn({
          cmd: [process.execPath, '-e', 'console.log(process.argv[1])', line],
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'inherit',
        });
        await withDeadline(
          child.exited,
          UNREADY_FIXTURE_EXIT_TIMEOUT_MS,
          'unready Portal exit',
        );
        expect(child.exitCode).toBe(0);
        expect(child.signalCode).toBeNull();
        const handle = trackFixture(child, dataDirectory);
        const failure = await rejectionOf(awaitPortalReady(handle));
        expect(failure.message).toContain('portal stdout closed');
        expect(handle.grantedPid).toBeUndefined();
        if (server !== undefined) {
          expect([...handle.logPids]).toEqual([server.pid]);
          // Reap before finish: its second killNow cannot rediscover the forced exit.
          await withDeadline(
            server.exited,
            UNREADY_FIXTURE_EXIT_TIMEOUT_MS,
            'Server reaped at readiness failure',
          );
          expect(server.exitCode).toBeNull();
          expect(server.signalCode).toBe('SIGKILL');
        }
        await finish({
          run: undefined,
          portal: undefined,
          process: handle,
          dataDirectory,
          elapsedMs: 1,
          preRunFailure: failure.message,
        });
        expect(process.exitCode).toBe(1);
        if (server !== undefined) {
          expect(existsSync(dataDirectory)).toBe(true);
          expect(errors.mock.calls.flat().join('\n')).toContain(
            `preserved ${dataDirectory}`,
          );
          expect(output).not.toHaveBeenCalledWith(
            `cleanup: removed ${dataDirectory}`,
          );
        } else {
          expect(existsSync(dataDirectory)).toBe(false);
          expect(errors).not.toHaveBeenCalled();
          expect(output).toHaveBeenCalledWith(
            `cleanup: removed ${dataDirectory}`,
          );
        }
      } finally {
        process.exitCode = previousExitCode;
        for (const fixture of [child, server]) {
          if (fixture?.exitCode === null && fixture.signalCode === null) {
            fixture.kill('SIGKILL');
          }
        }
        await withDeadline(
          Promise.all([child?.exited, server?.exited]),
          UNREADY_FIXTURE_EXIT_TIMEOUT_MS,
          'startup fixtures exit',
        );
        rmSync(dataDirectory, { recursive: true, force: true });
      }
    },
    realProcessTestTimeout({
      waitsMs: [
        2 * UNREADY_FIXTURE_EXIT_TIMEOUT_MS,
        PORTAL_READY_TIMEOUT_MS,
        2 * FORCE_EXIT_TIMEOUT_MS, // awaitPortalReady and finish each wait for EOF.
        SERVER_EXIT_TIMEOUT_MS,
      ],
      cleanupMs: UNREADY_FIXTURE_EXIT_TIMEOUT_MS,
    }),
  );

  test(
    'cleanup preserves data before readiness if the spawned exit is unconfirmed',
    async () => {
      const dataDirectory = mkdtempSync(join(tmpdir(), 'drill-unready-'));
      const child = Bun.spawn({
        cmd: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'inherit',
      });
      const spawned: PortalProcessHandle = {
        child,
        logPids: new Set(),
        grantedPid: undefined,
        ready: Promise.resolve({ url: '', controlUrl: '' }),
        pump: Promise.resolve(),
        forcedServerCleanup: false,
        killNow: () => child.kill('SIGKILL'),
        waitExited: () => Promise.resolve(false),
      };
      try {
        const problems = await cleanUp({
          run: undefined,
          portal: undefined,
          process: spawned,
          dataDirectory,
        });
        expect(existsSync(dataDirectory)).toBe(true);
        expect(problems.join('\n')).toContain(`preserved ${dataDirectory}`);
      } finally {
        if (child.exitCode === null) {
          child.kill('SIGKILL');
        }
        await withDeadline(
          child.exited,
          UNREADY_FIXTURE_EXIT_TIMEOUT_MS,
          'unready fixture exit',
        );
        rmSync(dataDirectory, { recursive: true, force: true });
      }
    },
    realProcessTestTimeout({
      waitsMs: [],
      cleanupMs: UNREADY_FIXTURE_EXIT_TIMEOUT_MS,
    }),
  );

  test('the default Server-exit deadline is five seconds', () => {
    expect(SERVER_EXIT_TIMEOUT_MS).toBe(5000);
  });

  const ABORT_SERVER_EXIT_TIMEOUT_MS = 50;
  const ABORT_WATCHDOG_MS = ABORT_SERVER_EXIT_TIMEOUT_MS + 1000;

  test.each(['unconfirmed', 'survivor', 'throw'] as const)(
    'abort preserves data when exit is %s',
    async (outcome) => {
      const dataDirectory = mkdtempSync(join(tmpdir(), 'drill-abort-'));
      const dataPath = join(dataDirectory, 'preserved.txt');
      writeFileSync(dataPath, 'preserve this data');
      const code = `
        const config = await import(process.argv[4]);
        const { mock } = await import('bun:test');
        mock.module(process.argv[4], () => ({
          ...config,
          SERVER_EXIT_TIMEOUT_MS: Number(process.argv[5]),
        }));
        const { abortNow } = await import(process.argv[1]);
        const outcome = process.argv[3];
        await abortNow({
          dataDirectory: process.argv[2],
          portal: () => undefined,
          process: () => ({
            logPids: new Set(outcome === 'survivor' ? [process.pid] : []),
            killNow: () => {},
            waitExited: () => outcome === 'throw'
              ? Promise.reject(new Error('exit observation failed'))
              : Promise.resolve(outcome === 'survivor'),
          }),
        }, 'test abort', 7);
      `;
      const deadline = Date.now() + ABORT_WATCHDOG_MS;
      const output = new AbortController();
      let pumps: Promise<PromiseSettledResult<string>[]> = Promise.resolve([]);
      let failure: unknown;
      const child = Bun.spawn({
        cmd: [
          process.execPath,
          '-e',
          code,
          join(WORKSPACE, 'examples/game-slice/hot-switch/lifecycle.ts'),
          dataDirectory,
          outcome,
          join(WORKSPACE, 'examples/game-slice/hot-switch/config.ts'),
          String(ABORT_SERVER_EXIT_TIMEOUT_MS),
        ],
        stdout: 'ignore',
        stderr: 'pipe',
      });
      try {
        const stderr = readProcessOutput(child.stderr, deadline - Date.now(), {
          signal: output.signal,
        });
        pumps = Promise.allSettled([stderr]);
        expect(
          await withDeadline(
            child.exited,
            Math.max(1, deadline - Date.now()),
            'abort exit',
          ),
        ).toBe(7);
        expect(existsSync(dataDirectory)).toBe(true);
        expect(readFileSync(dataPath, 'utf8')).toBe('preserve this data');
        const diagnostic = await withDeadline(
          stderr,
          Math.max(1, deadline - Date.now()),
          'abort stderr',
        );
        expect(diagnostic).toContain(`preserved ${dataDirectory}`);
        expect(diagnostic).toContain(
          `abort: exits unconfirmed; preserved ${dataDirectory}`,
        );
        expect(diagnostic).toContain(
          {
            unconfirmed: 'abort: the Portal did not exit within its bound',
            survivor: `abort: Server pid(s) still alive: ${child.pid}`,
            throw: 'abort: cleanup failed: exit observation failed',
          }[outcome],
        );
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        await finishChild(child, output, pumps, {
          directory: dataDirectory,
          failure,
        });
      }
    },
    realProcessTestTimeout({
      waitsMs: [ABORT_WATCHDOG_MS],
      cleanupMs: SETTLE_TIMEOUT_MS,
    }),
  );
});
