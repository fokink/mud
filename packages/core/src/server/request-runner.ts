import type { CancelMessage, RequestMessage } from '../ipc/protocol.ts';
import type { LogFields } from '../logging/types.ts';
import type { ExecutorOutcome } from '../shared/executor.ts';
import { requestLogFields } from '../shared/identity.ts';
import { elapsedMs, settleWithin } from '../shared/timeout.ts';
import { messageOf } from '../shared/validation.ts';
import { FRAMEWORK_SHUTDOWN, INTERNAL_ERROR } from '../shared/wire-codes.ts';
import type { ResultWriterDeps } from './request-result-writer.ts';
import { report, resultEnvelope } from './request-result-writer.ts';
import type { Runtime } from './server-startup.ts';

interface PendingRequest {
  readonly message: RequestMessage;
  started: boolean;
  /**
   * An accepted cancel retires this attempt. Before dispatch it skips work;
   * after dispatch it suppresses the result, even if COMMIT already started.
   */
  cancelledCode: string | undefined;
  duplicateLogged: boolean;
}

export interface RequestRunnerDeps extends ResultWriterDeps {
  readonly runtime: Runtime;
  /**
   * Whether the process still takes new work. A refused request is answered
   * with `FRAMEWORK_SHUTDOWN` rather than dropped.
   */
  readonly accepting: () => boolean;
}

/**
 * Owns the request half of the Server process: which requests are in flight,
 * which handlers are still running, and every log line and result that follows
 * from one of them.
 *
 * `drain` is here because it is the one consumer that needs both collections at
 * once. What the process itself reports about them — a count in a `hello` or
 * `shutdown` line, the ids in a stuck close — goes through the getters, which
 * exist only to fill those fields.
 */
export class RequestRunner {
  private readonly deps: RequestRunnerDeps;
  // Portal settles locally before forwarding cancel, so a fresh attempt can
  // arrive before the old cancel. Keep both independently addressable.
  private readonly inFlight = new Map<string, Map<number, PendingRequest>>();
  /** Shutdown waits for execution to unwind, even after an id is released. */
  private readonly executing = new Map<PendingRequest, Promise<void>>();

  constructor(deps: RequestRunnerDeps) {
    this.deps = deps;
  }

  /** Count of requests that have not reached a terminal state. */
  get pending(): number {
    let count = 0;
    for (const attempts of this.inFlight.values()) count += attempts.size;
    return count;
  }

  /** Count of handler executions still running. */
  get running(): number {
    return this.executing.size;
  }

  /** One id per pending attempt, in admission order even when ids repeat. */
  get pendingRequestIds(): readonly string[] {
    const ids: string[] = [];
    for (const entry of this.executing.keys()) {
      const { requestId, attemptId } = entry.message;
      if (this.inFlight.get(requestId)?.get(attemptId) === entry) {
        ids.push(requestId);
      }
    }
    return ids;
  }

