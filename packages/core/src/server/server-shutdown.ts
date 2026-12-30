import type { IpcMessage, ShutdownMessage } from '../ipc/protocol.ts';
import type { Logger } from '../logging/types.ts';
import { elapsedMs } from '../shared/timeout.ts';
import { messageOf } from '../shared/validation.ts';
import type { RequestRunner } from './request-runner.ts';
import type { ServerResources } from './server-resources.ts';
import type { Runtime, ServerStartup } from './server-startup.ts';

/**
 * Budget for closing storage when nobody waits for `closed`: an abort (Portal
 * died, nobody can read a result) or a failed start. One deadline shared by the
 * drain and the close, deliberately unrelated to `timeoutMs`: an orphan holds
 * storage beside the next Server for as long as it waits, and a failed start
 * delays the exit its Portal must observe before starting another writer. A
 * handler that cannot finish in 5s is abandoned rather than honoured.
 */
export const ABORT_TIMEOUT_MS = 5000;

/**
 * What a close flow settles: the running Server, or a start that has not
 * reached `ready`. A start accepted no request, so it has nothing to drain.
 */
export type CloseTarget =
  | { readonly runtime: Runtime; readonly runner: RequestRunner }
  | { readonly startup: ServerStartup };

/**
 * The flow that closes the link, reported as the `stage` of `IPC_CLOSE_FAILED`:
 * an orderly `shutdown`, an abort after the parent was lost, or the cleanup of
 * a failed start. A link Portal closed is not closed again, so the abort after
 * a lost link reports none.
 */
export type ChannelCloseStage = 'shutdown' | 'abort' | 'startup';

export interface ServerShutdownDeps {
  readonly logger: Logger;
  /** Reads the abort budget: the test override, else `ABORT_TIMEOUT_MS`. */
  readonly readAbortBudgetMs: () => number;
  /** Returns whether the message was sent; callers may ignore it. */
  readonly sendQuietly: (message: IpcMessage, what: string) => boolean;
  /** Closes the link unless it is already closed; never throws. */
  readonly closeChannel: (reason: string, stage: ChannelCloseStage) => void;
  /** Enters `shutting-down`; the facade owns the phase field. */
  readonly markShuttingDown: () => void;
  /** Resolves the process completion with no error. */
  readonly complete: () => void;
  /** Rejects the process completion because the link died. */
  readonly rejectCompletion: (reason: string) => void;
}

/**
 * Owns the closing half of a Server process: the orderly drain that ends in
 * `closed`, and the abort used when nobody is left to receive one.
 * The facade owns the phase, the channel lifecycle and the completion promise.
 */
export class ServerShutdown {
  constructor(private readonly deps: ServerShutdownDeps) {}

  /** The fixed budget of a close nobody waits on; see `ABORT_TIMEOUT_MS`. */
  get abortBudgetMs(): number {
    return this.deps.readAbortBudgetMs();
  }

  begin(target: CloseTarget, message: ShutdownMessage): void {
    resourcesOf(target).markStopping();
    this.deps.markShuttingDown();
    // Stop accepting before draining, so the drain below has a closed set of
    // requests and nothing new can enter the backend.
    const budgetMs = message.timeoutMs;
    const pending =
      'runtime' in target
        ? target.runtime.execution.pending
        : { pendingRequests: 0, requestIds: [], pendingWork: 0, workIds: [] };
    this.deps.logger.info({ ...pending, budgetMs }, 'server shutting down');
    void this.shutdown(target, budgetMs).catch((error: unknown) => {
      // Nothing below `shutdown` is expected to throw, the link close
      // included. An unexpected failure still closes the link, a no-op if the
      // flow already did, and resolves the completion.
      this.deps.logger.error(
        { code: 'SHUTDOWN_FAILED', reason: messageOf(error) },
        'server shutdown failed',
      );
      this.deps.closeChannel('shutdown failed', 'shutdown');
      this.deps.complete();
    });
  }

  private async shutdown(target: CloseTarget, limitMs: number): Promise<void> {
    const startedAt = performance.now();
    // Every accepted request settles to a terminal state, bounded by the
    // per-request timeout the dispatcher already enforces, and its result still
    // goes out before `closed`. The backend close is attempted, not confirmed:
    // one that fails or overruns the budget is logged and `closed` still goes
    // out, so `closed` marks the end of this bounded flow and the writer
    // barrier waits for the process exit instead.
    await this.drainAndClose(target, limitMs);
    this.deps.sendQuietly({ type: 'closed', reason: 'shutdown' }, 'closed');
    // The link itself goes last, after the final message.
    this.deps.closeChannel('shutdown complete', 'shutdown');
    this.deps.logger.info(
      { durationMs: elapsedMs(startedAt) },
      'server process stopped',
    );
    this.deps.complete();
  }

  drainAndClose(target: CloseTarget, limitMs: number): Promise<void> {
    return resourcesOf(target).close(
      limitMs,
      'runner' in target ? 'runtime' : 'startup',
    );
  }

  async abort(target: CloseTarget, reason: string): Promise<void> {
    // Nobody can receive results any more. Settle the in-flight work first so
    // the backend is closed on a known state, then hand the reason to the
    // caller, which owns the exit code.
    //
    // The budget is fixed and short (ABORT_TIMEOUT_MS), not derived from
    // `timeoutMs`: Portal is gone, so nobody is waiting for this process, and a
    // long wait only extends the window in which this orphan and the next
    // Server both hold the storage. It is one deadline shared by both
    // steps, not one per step, so the total is what the constant promises.
    const limitMs = this.deps.readAbortBudgetMs();
    try {
      await this.drainAndClose(target, limitMs);
    } catch (error) {
      // Every caller uses `void abort(...)`, so a throw here would be an
      // unhandled rejection while `completion` never settles.
      this.deps.logger.error(
        { code: 'ABORT_DRAIN_FAILED', reason: messageOf(error) },
        'server abort drain failed',
      );
    }
    // On the parent-gone path the link is still open, and an open IPC channel
    // keeps the event loop alive: the whole point is that an orphaned process
    // goes away rather than lingering as a second writer. A close that throws
    // is logged, not thrown, so `completion` still rejects.
    this.deps.closeChannel('aborting', 'abort');
    this.deps.rejectCompletion(reason);
  }
}

export function resourcesOf(target: CloseTarget): ServerResources {
  return ('startup' in target ? target.startup : target.runtime).resources;
}

export function runnerOf(target: CloseTarget): RequestRunner | undefined {
  return 'runner' in target ? target.runner : undefined;
}
