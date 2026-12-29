import type { IpcMessage, RequestMessage } from '../ipc/protocol.ts';
import type { LogFields, Logger } from '../logging/types.ts';
import type { ExecutorOutcome } from '../shared/executor.ts';
import { failureLogLevel } from '../shared/wire-codes.ts';

/**
 * The write half of the runner's dependencies. Result writing needs only the
 * logger and the send function: the in-flight bookkeeping stays in the runner.
 */
export interface ResultWriterDeps {
  readonly logger: Logger;
  /**
   * Sends one message to Portal; `what` names it in the failure line. Log
   * `IPC_SEND_FAILED` rather than throw: Portal still holds any unacknowledged
   * input. The return value decides whether to retry without events.
   */
  readonly send: (message: IpcMessage, what: string) => boolean;
}

/**
 * A success carries its events inside the result, so a Portal that discards
 * the result discards them with it. One send covers the result and every
 * event; if it fails, the bare result is sent once more: an event payload that
 * cannot be serialized must cost the events, not the answer to a request that
 * already committed.
 */
export function report(
  deps: ResultWriterDeps,
  message: RequestMessage,
  baseFields: LogFields,
  outcome: ExecutorOutcome,
  durationMs: number,
): void {
  if (outcome.ok) {
    const fields: LogFields = { ...baseFields, durationMs };
    const change = outcome.sessionChange;
    if (change !== undefined) {
      // `sessionId` already names the entry Session; the routing change is a
      // separate field so the two cannot be confused.
      fields.sessionChange = change;
    }
    deps.logger.debug(fields, 'request completed');
    // The outcome already has the shape of the message's payload half, so it
    // is spread rather than copied field by field. An unchanged success
    // carries `sessionChange: undefined` as an own property, which every
    // channel either drops (JSON) or keeps with the same meaning as absence.
    const { events, ...bare } = outcome;
    const envelope = resultEnvelope(message);
    if (events === undefined || events.length === 0) {
      deps.send({ ...envelope, ...bare }, 'result');
      return;
    }
    if (deps.send({ ...envelope, ...bare, events }, 'result with events')) {
      return;
    }
    deps.logger.warn(
      {
        ...baseFields,
        code: 'EVENTS_DROPPED',
        count: events.length,
        reason: 'result-send-failed',
      },
      'the result with its events could not be sent; sending the result without them',
    );
    deps.send({ ...envelope, ...bare }, 'result');
    return;
  }
  deps.logger[failureLogLevel(outcome.error)](
    {
      ...baseFields,
      code: outcome.error.code,
      reason: outcome.error.message,
      durationMs,
    },
    'request failed',
  );
  deps.send({ ...resultEnvelope(message), ...outcome }, 'result');
}

/**
 * Echo the admission on every result, including refusals and event fallback.
 * The entry Session is for late-result logs, not the handler's Session change.
 */
export function resultEnvelope(message: RequestMessage): {
  type: 'result';
  requestId: string;
  attemptId: number;
  requestSessionId?: string;
} {
  const { requestId, attemptId, sessionId } = message;
  return {
    type: 'result',
    requestId,
    attemptId,
    ...(sessionId === undefined ? {} : { requestSessionId: sessionId }),
  };
}
