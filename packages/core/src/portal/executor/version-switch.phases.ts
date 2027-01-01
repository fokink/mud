import type { SpawnedServer } from '../../ipc/spawn-port.ts';
import { SHUTDOWN_ACK_SLACK_MS } from '../../shared/budget.ts';
import { settleWithin } from '../../shared/timeout.ts';
import {
  clampTimerDelay,
  messageOf,
  toError,
} from '../../shared/validation.ts';
import {
  buildServer,
  closeChannelQuietly,
  ensureExited,
  killQuietly,
} from './server-launcher.ts';
import type { ServerState } from './server-slot.ts';
import type {
  SwitchBarrier,
  SwitchDeps,
  SwitchOperation,
} from './version-switch.types.ts';

/** Stage, retire and activate in order so only one process can write storage. */
export class VersionSwitchPhases {
  protected readonly deps: SwitchDeps;

  constructor(deps: SwitchDeps) {
    this.deps = deps;
  }

  private interrupted(op: SwitchOperation): boolean {
    return op.abortError !== undefined || this.deps.slot.isTerminal;
  }

  /**
   * Spawns the replacement and waits for `prepared`, bounded by
   * `startTimeoutMs`. A process that never prepares is abandoned (killed) and
   * the previous Server is untouched, so the switch can fail without an outage.
   */
  protected async stageReplacement(op: SwitchOperation): Promise<boolean> {
    if (this.interrupted(op)) return false;
    let spawned: SpawnedServer;
    try {
      spawned = op.spawn();
    } catch (error) {
      op.failure = new Error(`spawn failed: ${messageOf(error)}`);
      return false;
    }
    const server = buildServer(spawned, this.deps.slot.nextGeneration());
    op.staged = server;
    this.deps.attach(server);
    if (this.interrupted(op) || server.closed) {
      op.failure ??= op.stagedLost;
      return false;
    }
    try {
      server.handshakePhase = 'awaiting-prepared';
      server.channel.send({ type: 'hello' });
    } catch (error) {
      op.stagedLost = new Error(`hello failed: ${messageOf(error)}`);
      op.failure = op.stagedLost;
      return false;
    }
    return this.awaitBarrier(
      op,
      op.prepared,
      'prepared',
      this.deps.startTimeoutMs,
    );
  }

  /**
   * Stops the current Server. `closed` ends its bounded shutdown, not necessarily
   * its writes. Only an observed exit lets us activate the replacement.
   */
  protected async retirePrevious(op: SwitchOperation): Promise<boolean> {
    // A replacement lost after `prepared` is only recorded; this is the last
    // point where failing still leaves the previous Server serving.
    if (op.stagedLost !== undefined) {
      op.failure ??= op.stagedLost;
      return false;
    }
    if (this.interrupted(op)) return false;
    const previous = op.previous;
    const logger = this.deps.logger;
    op.phase = 'retiring';
    if (previous === undefined) {
      op.previousGone = true;
      return true;
    }
    this.deps.clearStableTimer();
    previous.retiring = true;
    if (!previous.closed && previous.ready) {
      if (this.interrupted(op)) return false;
      try {
        previous.shutdownSent = true;
        previous.channel.send({
          type: 'shutdown',
          timeoutMs: this.deps.shutdownTimeoutMs,
        });
      } catch (error) {
        // The process died between the switch and this send; the channel close
        // handler reports the same thing.
        previous.handshakePhase = 'sealed';
        logger.warn(
          { pid: previous.pid, reason: messageOf(error) },
          'shutdown message could not be sent',
        );
      }
      const acknowledged = await this.awaitPreviousClosed(op, previous);
      previous.handshakePhase = 'sealed';
      if (op.abortError !== undefined) {
        op.failure = op.abortError;
        return false;
      }
      if (!acknowledged && !previous.closed) {
        logger.warn(
          {
            pid: previous.pid,
            timeoutMs: this.ackWaitMs,
            ready: previous.ready,
          },
          'server did not finish shutting down; killing it',
        );
        killQuietly(previous, logger);
      }
    }
    const exited = await ensureExited(previous, logger, {
      kill: 'server process did not exit; killing it before switching',
    });
    closeChannelQuietly(previous, 'portal is switching servers', logger);
    if (op.abortError !== undefined) {
      // `close()` took over while the old process was exiting. Its own path
      // finishes the shutdown, including the exit wait, so nothing is recorded
      // here and nothing may be activated now. Whether the exit was observed is
      // `exitsPending`'s business, not this flag's.
      op.failure = op.abortError;
      op.previousGone = true;
      return false;
    }
    if (!exited) {
      // Killed but its exit could not be observed. It cannot be treated as
      // serving any more, so the switch fails and rolls back — but the restart
      // waits for this exit like the crash path does, because the process may
      // still hold storage.
      op.failure = new Error(
        'previous server process did not exit before the switch',
      );
      op.previousGone = true;
      op.exitsPending.push(previous);
      return false;
    }
    op.previousGone = true;
    logger.info({ pid: previous.pid }, 'previous server retired');
    return true;
  }

