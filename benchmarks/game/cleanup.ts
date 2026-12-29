import { messageOf } from '../../packages/core/src/shared/validation.ts';
import { write, writeError } from './support.ts';
import type { PortalHandle } from './support.ts';

/**
 * Cleanup decision shared by the benchmarks that create their own data
 * directory. A surviving Portal or Server may still have the SQLite file open,
 * so deleting the directory before every process is confirmed gone both hides
 * the failure scene and can unlink a database a live writer still uses.
 */

export interface PortalStopSummary {
  /** Stopping threw, exited non-zero, was forced, or never confirmed an exit. */
  readonly stopFailed: boolean;
  /** Child pids still alive after the bounded stop wait. */
  readonly survivors: readonly number[];
}

export interface DataDirCleanupState extends PortalStopSummary {
  /** The directory is user-owned or the user asked to keep it. */
  readonly keep: boolean;
}

export function shouldRemoveDataDir(state: DataDirCleanupState): boolean {
  return !state.keep && !state.stopFailed && state.survivors.length === 0;
}

export interface PortalStopOutcome {
  /** From the child exit event; undefined means the bounded wait saw no exit. */
  readonly exitCode: number | null | undefined;
  /** The SIGKILL fallback ran, or an orphaned Server had to be reaped. */
  readonly forced: boolean;
  /** Child pids still alive after the bounded stop wait. */
  readonly survivors: readonly number[];
}

/**
 * Whether the Portal stop was too abnormal to remove the data directory.
 *
 * `forced` is non-graceful by definition: the Portal needed SIGKILL, or a
 * Server outlived it and had to be reaped. Keeping the scene is the point, so
 * it counts even when nothing survived. A signal exit (`exitCode === null`)
 * with no survivors is still an observed exit — the bounded wait saw the
 * process go — and is treated as gone; only an exit the wait never observed
 * (`undefined`), a non-zero code, or a survivor keeps the directory.
 */
export function portalStopFailed(outcome: PortalStopOutcome): boolean {
  const badExit =
    outcome.exitCode !== undefined &&
    outcome.exitCode !== null &&
    outcome.exitCode !== 0;
  return (
    outcome.forced ||
    outcome.exitCode === undefined ||
    badExit ||
    outcome.survivors.length > 0
  );
}

/** Each benchmark retains its own external-URL and directory retention rules. */
export async function stopAndReport(
  portal: PortalHandle,
  benchmark: 'game' | 'load' | 'switch',
): Promise<PortalStopSummary> {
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
    write(
      `cleanup: portal exited (${exit}${result.forced ? ', forced' : ''}); Server pid(s) ${pids}: ${state}`,
    );
    const stopFailed = portalStopFailed(result);
    if (stopFailed) {
      const exitNote =
        result.exitCode === undefined ? ' (exit not confirmed)' : '';
      writeError(
        `${benchmark} benchmark cleanup failed: ${state}; portal exit ${exit}${exitNote}`,
      );
      process.exitCode = 1;
    }
    return { stopFailed, survivors: result.survivors };
  } catch (error) {
    writeError(
      `${benchmark} benchmark cleanup failed: could not stop the Portal: ${messageOf(error)}`,
    );
    process.exitCode = 1;
    return { stopFailed: true, survivors: [] };
  }
}
