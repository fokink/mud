import { join } from 'node:path';

import {
  LineReader,
  parseJsonLine,
  type TempDatabase,
  withDeadline,
} from '@fokink/mud-test-support';

import { cleanupPortal, cleanupPortalBudgetMs } from './game-slice-harness.ts';

const PORTAL_ENTRY = join(
  import.meta.dir,
  '..',
  '..',
  '..',
  'examples',
  'vote',
  'portal.ts',
);
const HELD_PORTAL_ENTRY = join(
  import.meta.dir,
  '..',
  'fixtures',
  'no-room-vote-portal.ts',
);
const START_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 20_000;
// One lifetime covers startup, graceful stop, forced stop, Server exits and output.
export const VOTE_PORTAL_BUDGET_MS =
  START_TIMEOUT_MS + STOP_TIMEOUT_MS + cleanupPortalBudgetMs();

export interface VotePortal {
  readonly child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
  readonly url: string;
  readonly controlUrl: string;
  readonly serverPids: readonly number[];
  readonly currentServerPid: number | undefined;
  /** Sends the signal only when the Portal still reports a current Server. */
  readonly signalCurrentServer: () => boolean;
  readonly waitForLog: (message: string) => Promise<void>;
  readonly observeNextLog: VoteServerTracker['observeNextLog'];
  /** Stop once and remove the database only after confirmed exits. */
  readonly stop: (
    failure?: unknown,
    options?: { expectedSignal: 'SIGKILL' },
  ) => Promise<void>;
}

export const SWITCH_STARTED = 'server switch started';
export const SWITCH_KEEPS_SERVING =
  'server switch failed; the previous server keeps serving';
export const SWITCH_PREVIOUS_LOST =
  'server switch failed because the previous server was lost; restarting the previous version';
export const SWITCH_PREVIOUS_RETIRED =
  'server switch failed after the previous server retired; restarting the previous version';
