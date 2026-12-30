import { checkEventList, checkNoticeBatch } from '../shared/event-list.ts';
import type { BufferedServerEvent } from '../shared/events.ts';
import type { SessionChange } from '../shared/executor.ts';
import {
  describeValue,
  isRecord,
  isValidClientRequestId,
  MAX_TIMER_DELAY_MS,
  messageOf,
} from '../shared/validation.ts';
import { checkWireCapabilities } from '../storage/capabilities.ts';
import type { StorageCapabilities } from '../storage/types.ts';
import type {
  IpcMessage,
  IpcParseResult,
  RequestMessage,
  ResultMessage,
} from './protocol-messages.ts';
import { KNOWN_TYPES } from './protocol-messages.ts';

/**
 * Narrows `unknown` (whatever the peer put on the channel) to a known message.
 *
 * Never throws: the IPC callback's only error channel is its return value, and
 * an exception there is logged and dropped by the runtime. Dropping it would
 * turn a malformed message into "the request never gets a result", which is
 * indistinguishable from a hung Server. A `reason` string is always produced so
 * the caller can log a diagnosable field.
 *
 * Extra fields are not part of the parsed result: the parser reads the known
 * fields and checks them strictly, so anything else stays out of the message
 * the caller receives.
 */
export function parseIpcMessage(raw: unknown): IpcParseResult {
  try {
    return { ok: true, message: buildMessage(raw) };
  } catch (error) {
    try {
      if (error instanceof ShapeError) {
        return {
          ok: false,
          reason: error.message,
          ...(error.rejectedNoticeId === undefined
            ? {}
            : { rejectedNoticeId: error.rejectedNoticeId }),
        };
      }
    } catch {
      // A thrown Proxy can refuse prototype inspection; it is not a ShapeError.
    }
    // Anything else was thrown by the input itself (a getter or Proxy trap) or
    // by a bug in this file, still reported as a rejection so the caller has
    // one failure path.
    return {
      ok: false,
      reason: `ipc message validation failed unexpectedly: ${messageOf(error)}`,
    };
  }
}

function buildMessage(raw: unknown): IpcMessage {
  if (!isRecord(raw)) {
    throw new ShapeError(
      `ipc message must be an object, received ${describeValue(raw)}`,
    );
  }
  const type = raw.type;
  if (typeof type !== 'string') {
    throw new ShapeError(
      `ipc message "type" must be a string, received ${describeValue(type)}`,
    );
  }
  switch (type) {
    case 'hello':
      return { type: 'hello' };
    case 'prepared':
      return {
        type: 'prepared',
        pid: readInteger(raw, 'prepared', 'pid', 1),
      };
    case 'activate':
      return { type: 'activate' };
    case 'grant':
      return {
        type,
        generation: readPositiveId(raw, type, 'generation'),
        credits: readPositiveId(raw, type, 'credits'),
      };
    case 'revoke':
    case 'granted':
      return { type, generation: readPositiveId(raw, type, 'generation') };
    case 'credit':
      return {
        type,
        generation: readPositiveId(raw, type, 'generation'),
        workId: readString(raw, type, 'workId', nonEmpty),
      };
    case 'notice': {
      const checked = checkNoticeBatch(raw);
      if (!checked.ok)
        throw new ShapeError(`ipc ${checked.reason}`, checked.workId);
      return { type, ...checked.batch };
    }
    case 'request':
      return buildRequest(raw);
    case 'cancel':
      return {
        type: 'cancel',
        requestId: readString(raw, 'cancel', 'requestId', nonEmpty),
        attemptId: readPositiveId(raw, 'cancel', 'attemptId'),
        code: readString(raw, 'cancel', 'code', nonEmpty),
      };
    case 'shutdown':
      return {
        type: 'shutdown',
        timeoutMs: readTimerDelay(raw, 'shutdown', 'timeoutMs'),
      };
    case 'ready':
      return {
        type: 'ready',
        pid: readInteger(raw, 'ready', 'pid', 1),
        capabilities: readCapabilities(raw, 'ready', 'capabilities'),
      };
    case 'result':
      return buildResult(raw);
    case 'closed':
      return {
        type: 'closed',
        reason: readString(raw, 'closed', 'reason'),
      };
    default:
      throw new ShapeError(
        `unknown ipc message type ${JSON.stringify(type)}; expected one of ${KNOWN_TYPES.join(', ')}`,
      );
  }
}

