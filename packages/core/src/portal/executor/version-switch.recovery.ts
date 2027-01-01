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
  protected async completeSwitch(op: SwitchOperation): Promise<void> {
    try {
      await this.cleanUpCandidate(op);
      this.finishSwitch(op);
    } catch (error) {
      // Even an unexpected cleanup failure must settle the caller and release
      // a close waiting on completion, not escape the detached switch task.
      this.deps.slot.releaseSwitch(op);
      op.reject(toError(error));
    } finally {
      op.markComplete();
    }
  }

  private async cleanUpCandidate(op: SwitchOperation): Promise<void> {
    const staged = op.staged;
    if (!staged) return;
    if (!op.promoted && staged.lifecycle.close()) {
      if (staged.lifecycle.needsKill) killQuietly(staged, this.deps.logger);
      closeChannelQuietly(staged, 'switch abandoned', this.deps.logger);
    }
    // Loss (including a synchronous kill) can precede stderr drain. This wait
    // is diagnostic only. The slot retains every spawn until confirmed exit.
    if (op.stagedLost || staged.lifecycle.state === 'exit-recorded') {
      await settleWithin(staged.lifecycle.exitPromise, SWITCH_STDERR_GRACE_MS);
    }
  }

  private finishSwitch(op: SwitchOperation): void {
    const { slot } = this.deps;
    if (op.promoted && !op.promotedLost && !op.closeAborted) {
      slot.releaseSwitch(op);
      op.resolve();
      return;
    }

    // Snapshot the original cause, but keep the operation visible while any
    // diagnostic or logger can synchronously lose a process or call close().
    const cause = op.abortError ?? op.failure ?? op.stagedLost;
    const reason = cause
      ? messageOf(cause)
      : 'ipc executor switch ended unexpectedly';
    const tail = snapshotTail(op.staged);
    const message = withStderrTail(reason, tail);
    const previous = op.previous;
    if (
      !op.promoted &&
      !op.closeAborted &&
      !previous.retiring &&
      previous.lifecycle.running
    ) {
      this.deps.reportFallback(previous, op.phase, reason);
    }

    // Commit once. Error details and delivery share this exact decision, not
    // two snapshots across a user callback. After promotion loss belongs to
    // the normal crash path; after a close abort there is no restart at all.
    const previousServing = !op.promoted && slot.resumeServing(op);
    const rolledBack = !previousServing && !op.promoted && !op.closeAborted;
    slot.releaseSwitch(op);
    op.reject(
      new ServerSwitchError(message, {
        stage: op.phase,
        previousServing,
        rolledBack,
        promoted: op.promoted,
        closeAborted: op.closeAborted,
        pendingExits: slot.pendingExits.length,
        ...(tail === undefined ? {} : { stderrTail: tail }),
      }),
    );
    if (previousServing) {
      this.deps.pump();
    } else if (rolledBack) {
      this.deps.logger.warn(
        { reason, phase: op.phase, pendingExits: slot.pendingExits.length },
        previous.retiring
          ? 'server switch failed after the previous server retired; restarting the previous version'
          : 'server switch failed because the previous server was lost; restarting the previous version',
      );
      this.deps.recoverAfterExits();
    }
  }
}
