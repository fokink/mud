import { expect } from 'bun:test';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { endianness } from 'node:os';
import { join } from 'node:path';

import { withDeadline } from '@fokink/mud-test-support';

import { waitForProcessExits } from './process-exit.ts';

import {
  CLOSE_WAIT_MS,
  GameClient,
} from '../../../examples/game-slice/src/client-lib.ts';
import { parsePortalLine } from '../../../examples/game-slice/src/portal-log.ts';
import { killPids, readProcessOutput } from './two-process-harness.ts';

export const WORKSPACE = join(import.meta.dir, '../../..');
export const DRILL = join(WORKSPACE, 'examples', 'game-slice', 'hot-switch.ts');
export const PORTAL = join(
  WORKSPACE,
  'examples',
  'game-slice',
  'src',
  'portal.ts',
);
export const TEMP_PREFIX = 'game-slice-hot-switch-';
export const TAG_NAME = 'HOT_SWITCH_LIFECYCLE_TEST';
export const EXIT_TIMEOUT_MS = 20_000;
export const SETTLE_TIMEOUT_MS = 10_000;
export const PROCESS_DEADLINE_MS = EXIT_TIMEOUT_MS + SETTLE_TIMEOUT_MS;
export const PORT_PROBE_TIMEOUT_MS = 500;
export const STARTUP_SIGNAL_DELAYS_MS = [25, 40, 55, 70] as const;
export const LOG_TRIGGER_TIMEOUT_MS = 5000;
export const TAG_PREFIX_FIXTURE_TIMEOUT_MS = 5000;
export const MKDIR_FAILURE_WAIT_MS = 500;
export const MKDIR_FAILURE_OUTPUT_TIMEOUT_MS = 1000;

interface ProcessEntry {
  readonly pid: number;
  readonly cmd: string;
}

export function withOwnedStartupPid(
  contents: string,
  ownedPids: readonly number[],
  send: (pid: number) => void,
): boolean {
  const pid = Number(contents);
  if (
    contents !== String(pid) ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    !ownedPids.includes(pid)
  ) {
    return false;
  }
  send(pid);
  return true;
}

/**
 * Only processes carrying this test run's tag: the integration suite runs in
 * parallel, and another test's real Portal/Server must not count as ours.
 * The tag is inherited by the drill's Portal and Server.
 */
export function taggedProcesses(tag: string): ProcessEntry[] {
  const needle = `${TAG_NAME}=${tag}`;
  const found: ProcessEntry[] = [];
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    const pid = Number(entry);
    if (pid === process.pid) {
      continue;
    }
    let environ: string;
    try {
      environ = readFileSync(`/proc/${entry}/environ`, 'utf8');
    } catch {
      continue;
    }
    if (!environ.split('\0').includes(needle)) {
      continue;
    }
    let cmd = '';
    try {
      cmd = readFileSync(`/proc/${entry}/cmdline`, 'utf8')
        .replaceAll('\0', ' ')
        .trim();
    } catch {
      // The environment is what identified it; the cmdline is diagnostic only.
    }
    found.push({ pid, cmd });
  }
  return found;
}

export function tempDirs(directory: string): Set<string> {
  return new Set(
    readdirSync(directory).filter((name) => name.startsWith(TEMP_PREFIX)),
  );
}

function parseDrillLine(line: string) {
  const ws = /^portal: (ws:\/\/127\.0\.0\.1:(\d+)\/)$/.exec(line);
  if (ws !== null) {
    return { kind: 'listening' as const, url: ws[1], port: Number(ws[2]) };
  }
  const control =
    /^portal: control (http:\/\/127\.0\.0\.1:(\d+)\/switch)$/.exec(line);
  if (control === null) return undefined;
  return {
    kind: 'control' as const,
    url: control[1],
    port: Number(control[2]),
  };
}

export function listeningPorts(output: string): number[] {
  const ports = new Set<number>();
  for (const line of output.split('\n')) {
    const parsed = parseDrillLine(line);
    if (parsed !== undefined) ports.add(parsed.port);
  }
  return [...ports];
}

// Linux /proc/net/tcp lists the IPv4 address in host byte order, TCP_LISTEN
// as 0A and the socket inode in column 10. A port alone can belong to a new
// Portal as soon as the original listener closes, even before its owner exits.
function loopbackListeners(ports: readonly number[]): Map<number, string> {
  const address = endianness() === 'LE' ? '0100007F:' : '7F000001:';
  const listeners = new Map<number, string>();
  const tcp = readFileSync('/proc/net/tcp', 'utf8');
  if (!tcp.includes('inode'))
    throw new Error('cannot read TCP listener inodes');
  for (const line of tcp.split('\n')) {
    if (!line.includes(' 0A ')) continue;
    const fields = line.trim().split(/\s+/);
    const local = fields[1];
    if (fields[3] !== '0A' || !local?.startsWith(address)) continue;
    const port = Number.parseInt(local.slice(address.length), 16);
    if (!ports.includes(port)) continue;
    const inode = fields[9];
    if (!inode || inode === '0' || listeners.has(port)) {
      throw new Error(`cannot identify a unique listener on port ${port}`);
    }
    listeners.set(port, inode);
  }
  return listeners;
}

