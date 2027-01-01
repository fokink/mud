import { randomUUID } from 'node:crypto';
import { isPromise } from 'node:util/types';

import { createJsonLogger } from '../logging/json-logger.ts';
import { safeLogger } from '../logging/safe-logger.ts';
import type { Logger } from '../logging/types.ts';
import type { NoticeBatch } from '../shared/events.ts';
import { elapsedMs, tightenTimeout } from '../shared/timeout.ts';
import {
  assertPositiveSafeInteger,
  MAX_TIMER_DELAY_MS,
  messageOf,
} from '../shared/validation.ts';
import {
  FrameworkTimeoutError,
  RequestCancelledError,
} from '../shared/wire-codes.ts';
import type { StorageBackend } from '../storage/types.ts';
import {
  assertActive,
  EventBuffer,
  EXPIRED_MESSAGE,
  guard,
  logLostCommit,
  recordEvent,
  recordMultiEvent,
  resolveMaxEventsPerRequest,
} from './dispatcher-scope.ts';
import type { StorageScope } from './dispatcher-scope.ts';
import type {
  WorkContext,
  WorkHandler,
  WorkLimits,
  WorkOptions,
  WorkOutcome,
} from './work.ts';
import { resolveWorkLimits } from './work.ts';

interface ExecutionOptions extends WorkLimits {
  backend: StorageBackend;
  timeoutMs: number;
  logger?: Logger;
  maxPendingRequests?: number;
  maxEventsPerRequest?: number;
}

export function executionLimits(options: Omit<ExecutionOptions, 'backend'>) {
  const { timeoutMs } = options;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(
      `timeoutMs must be a positive finite number, got ${timeoutMs}`,
    );
  }
  if (timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `timeoutMs must not exceed ${MAX_TIMER_DELAY_MS}ms (the largest setTimeout delay), got ${timeoutMs}`,
    );
  }
  const { maxPendingRequests = 256 } = options;
  assertPositiveSafeInteger(maxPendingRequests, 'maxPendingRequests');
  return {
    timeoutMs,
    maxPendingRequests,
    maxEventsPerRequest: resolveMaxEventsPerRequest(
      options.maxEventsPerRequest,
    ),
    ...resolveWorkLimits(options),
  };
}

type Source = 'request' | 'work';

/** A distinct object per admission, even for a replay with the same IDs. */
export class Admission {
  // The budget includes the pre-dispatch yield and synchronous setup hooks.
  readonly startedAt = performance.now();
  readonly done = Promise.withResolvers<void>();
  // The terminal error belongs to the admission, even if setup never reaches start.
  cancellation?: RequestCancelledError;
  // Setup can synchronously re-enter cancel before there is a scope to abort.
  private state: 'pending' | 'settled' | ((code: string) => void) = 'pending';
  // The caller owns the pre-start window and reporting; the execution owns the
  // policy, handler and transaction. Either can outlive the other.
  private owners = 1;

  constructor(
    readonly source: Source,
    readonly id: string,
    private readonly retire: () => void,
  ) {}

  get cancelledCode(): string | undefined {
    return this.cancellation?.code;
  }

  cancel(code: string): 'pending' | 'running' | undefined {
    if (this.state === 'settled') return undefined;
    this.cancellation = new RequestCancelledError(this.id, code);
    if (this.state === 'pending') {
      this.state = 'settled';
      return 'pending';
    }
    this.state(code);
    return 'running';
  }

  start(interrupt: (code: string) => void): void {
    if (this.cancellation) throw this.cancellation;
    this.state = interrupt;
  }

  settle(): boolean {
    if (this.state === 'settled') return false;
    this.state = 'settled';
    return true;
  }

  hold(): void {
    this.owners += 1;
  }

  release(): void {
    this.owners -= 1;
    if (this.owners === 0) {
      this.retire();
      this.done.resolve();
    }
  }
}

interface ExecutionPlan<T> extends WorkOptions {
  readonly logger: Logger;
  readonly method?: string;
  readonly authorize?: (
    signal: AbortSignal,
    check: () => void,
  ) => Promise<void>;
  readonly invoke: (
    context: Omit<WorkContext, 'workId' | 'extension'>,
    scope: StorageScope,
    events: EventBuffer,
  ) => T | Promise<T>;
}

class WorkInterruption extends Error {
  readonly #code: 'WORK_TIMEOUT' | 'WORK_CANCELLED';

  constructor(code: 'WORK_TIMEOUT' | 'WORK_CANCELLED', reason: string) {
    super(reason);
    this.#code = code;
  }

  get code() {
    return this.#code;
  }

