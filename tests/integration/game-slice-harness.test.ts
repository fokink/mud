import { describe, expect, spyOn, test, vi } from 'bun:test';
import { existsSync } from 'node:fs';

import {
  isProcessAlive,
  rejectionOf,
  tempDatabase,
  withDeadline,
} from '@fokink/mud-test-support';

import { waitForProcessExits } from './support/process-exit.ts';

import {
  cleanupPortal,
  cleanupPortalBudgetMs,
  startPortal,
  startPortalBudgetMs,
  stopBudgetMs,
} from './support/game-slice-harness.ts';
import type { RunningPortal } from './support/game-slice-harness.ts';
import {
  killPids,
  realProcessTestTimeout,
} from './support/two-process-harness.ts';

const FIXTURE_EXIT_TIMEOUT_MS = 1000;
const STARTUP_EXIT_TIMEOUT_MS = 100;
const SURVIVOR_EXIT_TIMEOUT_MS = 20;
const REMOVAL_EXIT_TIMEOUT_MS = 1000;
const ORPHAN_EXIT_TIMEOUT_MS = 50;
const NOISY_READY_TIMEOUT_MS = 250;

describe('game slice Portal budgets', () => {
  test('each harness wait is the sum of its own deadlines', () => {
    // SIGTERM exit 20s, Server exits 5s, output pumps 2s.
    expect(stopBudgetMs()).toBe(27_000);
    expect(stopBudgetMs(50)).toBe(2100);
    // SIGKILL exit 5s, Server exits 5s, output pumps 2s.
    expect(cleanupPortalBudgetMs()).toBe(12_000);
    expect(cleanupPortalBudgetMs(20)).toBe(2040);
    // Readiness and Server pid, then SIGTERM, SIGKILL, drain and Server reap.
    expect(startPortalBudgetMs()).toBe(20_000 + 5000 + 35_250 + 12_000);
    expect(startPortalBudgetMs(100)).toBe(27_300);
  });
});

