import { rmSync } from 'node:fs';

import { messageOf } from '../../packages/core/src/shared/validation.ts';
import { write, writeError } from './support.ts';
import type { PortalData, PortalHandle, PortalStopOutcome } from './support.ts';

/**
 * Cleanup decision shared by the benchmarks that create their own data
 * directory. A surviving Portal or Server may still have the SQLite file open,
 * so deleting the directory before every process is confirmed gone both hides
 * the failure scene and can unlink a database a live writer still uses.
 * The same reasons drive both retention and the benchmark exit status.
 *
 * A signal exit (`exitCode === null`) is not an orderly exit: its cause is
 * unknown even when no child survives, so the scene is retained conservatively.
 */
function stopProblems(stop: PortalStopOutcome): string[] {
  const problems: string[] = [];
  if (stop.forced) problems.push('forced stop or incomplete stdout drain');
  if (stop.exitCode !== 0) {
    const exit =
      stop.exitCode === null ? 'by signal' : (stop.exitCode ?? 'unconfirmed');
    problems.push(`Portal exit ${exit}`);
  }
  if (stop.survivors.length > 0) {
    problems.push(`Server pid(s) still alive: ${stop.survivors.join(', ')}`);
  }
  return problems;
}

export function portalStopFailed(outcome: PortalStopOutcome): boolean {
  return stopProblems(outcome).length > 0;
}

/**
 * Preserve the run failure when a later cleanup operation also fails. A single
 * cleanup failure remains the original error so callers do not lose its type;
 * two or more failures are rendered on one line for the benchmark CLI and kept
 * as individual AggregateError causes for programmatic callers.
 */
export function combineCleanupFailures(
  primary: unknown,
  cleanup: readonly unknown[],
  // A catch can distinguish `throw undefined` from a run that never failed.
  hasPrimary = primary !== undefined,
): Error | undefined {
  const failures = hasPrimary ? [primary, ...cleanup] : [...cleanup];
  if (failures.length === 0) return undefined;
  if (failures.length === 1) {
    const [failure] = failures;
    return failure instanceof Error
      ? failure
      : new Error(messageOf(failure), { cause: failure });
  }
  const message = failures
    .map(messageOf)
    .join('; ')
    .replaceAll(/[\r\n\u2028\u2029]+/g, ' ');
  return new AggregateError(failures, message);
}

/** Ownership passes to startPortal even when it never returns a handle. */
export function portalData(
  directory: string,
  options: {
    /** The load run owns the scratch tree, never a separate LOAD_DATA_DIR. */
    readonly scratchDirectory?: string;
    readonly keepReason?: () => string | undefined;
    /** Integration fixtures own their directory and supply its disposer. */
    readonly remove?: () => void;
    /** Load counters are written during shutdown and must be read before removal. */
    readonly afterStop?: () => void;
  } = {},
): PortalData {
  const target = options.scratchDirectory ?? directory;
  const label =
    options.scratchDirectory === undefined ? `data dir ${directory}` : target;
  return {
    directory,
    cleanup(stop) {
      const reasons = stop === 'not spawned' ? [] : stopProblems(stop);
      try {
        if (stop !== 'not spawned') options.afterStop?.();
        const keep = options.keepReason?.();
        if (keep !== undefined) reasons.push(keep);
        if (reasons.length > 0) return `kept ${label} (${reasons.join('; ')})`;
        if (options.remove !== undefined) options.remove();
        else rmSync(target, { recursive: true, force: true });
      } catch (cause) {
        throw new Error(
          `cleanup failed for ${label}: ${messageOf(cause)}; kept ${label}`,
          { cause },
        );
      }
      return `removed ${label}`;
    },
  };
}

export async function stopAndReport(
  portal: PortalHandle,
  benchmark: 'game' | 'load' | 'switch',
): Promise<void> {
  try {
    const result = await portal.stop();
    const exit =
      result.exitCode === undefined || result.exitCode === null
        ? 'no exit code'
        : `code ${result.exitCode}`;
    const pids =
      result.serverPids.length === 0
        ? 'none seen'
        : result.serverPids.join(', ');
    const state =
      result.survivors.length === 0
        ? 'all gone'
        : `still alive: ${result.survivors.join(', ')}`;
    const status =
      result.exitCode === undefined ? 'exit unconfirmed' : 'exited';
    write(
      `cleanup: portal ${status} (${exit}${result.forced ? ', forced' : ''}); Server pid(s) ${pids}: ${state}`,
    );
    if (portalStopFailed(result)) {
      writeError(
        `${benchmark} benchmark cleanup failed: ${result.dataCleanup}`,
      );
      process.exitCode = 1;
    } else {
      write(`cleanup: ${result.dataCleanup}`);
    }
  } catch (error) {
    writeError(`${benchmark} benchmark cleanup failed: ${messageOf(error)}`);
    process.exitCode = 1;
  }
}
