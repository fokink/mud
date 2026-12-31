import { join } from 'node:path';

import {
  isProcessAlive,
  LineReader,
  parseJsonLine,
  withDeadline,
} from 'mud-framework-test-support';

import { waitForProcessExits } from './process-exit.ts';
import { killPids } from './two-process-harness.ts';

const PORTAL_ENTRY = join(
  import.meta.dir,
  '..',
  '..',
  '..',
  'examples',
  'vote',
  'portal.ts',
);
const START_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 20_000;
const FORCE_EXIT_TIMEOUT_MS = 5000;
// One lifetime covers startup, graceful stop, forced stop, Server exits and output.
export const VOTE_PORTAL_BUDGET_MS =
  START_TIMEOUT_MS + STOP_TIMEOUT_MS + 3 * FORCE_EXIT_TIMEOUT_MS;

export interface VotePortal {
  readonly child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
  readonly url: string;
  readonly controlUrl: string;
  readonly serverPids: readonly number[];
  readonly currentServerPid: number | undefined;
  /** Sends the signal only when the Portal still reports a current Server. */
  readonly signalCurrentServer: () => boolean;
  readonly waitForLog: (message: string) => Promise<void>;
  readonly stop: () => Promise<void>;
}

export const SWITCH_STARTED = 'server switch started';
export const SWITCH_KEEPS_SERVING =
  'server switch failed; the previous server keeps serving';
export const SWITCH_PREVIOUS_LOST =
  'server switch failed because the previous server was lost; restarting the previous version';
export const SWITCH_PREVIOUS_RETIRED =
  'server switch failed after the previous server retired; restarting the previous version';

const CURRENT_SERVER_LOST_WITHOUT_PID = new Set([
  'server lost during shutdown',
]);
const CURRENT_SERVER_LOST = new Set([
  'server process lost',
  'server channel lost while the process was alive; killing it',
  'previous server retired',
]);
const ROLLBACK_WITHOUT_CURRENT = new Set([
  SWITCH_PREVIOUS_LOST,
  SWITCH_PREVIOUS_RETIRED,
]);

export class VoteServerTracker {
  readonly serverPids: number[] = [];
  currentServerPid: number | undefined;
  private readonly seenLogs = new Set<string>();
  private readonly logWaiters = new Map<string, Set<() => void>>();

  track(line: string): void {
    let entry: Record<string, unknown>;
    try {
      entry = parseJsonLine(line);
    } catch {
      // The human-readable Portal lines are not JSON.
      return;
    }
    const { msg, pid } = entry;
    if (typeof msg === 'string') {
      this.seenLogs.add(msg);
      const waiters = this.logWaiters.get(msg);
      if (waiters !== undefined) {
        this.logWaiters.delete(msg);
        for (const resolve of waiters) resolve();
      }
    }

    // These rollback diagnostics have no pid. They are definitive: the old
    // generation cannot serve, so retaining its pid would make cleanup or a
    // later probe signal a dead process. Check them before pid validation.
    if (
      typeof msg === 'string' &&
      (ROLLBACK_WITHOUT_CURRENT.has(msg) ||
        CURRENT_SERVER_LOST_WITHOUT_PID.has(msg))
    ) {
      this.currentServerPid = undefined;
      return;
    }

    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1) {
      // The keeps-serving failure is intentionally not in the invalidation set:
      // its previous generation remains a valid current Server.
      return;
    }

    if (typeof msg === 'string' && CURRENT_SERVER_LOST.has(msg)) {
      if (pid === this.currentServerPid) this.currentServerPid = undefined;
      return;
    }

    // Track local readiness for cleanup, but only the Portal confirms a grant.
    const current =
      msg === 'server ready' || msg === 'replacement server ready';
    if (!current && msg !== 'server process ready') return;
    if (!this.serverPids.includes(pid)) this.serverPids.push(pid);
    if (current) this.currentServerPid = pid;
  }

  waitForLog(message: string): Promise<void> {
    if (this.seenLogs.has(message)) return Promise.resolve();
    return new Promise((resolve) => {
      let waiters = this.logWaiters.get(message);
      if (waiters === undefined) {
        waiters = new Set();
        this.logWaiters.set(message, waiters);
      }
      waiters.add(resolve);
    });
  }
}

function portalAddress(
  line: string,
  kind: 'listening' | 'control',
): string | undefined {
  const prefix =
    kind === 'listening'
      ? 'vote portal: listening on '
      : 'vote portal: control on ';
  return line.startsWith(prefix) ? line.slice(prefix.length) : undefined;
}

export async function startVotePortal(
  databasePath: string,
): Promise<VotePortal> {
  const child = Bun.spawn({
    cmd: [process.execPath, 'run', PORTAL_ENTRY],
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      PORTAL_PORT: '0',
      VOTE_DATABASE_PATH: databasePath,
    },
  });
  const stdoutReader = new LineReader(child.stdout);
  const stderr = new Response(child.stderr).text();
  const servers = new VoteServerTracker();
  const { serverPids } = servers;
  let url: string | undefined;
  let controlUrl: string | undefined;
  let pump: Promise<void> | undefined;
  const finish = async (): Promise<void> => {
    killPids(serverPids.filter(isProcessAlive));
    await waitForProcessExits(
      serverPids,
      FORCE_EXIT_TIMEOUT_MS,
      'vote Server exit',
    );
    await withDeadline(
      Promise.all([pump, stderr]),
      FORCE_EXIT_TIMEOUT_MS,
      'vote Portal output',
    );
  };
  const readyDeadline = Date.now() + START_TIMEOUT_MS;
  try {
    while (url === undefined || controlUrl === undefined) {
      const remaining = readyDeadline - Date.now();
      if (remaining <= 0) {
        throw new Error('vote Portal listening/control lines did not arrive');
      }
      const line = await withDeadline(
        stdoutReader.nextLine(),
        remaining,
        'vote Portal startup',
      );
      if (line === undefined) {
        throw new Error(
          `vote Portal exited before startup; stderr: ${await stderr}`,
        );
      }
      servers.track(line);
      url ??= portalAddress(line, 'listening');
      controlUrl ??= portalAddress(line, 'control');
    }

    pump = (async () => {
      let line = await stdoutReader.nextLine();
      while (line !== undefined) {
        servers.track(line);
        line = await stdoutReader.nextLine();
      }
    })().catch(() => undefined);

    let stopped: Promise<void> | undefined;
    const stop = (): Promise<void> => {
      stopped ??= (async () => {
        if (child.exitCode === null) {
          child.kill('SIGTERM');
          try {
            await withDeadline(
              child.exited,
              STOP_TIMEOUT_MS,
              'vote Portal exit',
            );
          } catch {
            child.kill('SIGKILL');
            await withDeadline(
              child.exited,
              FORCE_EXIT_TIMEOUT_MS,
              'vote Portal forced exit',
            );
          }
        }
        await finish();
      })();
      return stopped;
    };
    const signalCurrentServer = (): boolean => {
      const pid = servers.currentServerPid;
      if (pid === undefined) return false;
      process.kill(pid, 'SIGUSR2');
      return true;
    };
    return {
      child,
      url,
      controlUrl,
      serverPids,
      get currentServerPid() {
        return servers.currentServerPid;
      },
      signalCurrentServer,
      waitForLog: (message: string) => servers.waitForLog(message),
      stop,
    };
  } catch (error) {
    if (child.exitCode === null) child.kill('SIGKILL');
    await withDeadline(
      child.exited,
      FORCE_EXIT_TIMEOUT_MS,
      'vote Portal cleanup',
    ).catch(() => undefined);
    await finish();
    throw error;
  }
}
