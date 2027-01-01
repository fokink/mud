import type { SpawnedServer } from '../../ipc/spawn-port.ts';
import { settleWithin } from '../../shared/timeout.ts';
import { messageOf, toError } from '../../shared/validation.ts';
import { closeChannelQuietly, killQuietly } from './server-launcher.ts';
import type { ServerState } from './server-slot.ts';
import { VersionSwitchRecovery } from './version-switch.recovery.ts';
import { newBarrier } from './version-switch.types.ts';
import type { SwitchOperation } from './version-switch.types.ts';

export type { SwitchDeps, SwitchOperation } from './version-switch.types.ts';

/**
 * Coordinates a switch from entry through stage, retire, activate and recovery.
 * The phase and recovery details live in focused modules; this facade retains
 * the executor-facing lifecycle and server-loss decisions.
 */
export class VersionSwitch extends VersionSwitchRecovery {
  /**
   * Replaces the Server process with one built from `spawn` without dropping
   * the recovery barrier.
   *
   * The order is the whole point and cannot be rearranged: spawn and wait for
   * `prepared` (no storage is opened yet), retire the current process and wait
   * for it to exit, and only then send `activate` and wait for `ready`. A
   * prepared Server is not a writer, so it may exist beside the old one; an
   * activated one is, so `activate` must never be sent while the old process
   * could still hold storage. After `ready`, promotion selects the new writer;
   * only `granted` releases buffered requests.
   *
   * Failure before retirement leaves the old process serving. After retirement
   * we restart the previous version only until promotion: the new writer may
   * already have started work even when its grant acknowledgement is lost.
   */
  switchTo(options: { spawn: () => SpawnedServer }): Promise<void> {
    const slot = this.deps.slot;
    if (slot.switching !== undefined) {
      return Promise.reject(
        new Error('an ipc executor switch is already in progress'),
      );
    }
    if (slot.status !== 'ready') {
      return Promise.reject(
        new Error(`ipc executor cannot switch while ${slot.status}`),
      );
    }
    // A loss revokes this generation before calling out to close its channel.
    // That callback can re-enter while the slot still says ready.
    const previous = slot.server;
    if (!previous?.lifecycle.running) {
      return Promise.reject(
        new Error('ipc executor cannot switch: no running server'),
      );
    }
    try {
      slot.assertNoOtherLiveServer(previous);
    } catch (error) {
      return Promise.reject(toError(error));
    }
    const deferred = Promise.withResolvers<void>();
    const completion = Promise.withResolvers<void>();
    const abortSignal = Promise.withResolvers<void>();
    let spawn: () => SpawnedServer;
    const op: SwitchOperation = {
      get spawn() {
        return spawn;
      },
      resolve: deferred.resolve,
      reject: deferred.reject,
      completion: completion.promise,
      markComplete: completion.resolve,
      abortSignal: abortSignal.promise,
      abort: (error, byClose) => {
        // Close can take ownership after a loss has already set the cause.
        op.closeAborted ||= byClose;
        if (op.abortError !== undefined) {
          return;
        }
        op.abortError = error;
        abortSignal.resolve();
      },
      abortError: undefined,
      closeAborted: false,
      phase: 'preparing',
      staged: undefined,
      previous,
      promoted: false,
      promotedLost: false,
      stagedLost: undefined,
      prepared: newBarrier(),
      ready: newBarrier(),
      granted: newBarrier(),
      failure: undefined,
    };
    // Claim the slot before a caller's getter can re-enter close() or switchTo().
    // Snapshot the factory once for both staging and post-promotion recovery.
    slot.beginSwitch(op);
    try {
      spawn = options.spawn;
    } catch (error) {
      // Snapshot while the switch owns the slot: logging after release must
      // not re-enter a caller's message getter during recovery.
      op.failure = new Error(messageOf(error));
    }
    if (op.abortError !== undefined || op.failure !== undefined) {
      void this.completeSwitch(op);
      return deferred.promise;
    }
    this.deps.logger.info({}, 'server switch started');
    void this.runSwitch(op);
    return deferred.promise;
  }

  /**
   * Reports a process loss to the switch. Returns true when the switch owns the
   * loss and the caller must stop; false when the loss is an ordinary crash of
   * the current Server, which the crash path handles.
   *
   * The order of the branches is load-bearing: a staged process that was never
   * promoted is not a crash, a promoted one is, and the previous process's
   * death is expected during its own retirement.
   */
  onServerLost(server: ServerState, reason: string): boolean {
    const op = this.deps.slot.switching;
    if (op?.staged === server && !op.promoted) {
      // A barrier wait reacts to lifecycle.closed; retirement and activation
      // check this record before they start.
      op.stagedLost ??= new Error(`replacement server lost: ${reason}`);
      if (server.lifecycle.needsKill) {
        killQuietly(server, this.deps.logger);
      }
      return true;
    }
    if (op?.staged === server) {
      // Promoted, but the switch has not settled yet: this is an ordinary crash
      // of the current Server, handled by the crash path below (clear the
      // current Server, wait for the exit, schedule the restart). The switch
      // must not report success for a process that is already gone.
      op.promotedLost = true;
      op.stagedLost ??= new Error(
        `replacement server lost after promotion: ${reason}`,
      );
      op.failure ??= op.stagedLost;
      return false;
    }
    if (op?.previous === server) {
      // The old process died during its own retirement. That is the expected
      // exit, not a crash: do not restart beside it or log a crash. It is not
      // "lost" either — the switch asked it to stop.
      if (server.retiring) return true;
      // It crashed before retirement. The slot retains this generation as a
      // writer until exit confirmation, even after it stops being current.
      this.deps.slot.clearIfCurrent(server);
      if (server.lifecycle.needsKill) killQuietly(server, this.deps.logger);
      op.abort(
        new Error(`previous server lost during the switch: ${reason}`),
        false,
      );
      return true;
    }
    return false;
  }

  /**
   * Interrupts a `switchTo` and waits (bounded) for it to settle. `close()`
   * takes over the current Server, which can already be the replacement if
   * the switch is awaiting `granted`. No rollback or restart follows.
   */
  async abortSwitchForClose(): Promise<void> {
    const op = this.deps.slot.switching;
    if (op === undefined) {
      return;
    }
    op.abort(new Error('ipc executor is closing: server switch aborted'), true);
    const done = await settleWithin(op.completion, this.deps.shutdownTimeoutMs);
    if (done.status === 'timeout') {
      // The switch's own awaits are bounded by `startTimeoutMs`; a completion
      // that outlives the shutdown budget means a process it staged is still
      // around. Kill it directly; the slot retains it for `doClose`.
      const staged = op.staged;
      if (staged?.lifecycle.running) {
        staged.lifecycle.close();
        killQuietly(staged, this.deps.logger);
        closeChannelQuietly(
          staged,
          'switch aborted by close',
          this.deps.logger,
        );
      }
      this.deps.logger.warn(
        { timeoutMs: this.deps.shutdownTimeoutMs },
        'server switch did not finish before the shutdown timeout',
      );
    }
  }

  /** The switch sequence; always settles `op` and releases the slot's switch. */
  private async runSwitch(op: SwitchOperation): Promise<void> {
    try {
      if (!(await this.stageReplacement(op))) {
        return;
      }
      if (!(await this.retirePrevious(op))) {
        return;
      }
      await this.activateReplacement(op);
    } catch (error) {
      op.failure ??= toError(error);
    } finally {
      await this.completeSwitch(op);
    }
  }
}
