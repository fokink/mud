import { writeSync } from 'node:fs';

import {
  isProcessAlive,
  LineReader,
  sleep,
  withDeadline,
} from '@fokink/mud-test-support';

import { parsePortalLine } from '../../examples/game-slice/src/portal-log.ts';
import { EXECUTOR_CLOSE_SLACK_MS } from '../../packages/core/src/portal/connection-layer-options.ts';
import {
  closeBudget,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
} from '../../packages/core/src/shared/budget.ts';
import {
  isRecord,
  messageOf,
} from '../../packages/core/src/shared/validation.ts';

/** Portal lifecycle, stdout parsing and latency statistics for `index.ts`. */

const POLL_INTERVAL_MS = 25;
const FORCE_EXIT_TIMEOUT_MS = 5000;
const SERVER_EXIT_TIMEOUT_MS = 5000;

/** Headroom above the legal bound, so a slow stop is not read as a hang. */
export const STOP_DIAGNOSTIC_MARGIN_MS = 1000;

/**
 * ADR-0004 bounds an external `ConnectionLayer.stop()` by
 * `C + max(C, E + S) + C`: connection-layer drain, executor close (the
 * executor's declared budget plus slack), then transport close. `C` is the
 * `shutdownTimeoutMs` both benchmark Portals configure explicitly, which is
 * `DEFAULT_SHUTDOWN_TIMEOUT_MS` — not the connection layer's option default.
 * `E` is core's close budget for that same grace, and `S` is
 * `EXECUTOR_CLOSE_SLACK_MS`. Waiting less than this kills a Server that is
 * closing legally; a Portal whose configuration changes must change this too.
 */
export function portalStopBudgetMs(): number {
  const connectionMs = DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const executorMs = Math.max(
    connectionMs,
    closeBudget(DEFAULT_SHUTDOWN_TIMEOUT_MS) + EXECUTOR_CLOSE_SLACK_MS,
  );
  return connectionMs + executorMs + connectionMs + STOP_DIAGNOSTIC_MARGIN_MS;
}

export function write(line: string): void {
  writeSync(1, `${line}\n`);
}

export function writeError(line: string): void {
  writeSync(2, `${line}\n`);
}

/** Calls `onLine` for every newline-terminated chunk plus the trailing line. */
export async function pumpLines(
  stream: ReadableStream<Uint8Array<ArrayBuffer>>,
  onLine: (line: string) => void,
): Promise<void> {
  const reader = new LineReader(stream);
  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- a stream yields chunks over time; reading the next one is the operation itself
    const line = await reader.nextLine();
    if (line === undefined) {
      return;
    }
    onLine(line);
  }
}

export interface LatencyStats {
  readonly minNs: number;
  readonly p50Ns: number;
  readonly p95Ns: number;
  readonly p99Ns: number;
  readonly maxNs: number;
}

export function latencyStats(samples: readonly number[]): LatencyStats {
  const sorted = samples.toSorted((a, b) => a - b);
  const at = (quantile: number): number =>
    sorted[
      Math.min(sorted.length - 1, Math.ceil(quantile * sorted.length) - 1)
    ] ?? 0;
  return {
    minNs: sorted[0] ?? 0,
    p50Ns: at(0.5),
    p95Ns: at(0.95),
    p99Ns: at(0.99),
    maxNs: sorted.at(-1) ?? 0,
  };
}

/** Milliseconds with three significant digits; the caller labels the unit. */
export function millisecondsText(ns: number): string {
  const ms = ns / 1e6;
  return ms >= 10 ? ms.toFixed(1) : ms >= 1 ? ms.toFixed(2) : ms.toFixed(3);
}

export function latencyText(stats: LatencyStats): string {
  return `min ${millisecondsText(stats.minNs)}  p50 ${millisecondsText(stats.p50Ns)}  p95 ${millisecondsText(stats.p95Ns)}  p99 ${millisecondsText(stats.p99Ns)}  max ${millisecondsText(stats.maxNs)}`;
}

const integerFormat = new Intl.NumberFormat('en-US');

export function integerText(value: number): string {
  return integerFormat.format(value);
}

export function throughputText(count: number, elapsedNs: number): string {
  return `${integerText(Math.round((count * 1e9) / elapsedNs))} ops/s`;
}