export const SWITCH_CANDIDATE_HELLO_HELD = 'test vote candidate hello held';
export const SWITCH_CANDIDATE_PREPARED_HELD =
  'test vote candidate prepared held';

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
  private currentServerSealed = false;
  private readonly seenLogs = new Set<string>();
  private readonly logWaiters = new Map<string, Set<() => void>>();

  sealCurrentServer(): void {
    this.currentServerSealed = true;
    this.currentServerPid = undefined;
  }

  track(line: string): void {
    let entry: Record<string, unknown>;
    try {
      entry = parseJsonLine(line);
    } catch {
      // The human-readable Portal lines are not JSON.
      return;
    }
    const { msg, pid, reason } = entry;
    if (typeof msg !== 'string') return;
    this.updateServer(msg, pid, reason);
    this.recordLog(msg);
  }

  private updateServer(msg: string, pid: unknown, reason: unknown): void {
    // The ledger reports shutdown loss only as a reason on each pending
    // request failure. Neither this diagnostic nor the rollbacks carry a pid.
    if (
      msg === 'pending request failed' &&
      reason === 'server lost during shutdown'
    ) {
      this.currentServerPid = undefined;
      this.recordLog(reason);
      return;
    }
    if (ROLLBACK_WITHOUT_CURRENT.has(msg)) {
      this.currentServerPid = undefined;
      return;
    }

    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1) {
      // The keeps-serving failure is intentionally not in the invalidation set:
      // its previous generation remains a valid current Server.
      return;
    }

    if (CURRENT_SERVER_LOST.has(msg)) {
      if (pid === this.currentServerPid) this.currentServerPid = undefined;
      return;
    }

    // Track local readiness for cleanup, but only the Portal confirms a grant.
    const current =
      msg === 'server ready' || msg === 'replacement server ready';
    if (!current && msg !== 'server process ready') return;
    if (!this.serverPids.includes(pid)) this.serverPids.push(pid);
    if (current && !this.currentServerSealed) this.currentServerPid = pid;
  }

  private recordLog(message: string): void {
    this.seenLogs.add(message);
    const waiters = this.logWaiters.get(message);
    if (waiters === undefined) return;
    this.logWaiters.delete(message);
    for (const notify of waiters) notify();
  }

  waitForLog(message: string): Promise<void> {
    if (this.seenLogs.has(message)) return Promise.resolve();
    return this.observeNextLog(message, () => undefined);
  }

  /** Sample synchronously after this line updates the PID, before the pump can read the next line. */
  observeNextLog<T>(message: string, observe: () => T): Promise<T> {
    return new Promise((resolve) => {
      let waiters = this.logWaiters.get(message);
      if (waiters === undefined) {
        waiters = new Set();
        this.logWaiters.set(message, waiters);
      }
      waiters.add(() => resolve(Promise.try(observe)));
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

export function finishVotePortal(
  child: Pick<Bun.Subprocess, 'exited' | 'kill'>,
  servers: VoteServerTracker,
  database: TempDatabase,
  options: {
    stop?: () => Promise<number>;
    failure?: unknown;
    pumps: readonly Promise<unknown>[];
  },
): Promise<void> {
  servers.sealCurrentServer();
  // Pass the live list: the last Server announcement can arrive during drain.
  return cleanupPortal(child, servers.serverPids, database.directory, {
    ...options,
    remove() {
      if (servers.serverPids.length === 0) {
        throw new Error('no vote Server PID was observed; exit unconfirmed');
      }
      database.remove();
    },
  });
}

export async function startVotePortal(
  database: TempDatabase,
  options: { holdCandidate?: 'hello' | 'prepared'; command?: string[] } = {},
): Promise<VotePortal> {
  const entry =
    options.holdCandidate === undefined ? PORTAL_ENTRY : HELD_PORTAL_ENTRY;
  const child = Bun.spawn({
    cmd: options.command ?? [process.execPath, 'run', entry],
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      PORTAL_PORT: '0',
      VOTE_DATABASE_PATH: database.path,
      VOTE_HOLD_CANDIDATE: options.holdCandidate ?? '',
    },
  });
  const stdoutReader = new LineReader(child.stdout);
  const stderr = new Response(child.stderr).text();
  const servers = new VoteServerTracker();
  const { serverPids } = servers;
  void child.exited.then(() => servers.sealCurrentServer());
  // A single pump owns stdout even when startup times out mid-read. Cleanup
  // awaits the original promises, including any failure after readiness.
  const ready = Promise.withResolvers<{ url: string; controlUrl: string }>();
  const pump = (async () => {
    let url: string | undefined;
    let controlUrl: string | undefined;
    for (;;) {
      const line = await stdoutReader.nextLine();
      if (line === undefined) break;
      servers.track(line);
      if (url !== undefined && controlUrl !== undefined) continue;
      url ??= portalAddress(line, 'listening');
      controlUrl ??= portalAddress(line, 'control');
      if (url !== undefined && controlUrl !== undefined) {
        ready.resolve({ url, controlUrl });
      }
    }
    if (url === undefined || controlUrl === undefined) {
      ready.reject(
        new Error(`vote Portal exited before startup; stderr: ${await stderr}`),
      );
    }
  })();
  const pumps = [pump, stderr];
  for (const output of pumps) void output.catch(ready.reject);
  let stopped: Promise<void> | undefined;
  const stop: VotePortal['stop'] = (failure, cleanup) => {
    stopped ??= finishVotePortal(child, servers, database, {
      failure,
      pumps,
      async stop() {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
        }
        const code = await withDeadline(
          child.exited,
          STOP_TIMEOUT_MS,
          'vote Portal exit',
        );
        // A plain exit(137) is not proof of the deliberate SIGKILL.
        if (cleanup !== undefined) {
          if (child.signalCode === cleanup.expectedSignal) return 0;
          throw new Error(`Portal did not exit normally: ${code}`);
        }
        return code;
      },
    });
    return stopped;
  };
  try {
    const { url, controlUrl } = await withDeadline(
      ready.promise,
      START_TIMEOUT_MS,
      'vote Portal startup',
    );
    const signalCurrentServer = (): boolean => {
      if (child.exitCode !== null) {
        servers.sealCurrentServer();
        return false;
      }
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
      observeNextLog: (message, observe) =>
        servers.observeNextLog(message, observe),
      stop,
    };
  } catch (error) {
    await stop(error);
    throw error;
  }
}