function buildRequest(raw: Record<string, unknown>): RequestMessage {
  return {
    type: 'request',
    requestId: readString(raw, 'request', 'requestId', nonEmpty),
    attemptId: readPositiveId(raw, 'request', 'attemptId'),
    connectionId: readString(raw, 'request', 'connectionId', nonEmpty),
    clientRequestId: readOptionalId(
      raw,
      'request',
      'clientRequestId',
      isValidClientRequestId,
    ),
    sessionId: readOptionalId(raw, 'request', 'sessionId'),
    method: readString(raw, 'request', 'method', nonEmpty),
    payload: raw.payload,
    timeoutMs: readPositiveNumber(raw, 'request', 'timeoutMs'),
    replayCount: readInteger(raw, 'request', 'replayCount', 0),
  };
}

function readPositiveId(
  raw: Record<string, unknown>,
  type: string,
  field: string,
): number {
  const value = raw[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new ShapeError(
      fieldReason(type, field, 'a positive safe integer', value),
    );
  }
  return value;
}

function buildResult(raw: Record<string, unknown>): ResultMessage {
  const requestId = readString(raw, 'result', 'requestId', nonEmpty);
  const attemptId = readPositiveId(raw, 'result', 'attemptId');
  // Read for both outcomes: a failed result has no `sessionChange` of its own,
  // so the echo is the only Session it can name.
  const requestSessionId = readOptionalId(raw, 'result', 'requestSessionId');
  if (!readBoolean(raw, 'result', 'ok')) {
    return {
      type: 'result',
      requestId,
      attemptId,
      requestSessionId,
      ok: false,
      error: readResultError(raw, 'result', 'error'),
    };
  }
  return {
    type: 'result',
    requestId,
    attemptId,
    requestSessionId,
    ok: true,
    result: raw.result,
    // Absent means "no Session change", so it is passed through as
    // `undefined` rather than defaulted to an empty object.
    sessionChange: readSessionChange(raw, 'result', 'sessionChange'),
    events: readResultEvents(raw, 'result', 'events'),
  };
}

function readResultEvents(
  raw: Record<string, unknown>,
  messageType: string,
  field: string,
): BufferedServerEvent[] | undefined {
  const value = raw[field];
  if (value === undefined) {
    return undefined;
  }
  const checked = checkEventList(value, messageType, field);
  if (!checked.ok) {
    throw new ShapeError(`ipc ${checked.reason}`);
  }
  return checked.events;
}

/**
 * Strict by construction: a malformed change must be refused here, because a
 * permissive parse would let a bad `sessionId` or an unknown change type reach
 * the Portal's routing table.
 */
function readSessionChange(
  raw: Record<string, unknown>,
  messageType: string,
  field: string,
): SessionChange | undefined {
  if (raw[field] === undefined) {
    return undefined;
  }
  const record = readRecord(raw, messageType, field);
  const prefix = `${messageType}.${field}`;
  const type = record.type;
  if (type === 'bind') {
    return {
      type: 'bind',
      sessionId: readString(record, prefix, 'sessionId', nonEmpty),
    };
  }
  if (type === 'unbind') {
    if (record.sessionId !== undefined) {
      throw new ShapeError(
        fieldReason(
          prefix,
          'sessionId',
          'absent for an unbind',
          record.sessionId,
        ),
      );
    }
    return { type: 'unbind' };
  }
  throw new ShapeError(fieldReason(prefix, 'type', '"bind" or "unbind"', type));
}