export function envInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw.length === 0) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} is not a positive integer: ${raw}`);
  }
  return value;
}

export function envIntList(
  name: string,
  fallback: readonly number[],
): readonly number[] {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw.length === 0) {
    return fallback;
  }
  const values = raw.split(',').map((part) => {
    const value = Number(part.trim());
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`${name} entry is not a positive integer: ${part}`);
    }
    return value;
  });
  return [...new Set(values)];
}

function killQuietly(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone between the liveness check and the kill.
  }
}

async function waitForExit(
  child: PortalProcess,
  timeoutMs: number,
): Promise<number | null | undefined> {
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

type PortalProcess = Pick<
  Bun.Subprocess<'ignore', 'pipe', 'inherit'>,
  'exited' | 'kill'
>;

export interface PortalStopOutcome {
  /** From the child exit event; undefined means the bounded wait saw no exit. */
  readonly exitCode: number | null | undefined;
  /** SIGKILL, an orphaned Server or an incomplete stdout drain. */
  readonly forced: boolean;
  /** Child pids still alive after the bounded stop wait. */
  readonly survivors: readonly number[];
}

export interface PortalData {
  readonly directory: string;
  /** Only a synchronous spawn failure or an external run has no child to stop. */
  cleanup(stop: PortalStopOutcome | 'not spawned'): string;
}

export interface PortalHandle {
  readonly url: string;
  readonly controlUrl?: string;
  readonly pid: number;
  /** The newest authorised Server pid from the Portal's log, while it is still alive. */
  liveServerPid(): number | undefined;
  serverPids(): readonly number[];
  stop(): Promise<PortalStopResult>;
}

export interface PortalStopResult extends PortalStopOutcome {
  readonly serverPids: readonly number[];
  readonly dataCleanup: string;
}

/** Server activation is evidence for cleanup, not proof of a grant. */
export function serverReadyFromLine(
  line: string,
): { pid: number; authorized: boolean } | undefined {
  if (!line.startsWith('{')) return undefined;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!isRecord(parsed)) return undefined;
    const { pid, msg } = parsed;
    const authorized =
      msg === 'server ready' || msg === 'replacement server ready';
    if (
      (!authorized && msg !== 'server process ready') ||
      typeof pid !== 'number' ||
      !Number.isSafeInteger(pid) ||
      pid <= 0
    )
      return undefined;
    return { pid, authorized };
  } catch {
    return undefined;
  }
}

interface PortalOptions {
  readonly entry: string;
  readonly data: PortalData;
  readonly requestTimeoutMs: number;
  readonly readyTimeoutMs: number;
  /** Extra environment for the Portal and the Server it spawns. */
  readonly extraEnv?: Readonly<Record<string, string>>;
  /** Switch-specific budgets and counters share the PID pump. */
  readonly onLine?: (line: string) => void;
}

export function startPortal(
  options: PortalOptions & { extraEnv: { GAME_SLICE_CONTROL: '1' | 'health' } },
): Promise<PortalHandle & { controlUrl: string }>;
export function startPortal(options: PortalOptions): Promise<PortalHandle>;
export async function startPortal(
  options: PortalOptions,
): Promise<PortalHandle> {
  const { data } = options;
  let child: Bun.Subprocess<'ignore', 'pipe', 'inherit'>;
  try {
    child = Bun.spawn({
      cmd: [process.execPath, 'run', options.entry],
      stdin: 'ignore',
      stdout: 'pipe',
      // Inherited so Server and Portal diagnostics stay visible without a pump.
      stderr: 'inherit',
      env: {
        ...process.env,
        PORTAL_PORT: '0',
        REQUEST_TIMEOUT_MS: String(options.requestTimeoutMs),
        ...options.extraEnv,
        GAME_SLICE_DATA_DIR: data.directory,
      },
    });
  } catch (error) {
    return failStart(error, data);
  }

  const serverPids = new Set<number>();
  let newestServerPid: number | undefined;
  const listening = Promise.withResolvers<string>();
  // Only wait for an address the benchmark explicitly requested. The two
  // lines can arrive in separate reads, in particular on a busy host.
  const mode = options.extraEnv?.GAME_SLICE_CONTROL;
  const control =
    mode === 'health' || mode === '1'
      ? Promise.withResolvers<string>()
      : undefined;
  const stdoutPump = pumpLines(child.stdout, (line) => {
    const ready = serverReadyFromLine(line);
    if (ready !== undefined) {
      serverPids.add(ready.pid);
      if (ready.authorized) newestServerPid = ready.pid;
    }
    options.onLine?.(line);
    if (!line.startsWith('portal:')) return;
    const address = parsePortalLine(line);
    if (address?.kind === 'listening') {
      listening.resolve(address.url);
    } else if (address?.kind === 'control') {
      control?.resolve(address.url);
    }
  });
  const stop = createPortalStop(child, serverPids, stdoutPump, data);
  const rejectReady = (error: unknown) => {
    const cause = error instanceof Error ? error : new Error(String(error));
    listening.reject(cause);
    control?.reject(cause);
  };
  void stdoutPump.then(
    () => rejectReady(new Error('Portal stdout closed before readiness')),
    rejectReady,
  );

  let url: string;
  let controlUrl: string | undefined;
  try {
    [url, controlUrl] = await withDeadline(
      Promise.all([listening.promise, control?.promise]),
      options.readyTimeoutMs,
      control ? 'portal listening and control lines' : 'portal listening line',
    );
  } catch (error) {
    return failStart(error, data, stop);
  }

  // The Server logs its pid just after the listening line can win the race; the
  // pump keeps filling `serverPids`, and stop() re-checks it much later.
  const liveServerPid = (): number | undefined =>
    newestServerPid !== undefined && isProcessAlive(newestServerPid)
      ? newestServerPid
      : undefined;

  return {
    url,
    controlUrl,
    pid: child.pid,
    liveServerPid,
    serverPids: () => [...serverPids],
    stop,
  };
}

export async function failStart(
  cause: unknown,
  data: PortalData,
  stop?: PortalHandle['stop'],
): Promise<never> {
  let disposition: string;
  try {
    disposition =
      stop === undefined
        ? data.cleanup('not spawned')
        : (await stop()).dataCleanup;
  } catch (error) {
    throw new AggregateError(
      [cause, error],
      `${messageOf(cause)}; cleanup failed, kept data dir ${data.directory}: ${messageOf(error)}`,
      { cause: error },
    );
  }
  throw new Error(`${messageOf(cause)}; ${disposition}`, { cause });
}

/** Keep the live PID set, not a snapshot: the pump also sees replacements. */
export function createPortalStop(
  child: PortalProcess,
  serverPids: ReadonlySet<number> | readonly number[],
  stdoutPump: Promise<void>,
  data: PortalData,
  {
    exitTimeoutMs,
    stderrPump,
  }: {
    /** Fixtures can shorten all three process waits without shortening drain. */
    exitTimeoutMs?: number;
    stderrPump?: Promise<void>;
  } = {},
): PortalHandle['stop'] {
  // A rejected stderr pump must not prevent the last stdout PID from arriving.
  const drained = Promise.allSettled([stdoutPump, stderrPump]);
  let stopped: Promise<PortalStopResult> | undefined;
  return () => {
    stopped ??= (async () => {
      let exitCode: PortalStopOutcome['exitCode'];
      try {
        child.kill('SIGTERM');
        exitCode = await waitForExit(
          child,
          exitTimeoutMs ?? portalStopBudgetMs(),
        );
      } catch {
        // A failed signal or exit observation must not skip the Server reap.
      }
      let forced = exitCode === undefined;
      if (forced) {
        try {
          child.kill('SIGKILL');
          exitCode = await waitForExit(
            child,
            exitTimeoutMs ?? FORCE_EXIT_TIMEOUT_MS,
          );
        } catch {
          // The exit remains unconfirmed; retain the scene even without PIDs.
        }
      }
      // Child exit may beat the final log chunk. A Server sharing the pipe
      // can also keep it open; bound the drain and retain an uncertain scene.
      const outputResults = await withDeadline(
        drained,
        2000,
        'Portal output drain',
      ).catch(() => undefined);
      if (
        outputResults === undefined ||
        outputResults.some((result) => result.status === 'rejected')
      ) {
        forced = true;
      }
      for (const pid of serverPids) {
        if (isProcessAlive(pid)) {
          // A Server outliving the Portal must not become an orphan writer;
          // reap it and surface the degraded shutdown through `forced`.
          forced = true;
          killQuietly(pid);
        }
      }
      const exitDeadline =
        Date.now() + (exitTimeoutMs ?? SERVER_EXIT_TIMEOUT_MS);
      while (
        [...serverPids].some((pid) => isProcessAlive(pid)) &&
        Date.now() < exitDeadline
      ) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- bounded wait for the Server exits
        await sleep(POLL_INTERVAL_MS);
      }
      const survivors = [...serverPids].filter((pid) => isProcessAlive(pid));
      const outcome = {
        exitCode,
        forced,
        serverPids: [...serverPids],
        survivors,
      };
      return { ...outcome, dataCleanup: data.cleanup(outcome) };
    })();
    return stopped;
  };
}
