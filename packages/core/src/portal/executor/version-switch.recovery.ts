import { isPromise } from 'node:util/types';
import { SWITCH_STDERR_GRACE_MS } from '../../shared/budget.ts';
import { settleWithin } from '../../shared/timeout.ts';
import { messageOf, toError } from '../../shared/validation.ts';
import { closeChannelQuietly, killQuietly } from './server-launcher.ts';
import type { ServerState } from './server-slot.ts';
import { ServerSwitchError, withStderrTail } from './switch-failure.ts';
import { VersionSwitchPhases } from './version-switch.phases.ts';
import type { SwitchOperation } from './version-switch.types.ts';

function snapshotTail(
  server: ServerState | undefined,
): readonly string[] | undefined {
  // A custom accessor or iterator can throw. Diagnostics must not prevent
  // settlement or rollback, or retain a caller-owned array after settlement.
  try {
    const live = server?.stderrTail?.();
    if (live === undefined) return undefined;
    const lines = [...live];
    return lines.every((line) => typeof line === 'string')
      ? Object.freeze(lines)
      : undefined;
  } catch {
    return undefined;
  }
}

export class VersionSwitchRecovery extends VersionSwitchPhases {
  /** Settle the switch before resuming delivery to a surviving previous server. */
  protected async completeSwitch(op: SwitchOperation): Promise<void> {
    try {
      await this.awaitLostExit(op);
      const previous = this.settleSwitch(op);
      if (previous === undefined || !this.canResume(previous)) return;
      if (!isPromise(previous.exitPromise)) {
        // Forwarders have no native state to peek at. Give queued exit handlers
        // a turn, but a delayed promise chain or stderr drain can outlast it.
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (!this.canResume(previous)) return;
      }
      this.deps.slot.resumeServing();
      this.deps.pump();
    } catch (error) {
      // Even an unexpected cleanup failure must settle the caller and release
      // a close waiting on completion, not escape the detached switch task.
      this.deps.slot.releaseSwitch(op);
      op.reject(toError(error));
    } finally {
      op.markComplete();
    }
  }

  /**
   * Gives a replacement that died on its own a bounded moment to report its
   * exit: a spawn's `stderrTail()` is final only once `exited` has resolved.
   *
   * The channel can close before the exit is recorded, and the loss is what
   * wakes the switch: without this the tail is read one turn too early and is
   * empty exactly when the diagnostic matters. `exited` can already be true
   * because the channel-close path sets it synchronously, while the promise
   * still has the stderr pipe to drain; awaiting an already settled promise is
   * immediate, so no case pays for the wait twice. Only the self-death case
   * waits — a timed-out barrier leaves a process that is still alive, and a
   * switch must not sit on its rejection for that.
   */
  private async awaitLostExit(op: SwitchOperation): Promise<void> {
    const staged = op.staged;
    if (staged === undefined || op.stagedLost === undefined) {
      return;
    }
    await settleWithin(staged.exitPromise, SWITCH_STDERR_GRACE_MS);
  }

  /**
   * Returns the previous Server only if it is a candidate to resume delivery.
   * After promotion, even a lost grant uses the new version's recovery path.
   * An abort from `close()` leaves cleanup to `doClose` instead.
   */
  private settleSwitch(op: SwitchOperation): ServerState | undefined {
    const staged = op.staged;
    let abandoned: ServerState | undefined;
    if (staged !== undefined && !op.promoted) {
      // Never promoted: no storage the Portal owns, so abandoning it cannot
      // leave a writer behind — unless `activate` already went out, in which
      // case the process may have opened storage and its exit must be awaited
      // before any restart.
      abandoned = staged;
      this.abandonStaged(staged);
      op.staged = undefined;
      if (op.activated) {
        this.recordPendingExit(op, staged);
      }
    }
    // Keep the operation visible until diagnostic callbacks have returned:
    // even a custom stderrTail can synchronously hand cleanup to close().
    if (op.promoted) {
      if (op.promotedLost || op.closeAborted) {
        // After promotion the crash path owns recovery unless close took
        // over. Neither case can roll back or report a successful switch.
        op.reject(
          this.switchFailure(
            op,
            op.abortError ??
              op.stagedLost ??
              op.failure ??
              new Error('the promoted replacement server was lost'),
            abandoned,
          ),
        );
      } else {
        op.resolve();
      }
      this.deps.slot.releaseSwitch(op);
      return undefined;
    }
    op.reject(
      this.switchFailure(
        op,
        op.abortError ??
          op.failure ??
          new Error('ipc executor switch ended unexpectedly'),
        abandoned,
      ),
    );
    const previous = op.previous;
    this.deps.slot.releaseSwitch(op);
    if (previous !== undefined && !op.previousGone) {
      // The previous Server can still serve; it is still the current one, so it
      // must be restartable again if it later crashes.
      previous.retiring = false;
    }
    if (op.closeAborted) {
      // `doClose` owns the rest: it shuts down whatever Server is left and
      // confirms the exit of an abandoned replacement that received `activate`
      // before returning. The previous Server is `shutdownServer`'s job, so it
      // is not listed here even when its exit was not observed.
      if (abandoned !== undefined && op.activated) {
        this.recordAbandoned(abandoned);
      }
      return undefined;
    }
    const reason = op.failure === undefined ? 'unknown' : messageOf(op.failure);
    if (op.previousGone || op.previousLost) {
      // Keep the switch-owned cleanup list; reporting also includes unactivated
      // processes retained by the slot's restart gate.
      const pendingExits = op.exitsPending.filter((server) => !server.exited);
      this.deps.logger.warn(
        {
          reason,
          phase: op.phase,
          pendingExits: this.deps.slot.pendingExits.length,
        },
        op.previousLost
          ? 'server switch failed because the previous server was lost; restarting the previous version'
          : 'server switch failed after the previous server retired; restarting the previous version',
      );
      this.rollbackToPrevious(pendingExits);
      return undefined;
    }
    this.deps.logger.warn(
      {
        reason,
        phase: op.phase,
        pid: this.deps.slot.server?.pid,
      },
      'server switch failed; the previous server keeps serving',
    );
    return previous;
  }