  /** Accepts one request: duplicate check, then execution. */
  accept(message: RequestMessage): void {
    // The same in-flight attempt is owed its original result even during shutdown.
    const attempts = this.inFlight.get(message.requestId);
    const existing = attempts?.get(message.attemptId);
    if (existing !== undefined) {
      if (!existing.duplicateLogged) {
        existing.duplicateLogged = true;
        this.deps.logger.warn(
          {
            ...this.requestFields(message),
            code: 'DUPLICATE_REQUEST',
            replayCount: message.replayCount,
            reason: 'request is already in flight',
          },
          'duplicate delivery ignored',
        );
      }
      return;
    }
    if (!this.deps.accepting()) {
      // A refused input gets a stable code rather than silence.
      // Portal may already have the request on the wire and will not settle it
      // until a result or its own deadline arrives, so dropping it here would
      // spend the whole timeout budget to learn what this line already knows.
      this.deps.logger.warn(
        {
          ...this.requestFields(message),
          code: 'SERVER_SHUTTING_DOWN',
          reason: 'request arrived after shutdown started',
        },
        'request refused',
      );
      this.deps.send(
        {
          ...resultEnvelope(message),
          ok: false,
          error: {
            code: FRAMEWORK_SHUTDOWN,
            message: 'server is shutting down',
          },
        },
        'shutdown result',
      );
      return;
    }
    const entry: PendingRequest = {
      message,
      started: false,
      cancelledCode: undefined,
      duplicateLogged: false,
    };
    if (attempts === undefined) {
      this.inFlight.set(
        message.requestId,
        new Map([[message.attemptId, entry]]),
      );
    } else {
      attempts.set(message.attemptId, entry);
    }
    // Added synchronously so a `shutdown` in the same batch has a fixed set of
    // requests to wait for, including ones still inside the pre-start window.
    const work = this.executeRequest(entry).catch((error: unknown) => {
      // `executeRequest` is written not to throw; this keeps one unexpected
      // throw from becoming an unhandled rejection in the IPC callback.
      this.deps.logger.error(
        {
          ...this.requestFields(message),
          code: INTERNAL_ERROR,
          reason: messageOf(error),
        },
        'request execution failed unexpectedly',
      );
    });
    this.executing.set(entry, work);
    // `work` already maps every failure to a log line, so it never rejects and
    // a single fulfilled handler is enough to retire it from the drain set.
    void work.then(() => {
      this.executing.delete(entry);
      return undefined;
    });
  }

  /** Cancels an in-flight request; no-op for unknown or finished ids. */
  cancel(message: CancelMessage): void {
    const attempts = this.inFlight.get(message.requestId);
    if (attempts === undefined) {
      this.deps.logger.debug(
        {
          requestId: message.requestId,
          code: message.code,
          reason: 'no request in flight',
        },
        'cancel ignored',
      );
      return;
    }
    const entry = attempts.get(message.attemptId);
    if (entry === undefined) {
      // A single active request can supply log context, never a cancel target.
      const only =
        attempts.size === 1 ? attempts.values().next().value : undefined;
      this.deps.logger.debug(
        {
          ...(only === undefined
            ? { requestId: message.requestId }
            : this.requestFields(only.message)),
          reason: 'attempt id mismatch',
        },
        'cancel ignored',
      );
      return;
    }
    // A running handler cannot be preempted. If the dispatcher already went
    // terminal its result is still owed; only an accepted cancel retires it.
    if (
      entry.started &&
      !this.deps.runtime.dispatcher.cancel(
        message.requestId,
        message.code,
        entry.message.attemptId,
      )
    ) {
      this.deps.logger.debug(
        {
          ...this.requestFields(entry.message),
          code: message.code,
          reason: 'request reached a terminal state before the cancel',
        },
        'cancel ignored',
      );
      return;
    }
    entry.cancelledCode = message.code;
    this.retire(entry);
    if (entry.started) {
      this.deps.logger.warn(
        {
          ...this.requestFields(entry.message),
          code: message.code,
          reason: 'transaction invalidated while the handler runs',
        },
        'cancel applied to a running handler',
      );
      return;
    }
    this.deps.logger.info(
      { ...this.requestFields(entry.message), code: message.code },
      'request cancelled before start',
    );
  }

  /** A cancel can free the slot before the old execution unwinds. */
  private retire(entry: PendingRequest): void {
    const { requestId, attemptId } = entry.message;
    const attempts = this.inFlight.get(requestId);
    if (attempts?.get(attemptId) !== entry) return;
    attempts.delete(attemptId);
    if (attempts.size === 0) this.inFlight.delete(requestId);
  }