  /**
   * Opening storage must follow the previous writer's exit. After local
   * `ready`, select the replacement and wait separately for `granted`.
   */
  protected async activateReplacement(op: SwitchOperation): Promise<void> {
    // Before the phase moves: a replacement lost during retirement is reported
    // as that loss and stage, not as a failed `activate`.
    if (op.stagedLost !== undefined) {
      op.failure ??= op.stagedLost;
      return;
    }
    if (this.interrupted(op)) return;
    const staged = op.staged;
    op.phase = 'activating';
    if (staged === undefined) {
      op.failure = new Error('the replacement was never spawned');
      return;
    }
    // Retained processes from earlier failures also block activation,
    // even when this switch confirmed its own previous process's exit.
    try {
      this.deps.slot.assertNoOtherLiveServer(staged);
    } catch (error) {
      op.failure = toError(error);
      return;
    }
    if (this.interrupted(op)) return;
    try {
      // Delivery may take effect before send throws or invokes a sync handler.
      staged.handshakePhase = 'awaiting-ready';
      op.activated = true;
      staged.channel.send({ type: 'activate' });
    } catch (error) {
      op.stagedLost = new Error(`activate failed: ${messageOf(error)}`);
      op.failure = op.stagedLost;
      return;
    }
    const ready = await this.awaitBarrier(
      op,
      op.ready,
      'become ready',
      this.deps.startTimeoutMs,
    );
    if (!ready || this.interrupted(op)) {
      return;
    }
    if (staged.closed || staged.exited || op.stagedLost !== undefined) {
      // The process died before this continuation ran. Fail before promotion
      // so recovery still uses the previous version, not the dead candidate.
      op.stagedLost ??= new Error(
        'replacement server exited before it could be promoted',
      );
      op.failure ??= op.stagedLost;
      return;
    }
    // Promotion selects the writer. Only grant acknowledgement releases requests.
    op.promoted = true;
    this.deps.slot.selectReplacement(staged);
    // From selection onward, even a missing grant acknowledgement recovers
    // with the replacement's spawn rather than rolling back.
    this.deps.adoptSpawn(op.spawn);
    this.deps.clearRestartTimer();
    if (this.interrupted(op)) return;
    this.deps.grant(staged);
    const confirmed = await this.awaitBarrier(
      op,
      op.granted,
      'confirm grant',
      this.deps.startTimeoutMs,
    );
    if (this.interrupted(op) || op.promotedLost) return;
    if (!confirmed) {
      this.deps.lose(staged, 'grant acknowledgement timed out');
      return;
    }
    this.deps.slot.markReady(staged);
    this.deps.startStableTimer();
    if (staged.declaredMaxDurationMs !== undefined) {
      this.deps.adoptCeiling(staged.declaredMaxDurationMs);
    }
    this.deps.pump(() => {
      this.deps.logger.info({ pid: staged.pid }, 'replacement server ready');
    });
    if (this.interrupted(op) || op.promotedLost) {
      // The first flush killed the promoted process; `onServerLost` already
      // took the crash path (restart scheduled), so this is not a completed
      // switch and `finishSwitch` rejects it.
      return;
    }
    this.deps.logger.info({ pid: staged.pid }, 'server switch completed');
  }

  /**
   * Waits for one handshake barrier, racing the process's exit, an abort from
   * `close()` and the timeout. On any non-barrier outcome it records the reason
   * in `op.failure`, which `finishSwitch` turns into the rejection.
   */
  private async awaitBarrier(
    op: SwitchOperation,
    barrier: SwitchBarrier,
    what: string,
    timeoutMs: number,
  ): Promise<boolean> {
    if (barrier.seen) {
      return true;
    }
    const staged = op.staged;
    if (staged === undefined) {
      op.failure ??= new Error('the replacement was never spawned');
      return false;
    }
    const outcome = await settleWithin(
      Promise.race([
        barrier.promise.then(() => 'barrier' as const),
        op.abortSignal.then(() => 'aborted' as const),
        staged.closedSignal.promise.then(() => 'lost' as const),
      ]),
      timeoutMs,
    );
    if (outcome.status === 'timeout') {
      this.deps.logger.warn(
        { pid: staged.pid, timeoutMs, expected: what },
        'replacement server did not reach its barrier before the switch timeout',
      );
      op.failure ??= new Error(
        `replacement did not ${what} within ${timeoutMs}ms`,
      );
      return false;
    }
    if (outcome.status === 'rejected') {
      op.failure ??= toError(outcome.error);
      return false;
    }
    const result = outcome.value;
    if (result === 'barrier') {
      return true;
    }
    if (result === 'aborted') {
      op.failure ??= op.abortError;
      return false;
    }
    op.stagedLost ??= new Error(`replacement server exited before ${what}`);
    op.failure ??= op.stagedLost;
    return false;
  }

  /**
   * The wait for a retiring process's `closed`: the shutdown budget plus the
   * ack slack. Derived, not declared — each input passes construction's
   * ceiling check, but the sum can cross it, and Bun would clamp the overflow
   * to 1ms, killing a Server that was still draining. Capped here; an explicit
   * option is rejected instead (see `assertTimerDelay`).
   */
  private get ackWaitMs(): number {
    return clampTimerDelay(this.deps.shutdownTimeoutMs + SHUTDOWN_ACK_SLACK_MS);
  }

  /** Waits for `closed` from the retiring process, bounded and abortable. */
  private async awaitPreviousClosed(
    op: SwitchOperation,
    previous: ServerState,
  ): Promise<boolean> {
    if (previous.closed || previous.shutdownAcknowledged) {
      return true;
    }
    const outcome = await settleWithin(
      Promise.race([
        previous.closedSignal.promise.then(() => 'closed' as const),
        op.abortSignal.then(() => 'aborted' as const),
      ]),
      this.ackWaitMs,
    );
    return outcome.status === 'settled' && outcome.value === 'closed';
  }
}
