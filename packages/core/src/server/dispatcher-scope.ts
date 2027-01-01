import type { Logger } from '../logging/types.ts';
import type {
  BufferedServerEvent,
  WorkEvent,
  ServerEventTarget,
} from '../shared/events.ts';
import type { SessionChange } from '../shared/executor.ts';
import { elapsedMs } from '../shared/timeout.ts';
import { assertPositiveSafeInteger, isRecord } from '../shared/validation.ts';
import type { ReadStatement, StorageTransaction } from '../storage/types.ts';
import type { WorkLimits } from './work.ts';

export interface StorageScope {
  active: boolean;
  readonly expired: () => boolean;
  handler?: Promise<unknown>;
  /**
   * Set after a write fails on a backend that declares `transactions: 'none'`.
   * Without rollback, further writes could compound a partial update.
   * Each request or work item gets its own scope.
   */
  writeFailed: boolean;
}

/** At most one change per request; `recordSessionChange` enforces it. */
export interface SessionChangeHolder {
  value?: SessionChange;
}

/**
 * Default number of events one request may buffer, overridable per
 * Server via `ServerProcessOptions.maxEventsPerRequest`. Buffered events are
 * bounded like every other per-request accumulation: an unbounded buffer would
 * let one handler pin memory until the request ends, and a flood of events is
 * far easier to produce than a flood of requests. Exceeding the bound is a
 * plain handler error (catchable), not a framework terminal state, because the
 * handler that emits in a loop is the one that has to decide what to drop.
 */
const DEFAULT_MAX_EVENTS_PER_REQUEST = 1024;

/**
 * Constructor-time validation, not a per-request check: a bad value is a
 * deployment error and must refuse startup. Called by both `ServerStartup.run`
 * and the `Dispatcher` constructor, so a JavaScript caller that bypasses the
 * startup path still gets the same refusal. `unknown` because a JavaScript
 * caller can pass anything the type says it cannot. The message names the full
 * contract — a safe integer, not merely a positive one — because
 * `MAX_SAFE_INTEGER + 1` is a positive integer but not a usable cap.
 */
export function resolveMaxEventsPerRequest(value: unknown): number {
  if (value === undefined) {
    return DEFAULT_MAX_EVENTS_PER_REQUEST;
  }
  assertPositiveSafeInteger(value, 'maxEventsPerRequest');
  return value;
}

/** Counts a broadcast once for emissions, but every occurrence for fan-out. */
export class EventBuffer {
  readonly events: BufferedServerEvent[] = [];
  private bytes = 2; // JSON array brackets
  private targets = 0;

  constructor(
    private readonly limit: number,
    private readonly work?: { limits: Required<WorkLimits>; logger: Logger },
  ) {}

  checkTargets(count: number): void {
    if (
      this.work &&
      count > this.work.limits.maxEventTargetsPerWork - this.targets
    ) {
      this.overflow('maxEventTargetsPerWork');
    }
  }

  append(scope: StorageScope, item: BufferedServerEvent): void {
    if (!this.work) {
      if (this.events.length >= this.limit) {
        const noun = this.limit === 1 ? 'event' : 'events';
        throw new Error(`a request may emit at most ${this.limit} ${noun}`);
      }
      this.events.push(item);
      return;
    }
    // Snapshot at emission: a later mutation must not enlarge a charged batch.
    // JSON serialization can itself run user code. Recheck the scope and all
    // budgets afterwards, before changing any counters.
    const encoded = JSON.stringify(item);
    assertActive(scope);
    if (this.events.length >= this.limit) this.overflow('maxEventsPerWork');
    this.checkTargets(item.targets.length);
    const bytes =
      Buffer.byteLength(encoded) + (this.events.length === 0 ? 0 : 1);
    if (bytes > this.work.limits.maxEventBytesPerWork - this.bytes) {
      this.overflow('maxEventBytesPerWork');
    }
    const snapshot: unknown = JSON.parse(encoded);
    if (!isRecord(snapshot)) throw new Error('invalid work event');
    this.events.push({ ...item, payload: snapshot.payload });
    this.bytes += bytes;
    this.targets += item.targets.length;
  }

  sessionBatch(): readonly WorkEvent[] | undefined {
    if (this.events.length === 0) return undefined;
    if (
      !this.events.every((item): item is WorkEvent =>
        item.targets.every((target) => target.kind === 'session'),
      )
    ) {
      throw new Error('internal work cannot target a connection');
    }
    return this.events;
  }

  private overflow(dimension: keyof WorkLimits): never {
    const limit = this.work?.limits[dimension];
    this.work?.logger.warn(
      { code: 'WORK_EVENT_LIMIT', dimension, limit },
      'work event refused',
    );
    throw new Error(`work event exceeds ${dimension}: ${limit}`);
  }
}

export function recordEvent(
  buffer: EventBuffer,
  scope: StorageScope,
  target: ServerEventTarget,
  event: string,
  payload: unknown,
): void {
  // Neither requests nor work may emit after their execution scope expires.
  assertActive(scope);
  if (typeof event !== 'string' || event.length === 0) {
    throw new Error('emit requires a non-empty event name');
  }
  if (
    target.kind === 'session' &&
    (typeof target.sessionId !== 'string' || target.sessionId.length === 0)
  ) {
    throw new Error('emitToSession requires a non-empty session id');
  }
  buffer.append(scope, { targets: [target], event, payload });
}

