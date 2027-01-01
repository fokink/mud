import { join } from 'node:path';

import {
  isProcessAlive,
  isRecord,
  withDeadline,
} from '@fokink/mud-test-support';

import { portalData } from '../../../benchmarks/game/cleanup.ts';
import {
  createPortalStop,
  failStart,
  portalStopBudgetMs,
  pumpLines,
} from '../../../benchmarks/game/support.ts';
import { parsePortalLine } from '../../../examples/game-slice/src/portal-log.ts';
import { waitForProcessExits } from './process-exit.ts';

/**
 * End-to-end slice over the real two-process path: `startPortal` spawns
 * `examples/game-slice/src/portal.ts`, which spawns the real Server entry. The
 * data directory is temporary and the port is OS-assigned (`PORTAL_PORT=0`);
 * the Portal prints the address and `startPortal` parses it.
 */
const PORTAL_ENTRY = join(
  import.meta.dir,
  '..',
  '..',
  '..',
  'examples',
  'game-slice',
  'src',
  'portal.ts',
);
const READY_TIMEOUT_MS = 20_000;
const PORTAL_EXIT_TIMEOUT_MS = 20_000;
export const FORCE_EXIT_TIMEOUT_MS = 5000;
const SERVER_EXIT_TIMEOUT_MS = 5000;
const SERVER_PID_TIMEOUT_MS = 5000;
const PUMP_DRAIN_TIMEOUT_MS = 2000;
const STDERR_TAIL_LINES = 20;

/** The exit waits `exitTimeoutMs` replaces, shared by the harness and its budgets. */
function exitWaitsMs(exitTimeoutMs: number | undefined): {
  graceful: number;
  forced: number;
  server: number;
} {
  return {
    graceful: exitTimeoutMs ?? PORTAL_EXIT_TIMEOUT_MS,
    forced: exitTimeoutMs ?? FORCE_EXIT_TIMEOUT_MS,
    server: exitTimeoutMs ?? SERVER_EXIT_TIMEOUT_MS,
  };
}

/** Worst case of `startPortal`, including the cleanup its failure path runs. */
export function startPortalBudgetMs(
  exitTimeoutMs?: number,
  readyTimeoutMs = READY_TIMEOUT_MS,
): number {
  return (
    readyTimeoutMs +
    SERVER_PID_TIMEOUT_MS +
    (exitTimeoutMs ?? portalStopBudgetMs()) +
    cleanupPortalBudgetMs(exitTimeoutMs)
  );
}

/** Worst case of `RunningPortal.stop()`; later calls reuse the first. */
export function stopBudgetMs(exitTimeoutMs?: number): number {
  const waits = exitWaitsMs(exitTimeoutMs);
  return waits.graceful + waits.server + PUMP_DRAIN_TIMEOUT_MS;
}

/**
 * Worst case of `cleanupPortal` once its `stop` has settled.
 * `RunningPortal.cleanup()` also spends `stopBudgetMs` unless the test body
 * already did.
 */
export function cleanupPortalBudgetMs(exitTimeoutMs?: number): number {
  const waits = exitWaitsMs(exitTimeoutMs);
  return waits.forced + waits.server + PUMP_DRAIN_TIMEOUT_MS;
}

export interface RunningPortal {
  readonly process: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
  readonly url: string;
  readonly lines: string[];
  readonly serverPids: number[];
  readonly stderrLines: string[];
  /** Checks the framework's own shutdown without forcibly reaping its Servers. */
  stop(): Promise<number>;
  cleanup(failure?: unknown): Promise<void>;
}

interface CleanupOptions {
  readonly failure?: unknown;
  /** Explicitly preserve a scene even after every process has exited cleanly. */
  readonly keepReason?: () => string | undefined;
  readonly remove?: () => void;
}

