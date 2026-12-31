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
  readonly stop: () => Promise<void>;
}

function serverReadyOf(line: string) {
  try {
    const { msg, pid } = parseJsonLine(line);
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1)
      return undefined;
    const current =
      msg === 'server ready' || msg === 'replacement server ready';
    if (current || msg === 'server process ready') return { pid, current };
  } catch {
    // The two human-readable Portal lines are not JSON.
  }
  return undefined;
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
  const serverPids: number[] = [];
  let currentServerPid: number | undefined;
  const trackServer = (line: string): void => {
    const ready = serverReadyOf(line);
    if (!ready) return;
    // Track local readiness for cleanup, but only the Portal confirms a grant.
    if (!serverPids.includes(ready.pid)) serverPids.push(ready.pid);
    if (ready.current) currentServerPid = ready.pid;
  };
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
      trackServer(line);
      url ??= portalAddress(line, 'listening');
      controlUrl ??= portalAddress(line, 'control');
    }

    pump = (async () => {
      let line = await stdoutReader.nextLine();
      while (line !== undefined) {
        trackServer(line);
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
    return {
      child,
      url,
      controlUrl,
      serverPids,
      get currentServerPid() {
        return currentServerPid;
      },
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