/**
 * Records one broadcast addressed to every named Session. The
 * whole list is one entry in a result or notice — one Portal-side encode,
 * one shared `eventId`. Work also counts targets against a separate cap. An
 * empty list records nothing: there is no address to buffer, and the caller
 * said so deliberately. Duplicate ids are kept as given and deliver twice,
 * matching repeated `emitToSession` calls with the same id.
 */
export function recordMultiEvent(
  buffer: EventBuffer,
  scope: StorageScope,
  sessionIds: readonly string[],
  event: string,
  payload: unknown,
): void {
  assertActive(scope);
  if (typeof event !== 'string' || event.length === 0) {
    throw new Error('emitToSessions requires a non-empty event name');
  }
  // A JavaScript caller can pass anything the type says it cannot; a string
  // would pass the emptiness check below and poison the target list.
  if (!Array.isArray(sessionIds)) {
    throw new Error('emitToSessions requires an array of session ids');
  }
  const ids: readonly string[] = sessionIds;
  const count = ids.length;
  // Array proxies can otherwise skip the loop but still buffer empty targets.
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('emitToSessions requires a valid session id array length');
  }
  if (count === 0) {
    return;
  }
  buffer.checkTargets(count);
  const targets: ServerEventTarget[] = [];
  for (let index = 0; index < count; index += 1) {
    const sessionId: unknown = Object.hasOwn(ids, index)
      ? ids[index]
      : undefined;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('emitToSessions requires non-empty session ids');
    }
    targets.push({ kind: 'session', sessionId });
  }
  assertActive(scope);
  buffer.append(scope, { targets, event, payload });
}

export const EXPIRED_MESSAGE =
  'storage transaction expired: the handler or execution has ended';

export const WRITE_ABORTED_MESSAGE =
  'write rejected: an earlier write in this transaction failed and the backend declares transactions "none" (no rollback), so later writes in this transaction are aborted';

/**
 * Records a transaction that committed even though its request or work item
 * timed out or was cancelled. COMMIT may precede detection of the interruption.
 */
export function logLostCommit(
  logger: Logger,
  startedAt: number,
  source: 'request' | 'work',
): void {
  logger.warn(
    {
      code: 'CANCEL_LOST_TO_COMMIT',
      durationMs: elapsedMs(startedAt),
    },
    `transaction committed but the ${source} ended as a timeout or cancel`,
  );
}

export function guard(
  tx: StorageTransaction,
  scope: StorageScope,
  abortOnWriteFailure: boolean,
): StorageTransaction {
  async function guardWrite<T>(run: () => Promise<T>): Promise<T> {
    // Expiry wins over a previous write failure, even on a late handler.
    assertActive(scope);
    if (!abortOnWriteFailure) {
      return run();
    }
    if (scope.writeFailed) {
      throw new Error(WRITE_ABORTED_MESSAGE);
    }
    try {
      return await run();
    } catch (error) {
      scope.writeFailed = true;
      throw error;
    }
  }

  return {
    async read<T>(
      sql: ReadStatement,
      params?: readonly unknown[],
    ): Promise<T[]> {
      assertActive(scope);
      return tx.read<T>(sql, params);
    },
    async query<T>(
      sql: ReadStatement,
      params?: readonly unknown[],
    ): Promise<T[]> {
      assertActive(scope);
      return tx.query<T>(sql, params);
    },
    write: <T>(sql: string, params?: readonly unknown[]) =>
      guardWrite(() => tx.write<T>(sql, params)),
    execute: (sql, params) => guardWrite(() => tx.execute(sql, params)),
  };
}

export function assertActive(scope: StorageScope): void {
  // Earlier promise reactions run before our await continuation. They must not
  // retain authority over a handler that has already resolved or rejected.
  if (
    !scope.active ||
    (scope.handler && Bun.peek.status(scope.handler) !== 'pending') ||
    scope.expired()
  ) {
    throw new Error(EXPIRED_MESSAGE);
  }
}

export function assertSessionChangeAllowed(mayChangeSession: boolean): void {
  if (!mayChangeSession) {
    throw new Error(
      'handler must be registered with mayChangeSession: true to change the session',
    );
  }
}

/**
 * At most one change per request. Two changes have no defined meaning, and
 * letting the last call win would make the outcome depend on call order while
 * looking successful. A rejected request commits neither change.
 */
export function recordSessionChange(
  holder: SessionChangeHolder,
  next: SessionChange,
): void {
  if (holder.value !== undefined) {
    throw new Error(
      `a request may change its session at most once: ${describeSessionChange(holder.value)} then ${describeSessionChange(next)}`,
    );
  }
  holder.value = next;
}

function describeSessionChange(change: SessionChange): string {
  return change.type === 'bind'
    ? `bindSession("${change.sessionId}")`
    : 'unbindSession()';
}