  static is(value: unknown): value is WorkInterruption {
    // A private brand check never asks an external throw for its prototype.
    return typeof value === 'object' && value !== null && #code in value;
  }
}

/** Server-local admission and lifetime. No transport or backend ownership here. */
export class ServerExecution {
  readonly logger: Logger;
  private readonly backend: StorageBackend;
  private readonly limits: ReturnType<typeof executionLimits>;
  private readonly requests = new Set<Admission>();
  private readonly work = new Set<Admission>();
  private stopped = false;
  private readonly workStop = new AbortController();

  get workStopping(): AbortSignal {
    return this.workStop.signal;
  }

  stopWork(): void {
    this.workStop.abort();
  }

  constructor(options: ExecutionOptions) {
    this.backend = options.backend;
    this.limits = executionLimits(options);
    this.logger = safeLogger(options.logger ?? createJsonLogger()).child({
      component: 'dispatcher',
    });
  }

  stop(): void {
    this.stopped = true;
    this.stopWork();
  }

  get accepting(): boolean {
    return !this.stopped;
  }

  get pending() {
    return {
      pendingRequests: this.requests.size,
      requestIds: Array.from(this.requests, (entry) => entry.id),
      pendingWork: this.work.size,
      workIds: Array.from(this.work, (entry) => entry.id),
    };
  }

  /** Stop admission first so this snapshot is closed under cancellation. */
  async drain(): Promise<void> {
    await Promise.all(
      [...this.requests, ...this.work].map((entry) => entry.done.promise),
    );
  }

  // Reserve synchronously against the same set drain waits for. A refusal is
  // not an admission and must never join the transaction queue.
  admitRequest(
    id: string,
  ): Admission | { pendingRequests: number; limit: number } {
    if (this.stopped) throw new Error('server execution is closed');
    const pendingRequests = this.requests.size;
    const limit = this.limits.maxPendingRequests;
    if (pendingRequests >= limit) return { pendingRequests, limit };
    return this.admit('request', id);
  }

  private admit(source: Source, id: string): Admission {
    const entries = source === 'request' ? this.requests : this.work;
    const entry = new Admission(source, id, () => {
      entries.delete(entry);
    });
    entries.add(entry);
    return entry;
  }

  /** Internal capability. Not handed out to registration hooks or an IPC peer. */
  async runWork(
    extension: string,
    handler: WorkHandler,
    options: WorkOptions = {},
    publish?: (batch: NoticeBatch) => void,
  ): Promise<WorkOutcome> {
    const workId = randomUUID();
    const logger = this.logger.child({ workId, extension });
    const limit = this.limits.maxPendingWork;
    const stopped = this.stopped || this.workStopping.aborted;
    if (stopped || this.work.size >= limit) {
      const code = stopped ? 'WORK_STOPPED' : 'WORK_CAPACITY';
      const reason = stopped ? 'server is stopping' : 'work capacity exhausted';
      logger.warn(
        { code, reason, pendingWork: this.work.size, limit },
        'work refused',
      );
      return { workId, ok: false, code, reason };
    }
    const entry = this.admit('work', workId);
    try {
      const { buffer } = await this.execute(entry, {
        logger,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        invoke: (context) => handler({ workId, extension, ...context }),
      });
      const events = buffer.sessionBatch();
      if (events === undefined) return { workId, ok: true };
      // Report before releasing the admission, including during hot retirement.
      publish?.({ workId, events });
      return { workId, ok: true, events };
    } catch (error) {
      const code = WorkInterruption.is(error) ? error.code : 'WORK_FAILED';
      const reason = messageOf(error);
      if (code === 'WORK_FAILED') logger.error({ code, reason }, 'work failed');
      return { workId, ok: false, code, reason };
    } finally {
      entry.release();
    }
  }