  /** Check the synchronous exit record again after any yield before delivery. */
  private canResume(previous: ServerState): boolean {
    if (this.recoveryInterrupted(previous)) return false;
    try {
      if (previous.lastExit()?.observed === true) return false;
    } catch {
      // A broken diagnostic alone must not strand a live server.
    }
    // Even a throwing accessor can re-enter close() or crash recovery.
    return !this.recoveryInterrupted(previous);
  }

  private recoveryInterrupted(previous: ServerState): boolean {
    // A settled native exit belongs to attachServer's loss handler, even
    // before its continuation updates `exited`.
    const { slot } = this.deps;
    return (
      slot.status !== 'switching' ||
      slot.switching !== undefined ||
      slot.server !== previous ||
      previous.closed ||
      previous.exited ||
      (isPromise(previous.exitPromise) &&
        Bun.peek.status(previous.exitPromise) !== 'pending')
    );
  }

  /**
   * Wraps a switch failure with what it leaves behind, so a caller can tell a
   * safe retry from a rollback already in flight without reading the message.
   *
   * The facts are read from the operation and slot when the switch settles;
   * recovery uses the same state to decide whether the previous Server can
   * serve and which exits still block a restart.
   */
  private switchFailure(
    op: SwitchOperation,
    cause: Error,
    abandoned: ServerState | undefined,
  ): ServerSwitchError {
    const tail = snapshotTail(abandoned ?? op.staged);
    const message = withStderrTail(messageOf(cause), tail);
    const previousServing = !(op.previousGone || op.previousLost);
    return new ServerSwitchError(message, {
      stage: op.phase,
      // A close-aborted switch leaves the previous Server as the current one,
      // but the executor is shutting down: reporting it as serving would tell a
      // caller to retry into a closed executor.
      previousServing: !op.closeAborted && previousServing,
      rolledBack: !op.closeAborted && !op.promoted && !previousServing,
      promoted: op.promoted,
      closeAborted: op.closeAborted,
      pendingExits: this.deps.slot.pendingExits.length,
      ...(tail === undefined ? {} : { stderrTail: tail }),
    });
  }

  /**
   * Hands a process to `close()`, which confirms its exit before returning. A
   * replacement that received `activate` may hold storage, and a process a
   * rollback waits on has the same problem: that wait is a floating promise
   * `close()` cannot join.
   */
  protected recordAbandoned(server: ServerState): void {
    this.deps.slot.track(server);
  }

  /**
   * Remembers a process whose exit this switch has not observed. It may still
   * hold storage, so the rollback restart must wait for it, exactly like the
   * crash path waits for the process it just killed.
   */
  protected recordPendingExit(op: SwitchOperation, server: ServerState): void {
    if (!server.exited && !op.exitsPending.includes(server)) {
      op.exitsPending.push(server);
    }
  }

  /** Closes and kills a staged process the switch no longer needs. */
  private abandonStaged(server: ServerState): void {
    if (server.closed) {
      return;
    }
    server.closed = true;
    server.closedSignal.resolve();
    if (!server.exited) {
      killQuietly(server, this.deps.logger);
    }
    closeChannelQuietly(server, 'switch abandoned', this.deps.logger);
  }

  /**
   * Restarts the previous version after the old process was already retired or
   * lost. Reuses the crash path (`starting` → `launch`/`scheduleRestart`) so the
   * buffered requests are not left without a Server.
   *
   * `pendingExits` are processes this switch killed or abandoned without
   * observing their exit: the previous one when it vanished mid-switch, and the
   * replacement if it already received `activate`. The restart is deferred
   * until each is confirmed gone, mirroring the crash path, so no two processes
   * write to the same storage.
   */
  private rollbackToPrevious(pendingExits: readonly ServerState[]): void {
    if (this.deps.slot.isTerminal) {
      return;
    }
    for (const server of pendingExits) {
      this.recordAbandoned(server);
    }
    this.deps.recoverAfterExits();
  }
}