function readResultError(
  raw: Record<string, unknown>,
  messageType: string,
  field: string,
): { code: string; message: string } {
  const record = readRecord(raw, messageType, field);
  const prefix = `${messageType}.${field}`;
  return {
    code: readString(record, prefix, 'code', nonEmpty),
    message: readString(record, prefix, 'message'),
  };
}

function readCapabilities(
  raw: Record<string, unknown>,
  messageType: string,
  field: string,
): StorageCapabilities {
  const path = `${messageType}.${field}`;
  const checked = checkWireCapabilities(raw[field], path);
  if (!checked.ok) {
    throw new ShapeError(checked.reason);
  }
  return checked.capabilities;
}

/**
 * Internal control flow for the field readers below. Keeping it an Error lets
 * the readers stay flat; `parseIpcMessage` is the only place it is observed.
 */
class ShapeError extends Error {
  constructor(
    message: string,
    readonly rejectedNoticeId?: string,
  ) {
    super(message);
    this.name = 'ShapeError';
  }
}

function readRecord(
  raw: Record<string, unknown>,
  messageType: string,
  field: string,
): Record<string, unknown> {
  const value = raw[field];
  if (!isRecord(value)) {
    throw new ShapeError(fieldReason(messageType, field, 'an object', value));
  }
  return value;
}

function nonEmpty(value: string): boolean {
  return value.length > 0;
}

function readString(
  raw: Record<string, unknown>,
  messageType: string,
  field: string,
  isNonEmpty?: (value: string) => boolean,
): string {
  const value = raw[field];
  if (typeof value !== 'string') {
    throw new ShapeError(fieldReason(messageType, field, 'a string', value));
  }
  if (isNonEmpty !== undefined && !isNonEmpty(value)) {
    throw new ShapeError(
      fieldReason(messageType, field, 'a non-empty string', value),
    );
  }
  return value;
}

function readOptionalId(
  raw: Record<string, unknown>,
  messageType: string,
  field: string,
  isNonEmpty = nonEmpty,
): string | undefined {
  return raw[field] === undefined
    ? undefined
    : readString(raw, messageType, field, isNonEmpty);
}

function readBoolean(
  raw: Record<string, unknown>,
  messageType: string,
  field: string,
): boolean {
  const value = raw[field];
  if (typeof value !== 'boolean') {
    throw new ShapeError(fieldReason(messageType, field, 'a boolean', value));
  }
  return value;
}

function readPositiveNumber(
  raw: Record<string, unknown>,
  messageType: string,
  field: string,
): number {
  const value = raw[field];
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new ShapeError(
      fieldReason(messageType, field, 'a finite number greater than 0', value),
    );
  }
  return value;
}

/**
 * A budget the receiver hands to `setTimeout` unchanged. Bun runs a delay past
 * `MAX_TIMER_DELAY_MS` after 1ms, so a longer budget is refused rather than
 * turned into the shortest wait.
 */
function readTimerDelay(
  raw: Record<string, unknown>,
  messageType: string,
  field: string,
): number {
  const value = readPositiveNumber(raw, messageType, field);
  if (value > MAX_TIMER_DELAY_MS) {
    throw new ShapeError(
      fieldReason(
        messageType,
        field,
        `at most ${MAX_TIMER_DELAY_MS} (the largest setTimeout delay)`,
        value,
      ),
    );
  }
  return value;
}

function readInteger(
  raw: Record<string, unknown>,
  messageType: string,
  field: string,
  minimum: number,
): number {
  const value = raw[field];
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < minimum
  ) {
    throw new ShapeError(
      fieldReason(messageType, field, `an integer >= ${minimum}`, value),
    );
  }
  return value;
}

function fieldReason(
  messageType: string,
  field: string,
  expected: string,
  value: unknown,
): string {
  return `ipc "${messageType}" field "${field}" must be ${expected}, received ${describeValue(value)}`;
}