  /** Terminal settlement does not race away ownership of the underlying work. */
  execute<T>(
    entry: Admission,
    plan: ExecutionPlan<T>,
  ): Promise<{ result: T; buffer: EventBuffer }> {
    const { id, source, startedAt } = entry;
    const { logger, signal } = plan;
    const capabilities = this.backend.capabilities();
    const timeoutMs = tightenTimeout(
      Math.min(this.limits.timeoutMs, capabilities.maxTransactionDurationMs),
      plan.timeoutMs,
    );
    const deadline = startedAt + timeoutMs;
    const controller = new AbortController();
    const terminal = Promise.withResolvers<{
      result: T;
      buffer: EventBuffer;
    }>();
    const buffer =
      source === 'request'
        ? new EventBuffer(this.limits.maxEventsPerRequest)
        : new EventBuffer(this.limits.maxEventsPerWork, {
            limits: this.limits,
            logger,
          });
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A dependent signal dispatches its own event, so stopImmediatePropagation
    // on the caller's signal cannot strand a queued or idle handler.
    const cancellation = signal && AbortSignal.any([signal]);
    const externalCancel = () => interrupt(false, signal?.reason);
    const finish = () => {
      if (!entry.settle()) return false;
      scope.active = false;
      if (timer !== undefined) clearTimeout(timer);
      cancellation?.removeEventListener('abort', externalCancel);
      return true;
    };
    const interrupt = (timeout: boolean, reason: unknown) => {
      if (!finish()) return;
      const code = typeof reason === 'string' ? reason : 'cancelled';
      const failure =
        source === 'work'
          ? new WorkInterruption(
              timeout ? 'WORK_TIMEOUT' : 'WORK_CANCELLED',
              timeout ? `work timed out after ${timeoutMs}ms` : code,
            )
          : timeout
            ? new FrameworkTimeoutError(id, timeoutMs)
            : (entry.cancellation ?? new RequestCancelledError(id, code));
      terminal.reject(failure);
      controller.abort(reason);
      if (timeout) {
        logger.warn(
          source === 'request'
            ? { method: plan.method, timeoutMs }
            : { code: failure.code, timeoutMs },
          `${source} timed out`,
        );
      } else {
        logger.warn(
          { code: failure.code, durationMs: elapsedMs(startedAt) },
          `${source} cancelled`,
        );
      }
    };
    const expired = (observed = signal): boolean => {
      // An earlier abort listener can re-enter the context before ours runs.
      if (observed?.aborted) interrupt(false, observed.reason);
      else if (performance.now() >= deadline) interrupt(true, 'timeout');
      return controller.signal.aborted;
    };
    const scope: StorageScope = { active: true, writeFailed: false, expired };
    const check = (observed?: AbortSignal) => {
      if (expired(observed)) throw new Error(EXPIRED_MESSAGE);
    };
    const arm = () => {
      const delay = deadline - performance.now();
      if (delay <= 0) interrupt(true, 'timeout');
      else timer = setTimeout(arm, Math.ceil(delay));
    };
    const perform = async () => {
      try {
        check();
        if (plan.authorize !== undefined) {
          await plan.authorize(controller.signal, check);
          check();
        }
        const result = await this.backend.transaction(async (tx) => {
          // A queued transaction may not start its handler after cancellation.
          assertActive(scope);
          // A driver may reject its transaction on connection loss before a
          // callback unwinds. Both still own the resource, independently.
          entry.hold();
          let succeeded = false;
          try {
            const invoked = plan.invoke(
              {
                signal: controller.signal,
                logger,
                storage: guard(tx, scope, capabilities.transactions === 'none'),
                emitToSession: (sessionId, event, payload) =>
                  recordEvent(
                    buffer,
                    scope,
                    { kind: 'session', sessionId },
                    event,
                    payload,
                  ),
                emitToSessions: (ids, event, payload) =>
                  recordMultiEvent(buffer, scope, ids, event, payload),
              },
              scope,
              buffer,
            );
            // Promise.resolve can still be assimilating a settled subclass.
            // Plain thenables have no observable settlement; like sync returns
            // they cannot retain authority after the callback returns.
            if (isPromise(invoked)) scope.handler = invoked;
            else scope.active = false;
            const value = await invoked;
            succeeded = true;
            return value;
          } finally {
            // The handle ends before COMMIT. A synchronous handler may have
            // crossed the deadline without yielding to the timer.
            scope.active = false;
            scope.handler = undefined;
            entry.release();
            // On failure a throwing caller getter must not mask the handler error.
            check(succeeded ? signal : cancellation);
          }
        });
        if (expired()) {
          logLostCommit(logger, startedAt, source);
        } else {
          finish();
          terminal.resolve({ result, buffer });
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        // The caller's signal getter may be what threw. Only consult our
        // dependent signal and the deadline while settling the failure.
        if (expired(cancellation)) {
          logger.debug(
            { reason: messageOf(error) },
            `transaction failed but the ${source} ended as a timeout or cancel`,
          );
        } else {
          finish();
          terminal.reject(error);
        }
      } finally {
        entry.release();
      }
    };
    entry.start((reason) => interrupt(false, reason));
    if (signal?.aborted) externalCancel();
    else {
      cancellation?.addEventListener('abort', externalCancel, { once: true });
      arm();
    }
    // Only perform's finally can release this hold; setup can still throw.
    entry.hold();
    void perform();
    return terminal.promise;
  }
}