export async function expectPortalListeners(ports: readonly number[]) {
  const before = loopbackListeners(ports);
  for (const port of ports) {
    expect(before.has(port), `listener on port ${port}`).toBe(true);
    expect(await portOpen(port)).toBe(true);
  }
  return () => {
    const after = loopbackListeners(ports);
    for (const port of ports) {
      expect(after.get(port), `original listener on port ${port}`).not.toBe(
        before.get(port),
      );
    }
  };
}

export function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const finish = (open: boolean): void => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(PORT_PROBE_TIMEOUT_MS, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export function finishUnspawned(directory: string, failure: unknown): never {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch (cleanupError) {
    throw new AggregateError(
      [failure, cleanupError],
      `lifecycle cleanup failed; preserved ${directory}`,
      { cause: cleanupError },
    );
  }
  throw failure;
}

export async function finishChild(
  child: Bun.Subprocess,
  output: AbortController,
  pumps: Promise<PromiseSettledResult<string>[]>,
  options: { tag?: string; directory: string; failure?: unknown },
): Promise<void> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  const problems: unknown[] = [];
  try {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    await withDeadline(
      child.exited,
      Math.max(1, deadline - Date.now()),
      'lifecycle child exit',
    );
    if (options.tag !== undefined) {
      const taggedPids = taggedProcesses(options.tag).map(({ pid }) => pid);
      killPids(taggedPids);
      await waitForProcessExits(
        taggedPids,
        Math.max(1, deadline - Date.now()),
        'lifecycle Server exits',
      );
    }
  } catch (error) {
    problems.push(error);
  } finally {
    try {
      const results = await withDeadline(
        pumps,
        Math.max(1, deadline - Date.now()),
        'lifecycle output pumps',
      );
      if (
        options.tag !== undefined &&
        taggedProcesses(options.tag).length > 0
      ) {
        problems.push(
          new Error(
            `lifecycle Server exits unconfirmed: ${taggedProcesses(options.tag)
              .map(({ pid }) => String(pid))
              .join(', ')}`,
          ),
        );
      }
      for (const result of results) {
        if (result.status === 'rejected' && result.reason !== options.failure) {
          problems.push(result.reason);
        }
      }
    } catch (error) {
      problems.push(error);
    } finally {
      output.abort();
    }
  }
  if (problems.length === 0) {
    try {
      rmSync(options.directory, { recursive: true, force: true });
    } catch (error) {
      problems.push(error);
    }
  }
  if (problems.length > 0) {
    throw new AggregateError(
      options.failure === undefined ? problems : [options.failure, ...problems],
      `lifecycle cleanup failed; preserved ${options.directory}`,
    );
  }
}

/**
 * `directory` is the test's own TMPDIR: the shared one also holds concurrent
 * runs' directories under the same prefix.
 */
export function expectNoLifecycleLeftovers(
  dirsBefore: ReadonlySet<string>,
  tag: string,
  directory: string,
): void {
  const leaked = [...tempDirs(directory)].filter(
    (name) => !dirsBefore.has(name),
  );
  expect(leaked).toEqual([]);
  expect(taggedProcesses(tag)).toEqual([]);
}

export interface PortalAddresses {
  readonly url: string;
  readonly controlUrl: string;
}

export function addressReader(source: 'Portal' | 'drill') {
  const parse = source === 'Portal' ? parsePortalLine : parseDrillLine;
  let pending = '';
  let url: string | undefined;
  let controlUrl: string | undefined;
  let serverReady = false;
  return {
    push(text: string): PortalAddresses | undefined {
      const lines = (pending + text).split('\n');
      // A URL can look valid even when it was cut short in the middle of a port.
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const parsed = parse(line);
        if (parsed?.kind === 'listening') url = parsed.url;
        if (parsed?.kind === 'control') controlUrl = parsed.url;
        if (parsed?.kind === 'server-pid' && parsed.granted) serverReady = true;
      }
      return url === undefined || controlUrl === undefined
        ? undefined
        : { url, controlUrl };
    },
    summary(): string {
      // A failed control bind and a failed WS bind have identical stderr. Only
      // the Portal exposes the intervening Server grant; the drill hides it.
      return `ws=${url !== undefined} control=${controlUrl !== undefined} serverReady=${source === 'Portal' ? serverReady : 'not-forwarded'}`;
    },
  };
}

/**
 * Makes the running Portal write a log line: a switch logs through the
 * executor's logger, a login's Session binding through the connection
 * layer's. The Portal may stop before it answers either; only the line counts.
 */
export async function logAfterStartup(
  trigger: 'switch' | 'login',
  addresses: PortalAddresses,
  timeoutMs: number,
): Promise<void> {
  if (trigger === 'switch') {
    await withDeadline(
      fetch(addresses.controlUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: 'v2' }),
      })
        .then((response) => response.text())
        .catch(() => ''),
      timeoutMs,
      'switch request',
    );
    return;
  }
  const client = await GameClient.connect({ url: addresses.url, timeoutMs });
  try {
    await client
      .call('game.login', { name: 'late-epipe' })
      .catch(() => undefined);
  } finally {
    await client.close();
  }
}

export { CLOSE_WAIT_MS, readProcessOutput };