  /**
   * Waits for the accepted requests to settle, but not forever. A backend whose
   * `close` awaits its queue (SQLite does) makes `executor.close()` wait for the
   * handler too, so an unbounded drain would postpone `closed` past any budget
   * Portal is willing to wait for. Unfinished requests are reported rather than
   * silently abandoned; their ids say which handler is holding the process.
   */
  async drain(limitMs: number): Promise<void> {
    const drained = await settleWithin(
      Promise.allSettled(this.executing.values()),
      limitMs,
    );
    if (drained.status === 'timeout') {
      this.deps.logger.error(
        {
          code: 'SHUTDOWN_DRAIN_TIMEOUT',
          timeoutMs: limitMs,
          pendingRequests: this.pending,
          requestIds: this.pendingRequestIds,
        },
        'shutdown drain exceeded its budget; closing anyway',
      );
    }
  }

  /**
   * Log fields for one request: its ids, plus the Extension that registered the
   * handler when one did. The registration metadata lives in the
   * dispatcher, so the lookup goes through it; a method no Extension owns gets
   * no `extension` key at all rather than an `undefined` one.
   */
  private requestFields(message: RequestMessage): LogFields {
    const fields: LogFields = requestLogFields(message);
    const extension = this.deps.runtime.dispatcher.extensionOf(message.method);
    if (extension !== undefined) {
      fields.extension = extension;
    }
    return fields;
  }

  /**
   * Runs one accepted request to a terminal state and reports it. Never
   * rejects: its only caller is the IPC callback, which has no one to hand a
   * failure to, and `run`'s shutdown wait relies on it settling.
   */
  private async executeRequest(entry: PendingRequest): Promise<void> {
    const { message } = entry;
    let startedAt: number;
    let outcome: ExecutorOutcome;
    try {
      // One microtask of grace: a cancel queued in the same batch as its
      // request (in-memory delivery, or the channel's buffered flush at
      // registration) lands here and saves the handler from running at all.
      // Over real IPC each message is its own event-loop turn, so a cancel
      // usually arrives after `started` — that window is the only cancel that
      // can actually stop work (JS cannot preempt a running handler),
      // and widening it would delay every request on the hot path.
      await Promise.resolve();
      const beforeStart = entry.cancelledCode;
      if (beforeStart !== undefined) {
        this.deps.logger.info(
          {
            ...this.requestFields(message),
            code: beforeStart,
            reason: 'cancelled before the handler started',
          },
          'cancelled request skipped',
        );
        return;
      }
      entry.started = true;
      startedAt = performance.now();
      outcome = await this.executeSafely(message);
      if (entry.cancelledCode !== undefined) {
        // An accepted cancel is the only terminal state this request may have,
        // whatever the outcome says. Portal settled the id when it sent the
        // cancel, so a result now would be a late answer nobody can match, and
        // its events would announce a request Portal reported as cancelled. A
        // COMMIT that already started may still have committed (the dispatcher
        // logs it as `CANCEL_LOST_TO_COMMIT`), so suppressing the outcome is not
        // proof that nothing was written.
        this.deps.logger.warn(
          {
            ...this.requestFields(message),
            code: entry.cancelledCode,
            durationMs: elapsedMs(startedAt),
            reason: 'result suppressed after cancel',
          },
          'cancelled request finished; result not sent',
        );
        return;
      }
    } finally {
      this.retire(entry);
    }
    // Result delivery can synchronously admit another request with this id.
    report(
      this.deps,
      message,
      this.requestFields(message),
      outcome,
      elapsedMs(startedAt),
    );
  }

  private async executeSafely(
    message: RequestMessage,
  ): Promise<ExecutorOutcome> {
    try {
      // Pass the message intact: DispatcherExecutor forwards attemptId as
      // internal metadata without exposing it to the Handler. Its timeoutMs
      // also preserves the remaining Portal deadline.
      return await this.deps.runtime.executor.execute(message);
    } catch (error) {
      // The executor contract forbids throwing, but an escaping throw still
      // has to produce a result, or Portal waits for one that never comes.
      return {
        ok: false,
        error: { code: INTERNAL_ERROR, message: messageOf(error) },
      };
    }
  }
}
