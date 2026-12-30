import { join } from 'node:path';

import {
  isProcessAlive,
  isRecord,
  LineReader,
  parseJsonLine,
  withDeadline,
} from 'mud-framework-test-support';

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

export interface VotePortal {
  readonly child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
  readonly url: string;
  readonly controlUrl: string;
  readonly serverPids: readonly number[];
  readonly stop: () => Promise<void>;
}

function serverPidOf(line: string): number | undefined {
  try {
    const parsed = parseJsonLine(line);
    if (
      (parsed.msg === 'server ready' ||
        parsed.msg === 'replacement server ready' ||
        parsed.msg === 'server process ready') &&
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      return parsed.pid;
    }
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
  let url: string | undefined;
  let controlUrl: string | undefined;
  let pump: Promise<void> | undefined;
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
      const pid = serverPidOf(line);
      if (pid !== undefined && !serverPids.includes(pid)) serverPids.push(pid);
      url ??= portalAddress(line, 'listening');
      controlUrl ??= portalAddress(line, 'control');
    }

    pump = (async () => {
      let line = await stdoutReader.nextLine();
      while (line !== undefined) {
        const pid = serverPidOf(line);
        if (pid !== undefined && !serverPids.includes(pid))
          serverPids.push(pid);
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
        for (const pid of serverPids) {
          if (isProcessAlive(pid)) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch (error) {
              if (!isRecord(error) || error.code !== 'ESRCH') throw error;
            }
          }
        }
        await withDeadline(
          pump ?? Promise.resolve(),
          FORCE_EXIT_TIMEOUT_MS,
          'vote Portal output',
        );
        await stderr;
      })();
      return stopped;
    };
    return { child, url, controlUrl, serverPids, stop };
  } catch (error) {
    if (child.exitCode === null) child.kill('SIGKILL');
    await withDeadline(
      child.exited,
      FORCE_EXIT_TIMEOUT_MS,
      'vote Portal cleanup',
    ).catch(() => undefined);
    await stderr;
    throw error;
  }
}
