import type { Logger } from '../logging/types.ts';
import type { WorkEvent } from '../shared/events.ts';
import { assertPositiveSafeInteger } from '../shared/validation.ts';
import type { StorageTransaction } from '../storage/types.ts';

/** No connection, current Session, client result, attempt or replay identity. */
export interface WorkContext {
  readonly workId: string;
  readonly extension?: string;
  readonly signal: AbortSignal;
  readonly logger: Logger;
  readonly storage: StorageTransaction;
  emitToSession(sessionId: string, event: string, payload: unknown): void;
  emitToSessions(
    sessionIds: readonly string[],
    event: string,
    payload: unknown,
  ): void;
}

export type WorkHandler = (context: WorkContext) => void | Promise<void>;

export interface WorkOptions {
  /** Can only shorten the Server and backend deadline. */
  readonly timeoutMs?: number;
  /** Cancels just this admission, not other work by this extension. */
  readonly signal?: AbortSignal;
}

/** Issued only to the owning extension on the selected Server. */
export interface WorkSource {
  readonly stopping: AbortSignal;
  readonly run: (
    handler: WorkHandler,
    options?: WorkOptions,
  ) => Promise<WorkOutcome>;
}

/** A local outcome, never a client response. A batch is not a delivery receipt. */
export type WorkOutcome =
  | {
      readonly workId: string;
      readonly ok: true;
      readonly events?: readonly WorkEvent[];
    }
  | {
      readonly workId: string;
      readonly ok: false;
      readonly code:
        | 'WORK_CAPACITY'
        | 'WORK_STOPPED'
        | 'WORK_TIMEOUT'
        | 'WORK_CANCELLED'
        | 'WORK_FAILED';
      readonly reason: string;
    };

export interface WorkLimits {
  /** Unsettled admissions, including queued transactions and late callbacks. */
  maxPendingWork?: number;
  maxEventsPerWork?: number;
  maxEventTargetsPerWork?: number;
  /** UTF-8 bytes of the JSON event array, including all targets. */
  maxEventBytesPerWork?: number;
}

export function resolveWorkLimits(options: WorkLimits): Required<WorkLimits> {
  const {
    maxPendingWork = 64,
    maxEventsPerWork = 1024,
    maxEventTargetsPerWork = 4096,
    maxEventBytesPerWork = 1_048_576,
  } = options;
  const limits = {
    maxPendingWork,
    maxEventsPerWork,
    maxEventTargetsPerWork,
    maxEventBytesPerWork,
  };
  for (const [key, value] of Object.entries(limits)) {
    assertPositiveSafeInteger(value, key);
  }
  return limits;
}