async function waitForExit(
  child: Pick<Bun.Subprocess, 'exited'>,
  timeoutMs: number,
): Promise<number | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
    }, timeoutMs);
  });
  try {
    return await Promise.race([child.exited, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function cleanupPortal(
  child: Pick<Bun.Subprocess, 'exited' | 'kill'>,
  serverPids: readonly number[],
  dataDirectory: string,
  options: CleanupOptions & {
    exitTimeoutMs?: number;
    stop?: () => Promise<number>;
    pumps?: readonly Promise<unknown>[];
  } = {},
): Promise<void> {
  const problems: unknown[] = [];
  const waits = exitWaitsMs(options.exitTimeoutMs);
  let portalExitConfirmed = false;
  if (options.stop !== undefined) {
    try {
      const code = await options.stop();
      portalExitConfirmed = true;
      if (code !== 0) {
        problems.push(new Error(`Portal did not exit normally: ${code}`));
      }
    } catch (error) {
      problems.push(error);
    }
  }
  try {
    if (!portalExitConfirmed) child.kill('SIGKILL');
    if ((await waitForExit(child, waits.forced)) === undefined) {
      problems.push(new Error('Portal exit unconfirmed'));
    }
  } catch (error) {
    problems.push(error);
  }
  for (const pid of serverPids) {
    if (isProcessAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        if (!(isRecord(error) && error.code === 'ESRCH')) {
          problems.push(error);
        }
      }
    }
  }
  try {
    await waitForProcessExits(
      serverPids,
      waits.server,
      'Server exit during cleanup',
    );
  } catch (error) {
    problems.push(error);
  }
  try {
    await withDeadline(
      Promise.all(options.pumps ?? []),
      PUMP_DRAIN_TIMEOUT_MS,
      'Portal output pumps',
    );
  } catch (error) {
    problems.push(error);
  }
  const survivors = serverPids.filter(isProcessAlive);
  if (survivors.length > 0) {
    problems.push(
      new Error(`Server exits unconfirmed: ${survivors.join(', ')}`),
    );
  }
  finishCleanup(dataDirectory, problems, options);
}

function finishCleanup(
  dataDirectory: string,
  problems: unknown[],
  options: CleanupOptions,
): void {
  if (problems.length === 0) {
    try {
      if (options.keepReason?.() === undefined) options.remove?.();
    } catch (error) {
      problems.push(error);
    }
  }
  if (problems.length > 0) {
    throw new AggregateError(
      // The caller's failure may be the stop() rejection already listed.
      options.failure === undefined || problems.includes(options.failure)
        ? problems
        : [options.failure, ...problems],
      `Portal cleanup failed; preserved ${dataDirectory}`,
    );
  }
}

export async function startPortal(
  dataDirectory: string,
  options: {
    command?: string[];
    exitTimeoutMs?: number;
    readyTimeoutMs?: number;
    /** Observe consumed lines through listening. A throw fails startup, not the PID pump. */
    onStartupLine?: (line: string) => void;
    /** Keep the caller's disposer on every path, including a failed startup. */
    remove: () => void;
    /** Preserve data even when all processes exited cleanly. */
    keepReason?: () => string | undefined;
  },
): Promise<RunningPortal> {
  let child: RunningPortal['process'];
  try {
    child = Bun.spawn({
      cmd: options.command ?? [process.execPath, 'run', PORTAL_ENTRY],
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        PORTAL_PORT: '0',
        GAME_SLICE_DATA_DIR: dataDirectory,
      },
    });
  } catch (failure) {
    // No process was created, so there are no exits to confirm.
    finishCleanup(dataDirectory, [], { ...options, failure });
    throw failure;
  }

  const lines: string[] = [];
  const serverPids: number[] = [];
  const serverReady = Promise.withResolvers<void>();
  const stderrLines: string[] = [];
  const stderrPump = pumpLines(child.stderr, (line) => stderrLines.push(line));
  const listening = Promise.withResolvers<string>();
  const failed = Promise.withResolvers<never>();
  let listeningSeen = false;
  let observerFailed = false;
  // One reader owns stdout through shutdown: a timeout must not abandon a
  // pending read that could consume the final Server PID during SIGTERM.
  const stdoutPump = pumpLines(child.stdout, (line) => {
    lines.push(line);
    const parsed = parsePortalLine(line);
    if (parsed?.kind === 'server-pid') {
      if (!serverPids.includes(parsed.pid)) serverPids.push(parsed.pid);
      serverReady.resolve();
    }
    if (listeningSeen) return;
    if (!observerFailed) {
      try {
        options.onStartupLine?.(line);
      } catch (error) {
        // Fail startup, not the reader that cleanup needs for late PIDs.
        observerFailed = true;
        failed.reject(error);
      }
    }
    if (parsed?.kind === 'listening') {
      listeningSeen = true;
      listening.resolve(parsed.url);
    }
  });
  void stdoutPump.then(() => {
    const missing = listeningSeen ? 'a Server PID' : 'the listening line';
    return failed.reject(
      new Error(
        `portal stdout closed before ${missing}; stderr: ${stderrTail(stderrLines)}`,
      ),
    );
  }, failed.reject);
  void stderrPump.catch(failed.reject);
  const pumps = [stdoutPump, stderrPump];
  let url: string;
  try {
    url = await withDeadline(
      Promise.race([listening.promise, failed.promise]),
      options.readyTimeoutMs ?? READY_TIMEOUT_MS,
      'portal listening line',
    );
    // The listening line may precede the Server's own ready line.
    await withDeadline(
      Promise.race([serverReady.promise, failed.promise]),
      SERVER_PID_TIMEOUT_MS,
      'server process ready line',
    );
  } catch (error) {
    const data = portalData(dataDirectory, options);
    const stop = createPortalStop(child, serverPids, stdoutPump, data, {
      exitTimeoutMs: options.exitTimeoutMs,
      stderrPump,
    });
    return failStart(error, data, stop);
  }

  let stopped: Promise<number> | undefined;
  const stop = (): Promise<number> => {
    stopped ??= (async () => {
      const waits = exitWaitsMs(options.exitTimeoutMs);
      child.kill('SIGTERM');
      const code = await waitForExit(child, waits.graceful);
      if (code === undefined) {
        throw new Error('Portal exit unconfirmed before fallback cleanup');
      }
      try {
        await waitForProcessExits(
          serverPids,
          waits.server,
          'Server exit after Portal stop',
        );
      } catch (cause) {
        const survivors = serverPids.filter(isProcessAlive);
        if (survivors.length > 0) {
          throw new Error(
            `Server exits unconfirmed before fallback cleanup: ${survivors.join(', ')}`,
            { cause },
          );
        }
        throw cause;
      }
      await withDeadline(
        Promise.allSettled(pumps),
        PUMP_DRAIN_TIMEOUT_MS,
        'Portal output pumps after stop',
      );
      const survivors = serverPids.filter(isProcessAlive);
      if (survivors.length > 0) {
        throw new Error(
          `Server exits unconfirmed before fallback cleanup: ${survivors.join(', ')}`,
        );
      }
      return code;
    })();
    return stopped;
  };

  let cleaned: Promise<void> | undefined;
  const cleanup = (failure?: unknown): Promise<void> => {
    cleaned ??= cleanupPortal(child, serverPids, dataDirectory, {
      exitTimeoutMs: options.exitTimeoutMs,
      stop,
      pumps,
      failure,
      keepReason: options.keepReason,
      remove: options.remove,
    });
    return cleaned;
  };

  return {
    process: child,
    url,
    lines,
    serverPids,
    stderrLines,
    stop,
    cleanup,
  };
}

function stderrTail(lines: readonly string[]): string {
  return lines.slice(-STDERR_TAIL_LINES).join('\n');
}