describe('game slice Portal lifecycle checks', () => {
  test('process exit waits for the kernel reaping event', async () => {
    const child = Bun.spawn({
      cmd: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    });
    try {
      child.kill('SIGKILL');
      await waitForProcessExits(
        [child.pid],
        FIXTURE_EXIT_TIMEOUT_MS,
        'child exit',
      );
      expect(isProcessAlive(child.pid)).toBe(false);
    } finally {
      child.kill('SIGKILL');
      await withDeadline(
        child.exited,
        FIXTURE_EXIT_TIMEOUT_MS,
        'child exit cleanup',
      );
    }
  });

  test('a synchronous spawn failure still releases the supplied data', async () => {
    const database = tempDatabase({ prefix: 'mud-game-slice-spawn-' });
    try {
      const error = await rejectionOf(
        startPortal(database.directory, {
          command: [],
          remove: () => database.remove(),
        }),
      );
      expect(error).toBeInstanceOf(TypeError);
      expect(existsSync(database.directory)).toBe(false);
    } finally {
      database.remove();
    }
  });

  test.each([
    { script: 'process.exit(0)', reason: undefined },
    { script: 'process.exit(7)', reason: 'Portal exit 7' },
    {
      script: "process.kill(process.pid, 'SIGTERM')",
      reason: 'Portal exit 143',
    },
  ])(
    'startup EOF after $script reports the disposition and only removes on a clean exit',
    async ({ script, reason }) => {
      const database = tempDatabase({ prefix: 'mud-game-slice-startup-' });
      try {
        const error = await rejectionOf(
          startPortal(database.directory, {
            command: [process.execPath, '-e', script],
            exitTimeoutMs: STARTUP_EXIT_TIMEOUT_MS,
            remove: () => database.remove(),
          }),
        );
        expect(error.message).toContain(
          'portal stdout closed before the listening line',
        );
        expect(error.message).toContain(
          reason === undefined
            ? `removed data dir ${database.directory}`
            : `kept data dir ${database.directory} (${reason})`,
        );
        expect(existsSync(database.directory)).toBe(reason !== undefined);
      } finally {
        database.remove();
      }
    },
    realProcessTestTimeout({
      waitsMs: [startPortalBudgetMs(STARTUP_EXIT_TIMEOUT_MS)],
      cleanupMs: 0,
    }),
  );

  test.each(['clean', 'keep', 'forced'])(
    'startup EOF stops a live Portal before deciding whether to keep data (%s)',
    async (mode) => {
      const database = tempDatabase({ prefix: 'mud-game-slice-startup-stop-' });
      let pid = 0;
      const aliveAtDecision: boolean[] = [];
      try {
        const error = await rejectionOf(
          startPortal(database.directory, {
            // Closing stdout only once the signal handler is installed makes
            // startup fail without racing the child against a short deadline.
            command: [
              process.execPath,
              '-e',
              `import { closeSync, writeSync } from 'node:fs';
               process.on('SIGTERM', () => {
                 if (process.argv[1] !== 'forced') process.exit(0);
               });
               writeSync(1, process.pid + '\\n');
               closeSync(1);
               setInterval(() => {}, 1000);`,
              mode,
            ],
            onStartupLine: (line) => {
              pid = Number(line);
            },
            exitTimeoutMs: STARTUP_EXIT_TIMEOUT_MS,
            remove: () => database.remove(),
            keepReason() {
              aliveAtDecision.push(isProcessAlive(pid));
              return mode === 'keep' ? 'fault injection' : undefined;
            },
          }),
        );
        expect(pid).toBeGreaterThan(0);
        expect(aliveAtDecision).toEqual([false]);
        expect(isProcessAlive(pid)).toBe(false);
        expect(error.message).toContain(
          'portal stdout closed before the listening line',
        );
        expect(error.message).toContain(
          `${mode === 'clean' ? 'removed' : 'kept'} data dir ${database.directory}`,
        );
        if (mode === 'keep')
          expect(error.message).toContain('(fault injection)');
        if (mode === 'forced') expect(error.message).toContain('forced stop');
        expect(existsSync(database.directory)).toBe(mode !== 'clean');
      } finally {
        if (pid > 0 && isProcessAlive(pid)) {
          process.kill(pid, 'SIGKILL');
          await waitForProcessExits(
            [pid],
            FIXTURE_EXIT_TIMEOUT_MS,
            'startup Portal',
          );
        }
        database.remove();
      }
    },
    realProcessTestTimeout({
      waitsMs: [startPortalBudgetMs(STARTUP_EXIT_TIMEOUT_MS)],
      cleanupMs: FIXTURE_EXIT_TIMEOUT_MS,
    }),
  );

  test.each(['remove', 'keepReason'])(
    'startup failure and a failing %s report both causes and the retained directory',
    async (operation) => {
      const database = tempDatabase({
        prefix: 'mud-game-slice-startup-cleanup-',
      });
      const cleanupFailure = new Error(`${operation} failed`);
      const fail = (): never => {
        throw cleanupFailure;
      };
      try {
        const error = await rejectionOf(
          startPortal(database.directory, {
            command: [process.execPath, '-e', 'process.exit(0)'],
            exitTimeoutMs: STARTUP_EXIT_TIMEOUT_MS,
            remove: operation === 'remove' ? fail : () => database.remove(),
            keepReason: operation === 'keepReason' ? fail : undefined,
          }),
        );
        if (!(error instanceof AggregateError)) throw error;
        expect(error.errors).toHaveLength(2);
        expect(error.errors[0].message).toContain(
          'portal stdout closed before the listening line',
        );
        expect(error.errors[1].cause).toBe(cleanupFailure);
        expect(error.message).toContain(error.errors[0].message);
        expect(error.message).toContain(cleanupFailure.message);
        expect(error.message).toContain(`kept data dir ${database.directory}`);
        expect(existsSync(database.directory)).toBe(true);
      } finally {
        database.remove();
      }
    },
    realProcessTestTimeout({
      waitsMs: [startPortalBudgetMs(STARTUP_EXIT_TIMEOUT_MS)],
      cleanupMs: 0,
    }),
  );

  test.each(['clean', 'orphan'])(
    'a throwing startup observer fails once but still drains stdout on SIGTERM (%s)',
    async (mode) => {
      const database = tempDatabase({ prefix: 'mud-startup-observer-' });
      const failure = new Error('startup observer failed');
      const observed: string[] = [];
      let replacement: Bun.Subprocess | undefined;
      try {
        if (mode === 'orphan') {
          replacement = Bun.spawn({
            cmd: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
            stdin: 'ignore',
            stdout: 'ignore',
            stderr: 'ignore',
          });
        }
        const error = await rejectionOf(
          startPortal(database.directory, {
            // The listening line must not call the failed observer again. Only
            // SIGTERM reveals the replacement PID, with no trailing newline.
            command: [
              process.execPath,
              '-e',
              `import { writeSync } from 'node:fs';
               process.on('SIGTERM', () => {
                 if (process.argv[1]) writeSync(1, JSON.stringify({
                   msg: 'replacement server ready', pid: Number(process.argv[1]),
                 }));
                 process.exit(0);
               });
               writeSync(1, process.pid + '\\nportal: listening on ws://127.0.0.1:1/\\n');
               setInterval(() => {}, 1000);`,
              replacement?.pid.toString() ?? '',
            ],
            onStartupLine(line) {
              observed.push(line);
              throw failure;
            },
            exitTimeoutMs: FIXTURE_EXIT_TIMEOUT_MS,
            remove: () => database.remove(),
          }),
        );
        expect(error.cause).toBe(failure);
        expect(observed).toHaveLength(1);
        const portalPid = Number(observed[0]);
        expect(portalPid).toBeGreaterThan(0);
        expect(isProcessAlive(portalPid)).toBe(false);
        if (replacement !== undefined) {
          expect(isProcessAlive(replacement.pid)).toBe(false);
          expect(error.message).toContain(
            `kept data dir ${database.directory} (forced stop`,
          );
        } else {
          expect(error.message).toContain(
            `removed data dir ${database.directory}`,
          );
        }
        expect(existsSync(database.directory)).toBe(replacement !== undefined);
      } finally {
        const portalPid = Number(observed[0]);
        const needsPortalReap =
          Number.isSafeInteger(portalPid) &&
          portalPid > 0 &&
          isProcessAlive(portalPid);
        try {
          if (needsPortalReap) {
            killPids([portalPid]);
            await waitForProcessExits(
              [portalPid],
              FIXTURE_EXIT_TIMEOUT_MS,
              'startup observer Portal exit',
            );
          }
        } finally {
          if (replacement !== undefined) {
            replacement.kill('SIGKILL');
            await withDeadline(
              replacement.exited,
              FIXTURE_EXIT_TIMEOUT_MS,
              'replacement Server exit',
            );
          }
        }
        // Preserve the orphan scene if the harness failed to stop the Portal.
        if (!needsPortalReap || replacement === undefined) database.remove();
      }
    },
    realProcessTestTimeout({
      waitsMs: [startPortalBudgetMs(FIXTURE_EXIT_TIMEOUT_MS)],
      cleanupMs: 2 * FIXTURE_EXIT_TIMEOUT_MS,
    }),
  );

  test.each(['clean', 'orphan'])(
    'startup keeps one ready deadline and drains final PID lines on SIGTERM (%s)',
    async (mode) => {
      const database = tempDatabase({
        prefix: 'mud-noisy-startup-',
      });
      const orphan =
        mode === 'orphan'
          ? Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'])
          : undefined;
      try {
        const secondLine = Promise.withResolvers<void>();
        const printed = withDeadline(
          secondLine.promise,
          FIXTURE_EXIT_TIMEOUT_MS,
          'second startup line',
        );
        const lineDelayMs = 100;
        let failure: Promise<Error>;
        vi.useFakeTimers();
        try {
          failure = rejectionOf(
            startPortal(database.directory, {
              command: [
                process.execPath,
                '-e',
                `
                process.on('SIGTERM', () => {
                  if (process.argv[1]) console.log(JSON.stringify({
                    msg: 'replacement server ready', pid: Number(process.argv[1]),
                  }));
                  process.exit(0);
                });
                console.log('starting but not ready');
                console.log('still starting');
                setTimeout(() => process.exit(0), 1500);
              `,
                orphan?.pid.toString() ?? '',
              ],
              onStartupLine(line) {
                if (line === 'starting but not ready')
                  vi.advanceTimersByTime(lineDelayMs);
                if (line === 'still starting') secondLine.resolve();
              },
              readyTimeoutMs: NOISY_READY_TIMEOUT_MS,
              exitTimeoutMs: FIXTURE_EXIT_TIMEOUT_MS,
              remove: () => database.remove(),
            }),
          );
          await printed;
          // After the second line a fresh per-read budget would still have 100ms left.
          vi.advanceTimersByTime(NOISY_READY_TIMEOUT_MS - lineDelayMs);
        } finally {
          vi.useRealTimers();
        }
        const error = await failure;
        expect(error.cause).toEqual(
          new Error(`portal listening line within ${NOISY_READY_TIMEOUT_MS}ms`),
        );
        if (orphan !== undefined) {
          expect(isProcessAlive(orphan.pid)).toBe(false);
          expect(error.message).toContain(
            `kept data dir ${database.directory} (forced stop`,
          );
        } else {
          expect(error.message).toContain(
            `removed data dir ${database.directory}`,
          );
        }
        expect(existsSync(database.directory)).toBe(orphan !== undefined);
      } finally {
        if (orphan !== undefined) {
          orphan.kill('SIGKILL');
          await withDeadline(
            orphan.exited,
            FIXTURE_EXIT_TIMEOUT_MS,
            'late Server exit',
          );
        }
        database.remove();
      }
    },
    realProcessTestTimeout({
      waitsMs: [
        FIXTURE_EXIT_TIMEOUT_MS,
        startPortalBudgetMs(FIXTURE_EXIT_TIMEOUT_MS, NOISY_READY_TIMEOUT_MS),
      ],
      cleanupMs: FIXTURE_EXIT_TIMEOUT_MS,
    }),
  );

  test('confirmed exits permit removal and do not swallow a removal error', async () => {
    const failure = new Error('remove failed');
    let removed = 0;
    let forced = false;
    const child = {
      exited: Promise.resolve(0),
      kill: () => {
        forced = true;
      },
    };
    await cleanupPortal(child, [], 'fixture-data', {
      stop: () => Promise.resolve(0),
      remove: () => {
        removed += 1;
      },
    });
    expect(removed).toBe(1);
    expect(forced).toBe(false);
    const error = await rejectionOf(
      cleanupPortal(child, [], 'fixture-data', {
        remove: () => {
          throw failure;
        },
      }),
    );
    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof AggregateError)) {
      throw error;
    }
    expect(error.errors).toEqual([failure]);
  });

  test('a non-zero Portal exit is reported and keeps the data', async () => {
    let removed = false;
    const error = await rejectionOf(
      cleanupPortal(
        {
          exited: Promise.resolve(1),
          kill: () => undefined,
        },
        [],
        'fixture-data',
        {
          stop: () => Promise.resolve(1),
          remove: () => {
            removed = true;
          },
        },
      ),
    );
    expect(removed).toBe(false);
    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof AggregateError)) {
      throw error;
    }
    expect(error.errors.map(String)).toEqual([
      'Error: Portal did not exit normally: 1',
    ]);
    expect(error.message).toBe('Portal cleanup failed; preserved fixture-data');
  });

  test('cleanup refuses removal when the forced Portal exit is unconfirmed', async () => {
    const database = tempDatabase({ prefix: 'mud-game-slice-unconfirmed-' });
    const failure = new Error('primary failure');
    let removed = false;
    vi.useFakeTimers();
    try {
      const failureOfCleanup = rejectionOf(
        cleanupPortal(
          {
            exited: new Promise<number>(() => undefined),
            kill: () => undefined,
          },
          [],
          database.directory,
          {
            exitTimeoutMs: 20,
            failure,
            remove: () => {
              removed = true;
            },
          },
        ),
      );
      vi.advanceTimersByTime(20);
      const error = await failureOfCleanup;
      expect(removed).toBe(false);
      expect(error).toBeInstanceOf(AggregateError);
      if (!(error instanceof AggregateError)) {
        throw error;
      }
      expect(error.errors).toContain(failure);
      expect(error.errors.map(String).join('\n')).toContain(
        'Portal exit unconfirmed',
      );
      expect(error.message).toContain(`preserved ${database.directory}`);
    } finally {
      vi.useRealTimers();
      database.remove();
    }
  });

  test(
    'cleanup refuses removal while a Server remains alive after fallback',
    async () => {
      const database = tempDatabase({ prefix: 'mud-game-slice-survivor-' });
      const server = Bun.spawn({
        cmd: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      });
      const kill = process.kill.bind(process);
      const killProbe = spyOn(process, 'kill').mockImplementation(
        (pid, signal) =>
          pid === server.pid && signal === 'SIGKILL' ? true : kill(pid, signal),
      );
      let removed = false;
      try {
        const error = await rejectionOf(
          cleanupPortal(
            {
              exited: Promise.resolve(0),
              kill: () => undefined,
            },
            [server.pid],
            database.directory,
            {
              exitTimeoutMs: SURVIVOR_EXIT_TIMEOUT_MS,
              remove: () => {
                removed = true;
              },
            },
          ),
        );
        expect(removed).toBe(false);
        expect(error).toBeInstanceOf(AggregateError);
        if (!(error instanceof AggregateError)) {
          throw error;
        }
        expect(error.errors.map(String).join('\n')).toContain(
          `Server exits unconfirmed: ${server.pid}`,
        );
        expect(error.message).toContain(`preserved ${database.directory}`);
        expect(isProcessAlive(server.pid)).toBe(true);
      } finally {
        killProbe.mockRestore();
        server.kill('SIGKILL');
        await withDeadline(
          server.exited,
          FIXTURE_EXIT_TIMEOUT_MS,
          'survivor fixture exit',
        );
        database.remove();
      }
    },
    realProcessTestTimeout({
      waitsMs: [cleanupPortalBudgetMs(SURVIVOR_EXIT_TIMEOUT_MS)],
      cleanupMs: FIXTURE_EXIT_TIMEOUT_MS,
    }),
  );

  test(
    'cleanup removes data with the remove given to startPortal once exits are confirmed',
    async () => {
      const database = tempDatabase({ prefix: 'mud-game-slice-remove-' });
      try {
        const portal = await startPortal(database.directory, {
          command: [
            process.execPath,
            '-e',
            `
          process.on('SIGTERM', () => process.exit(0));
          console.log(JSON.stringify({ msg: 'server ready', pid: process.pid }));
          console.log('portal: listening on ws://127.0.0.1:1/');
          setInterval(() => {}, 1000);
        `,
          ],
          exitTimeoutMs: REMOVAL_EXIT_TIMEOUT_MS,
          remove: () => database.remove(),
        });
        await portal.cleanup();
        expect(existsSync(database.directory)).toBe(false);
      } finally {
        database.remove();
      }
    },
    realProcessTestTimeout({
      waitsMs: [
        startPortalBudgetMs(REMOVAL_EXIT_TIMEOUT_MS),
        stopBudgetMs(REMOVAL_EXIT_TIMEOUT_MS),
        cleanupPortalBudgetMs(REMOVAL_EXIT_TIMEOUT_MS),
      ],
      cleanupMs: 0,
    }),
  );

  test(
    'a successful Portal exit cannot hide a surviving Server behind fallback cleanup',
    async () => {
      const database = tempDatabase({ prefix: 'mud-game-slice-orphan-' });
      const server = Bun.spawn({
        cmd: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      });
      let portal: RunningPortal | undefined;
      try {
        portal = await startPortal(database.directory, {
          command: [
            process.execPath,
            '-e',
            `
          process.on('SIGTERM', () => process.exit(0));
          console.log(JSON.stringify({ msg: 'server ready', pid: Number(process.argv[1]) }));
          console.log('portal: listening on ws://127.0.0.1:1/');
          setInterval(() => {}, 1000);
        `,
            String(server.pid),
          ],
          exitTimeoutMs: ORPHAN_EXIT_TIMEOUT_MS,
          remove: () => database.remove(),
        });
        const error = await rejectionOf(portal.stop());
        expect(error.message).toContain('Server exits unconfirmed');
        expect(isProcessAlive(server.pid)).toBe(true);
        expect(existsSync(database.directory)).toBe(true);
        // As in the game slice body, the stop() rejection becomes the failure.
        const cleanupError = await rejectionOf(portal.cleanup(error));
        expect(cleanupError).toBeInstanceOf(AggregateError);
        if (!(cleanupError instanceof AggregateError)) {
          throw cleanupError;
        }
        expect(
          cleanupError.errors.filter((item) => item === error),
        ).toHaveLength(1);
        expect(cleanupError.message).toContain(
          `preserved ${database.directory}`,
        );
        await withDeadline(
          server.exited,
          FIXTURE_EXIT_TIMEOUT_MS,
          'fallback Server exit',
        );
        expect(isProcessAlive(server.pid)).toBe(false);
        expect(existsSync(database.directory)).toBe(true);
      } finally {
        server.kill('SIGKILL');
        await withDeadline(
          server.exited,
          FIXTURE_EXIT_TIMEOUT_MS,
          'orphan fixture Server exit',
        );
        if (portal !== undefined) {
          if (portal.process.exitCode === null) {
            portal.process.kill('SIGKILL');
          }
          await withDeadline(
            portal.process.exited,
            FIXTURE_EXIT_TIMEOUT_MS,
            'orphan fixture Portal exit',
          );
        }
        database.remove();
      }
    },
    realProcessTestTimeout({
      waitsMs: [
        startPortalBudgetMs(ORPHAN_EXIT_TIMEOUT_MS),
        stopBudgetMs(ORPHAN_EXIT_TIMEOUT_MS),
        // `cleanup(error)` reuses the rejected stop(), so only its forced half runs.
        cleanupPortalBudgetMs(ORPHAN_EXIT_TIMEOUT_MS),
        FIXTURE_EXIT_TIMEOUT_MS,
      ],
      cleanupMs: 2 * FIXTURE_EXIT_TIMEOUT_MS,
    }),
  );
});
