/**
 * Absence already means none, so a present list must be non-empty. One bad
 * event refuses them all: partial delivery would publish a set no request
 * produced. Getters and Proxy traps must refuse, never escape as exceptions.
 */
import type {
  BufferedServerEvent,
  NoticeBatch,
  ServerEventTarget,
  WorkEvent,
} from './events.ts';
import { describeValue, isRecord, messageOf } from './validation.ts';

export type EventListCheck =
  | { readonly ok: true; readonly events: BufferedServerEvent[] }
  | { readonly ok: false; readonly reason: string };

/** `scope` and `field` name the list in a reason, e.g. `result` and `events`. */
export function checkEventList(
  value: unknown,
  scope: string,
  field: string,
): EventListCheck {
  try {
    const events = readEvents(value, scope, field);
    return typeof events === 'string'
      ? { ok: false, reason: events }
      : { ok: true, events };
  } catch (error) {
    return {
      ok: false,
      reason: `"${scope}" field "${field}" could not be read: ${messageOf(error)}`,
    };
  }
}

/** Preserve a readable identity for credit return even when the list getter throws. */
export function checkNoticeBatch(
  raw: unknown,
):
  | { ok: true; batch: NoticeBatch }
  | { ok: false; reason: string; workId?: string } {
  let workId: string | undefined;
  try {
    if (!isRecord(raw))
      return { ok: false, reason: 'expected a notice object' };
    const id = raw.workId;
    if (!isNonEmptyString(id)) {
      return { ok: false, reason: stringRefusal('notice', 'workId', id) };
    }
    workId = id;
    const events = readEvents(raw.events, 'notice', 'events');
    if (typeof events === 'string')
      return { ok: false, reason: events, workId };
    // Check copied targets, never re-read a potentially mutable raw list.
    if (
      !events.every((event): event is WorkEvent =>
        event.targets.every((target) => target.kind === 'session'),
      )
    ) {
      return { ok: false, reason: 'notice targets must be Sessions', workId };
    }
    return { ok: true, batch: { workId, events } };
  } catch (error) {
    return {
      ok: false,
      reason: `notice could not be read: ${messageOf(error)}`,
      workId,
    };
  }
}

export function isEventList(
  value: unknown,
): value is readonly BufferedServerEvent[] {
  return checkEventList(value, 'outcome', 'events').ok;
}

// Returning refusals keeps the catch for input-thrown values, which may resist
// even `instanceof` inspection.

// An Array proxy can change length between the non-empty check and iteration.
function readList(
  value: unknown,
): { items: readonly unknown[]; count: number } | undefined {
  if (!Array.isArray(value)) return undefined;
  const count = value.length;
  return Number.isSafeInteger(count) && count > 0
    ? { items: value, count }
    : undefined;
}

function readEvents(
  value: unknown,
  scope: string,
  field: string,
): BufferedServerEvent[] | string {
  const list = readList(value);
  if (!list) {
    return refusal(scope, field, 'a non-empty array of events', value);
  }
  const listPath = `${scope}.${field}`;
  const events: BufferedServerEvent[] = [];
  for (let index = 0; index < list.count; index += 1) {
    const eventPath = `${listPath}[${index}]`;
    const element = ownElement(list.items, index);
    if (!isRecord(element)) {
      return refusal(listPath, eventPath, 'an object', element);
    }
    const targets = readTargets(element.targets, eventPath);
    if (typeof targets === 'string') {
      return targets;
    }
    const event = element.event;
    if (!isNonEmptyString(event)) {
      return stringRefusal(eventPath, 'event', event);
    }
    events.push({ targets, event, payload: element.payload });
  }
  return events;
}

function readTargets(
  value: unknown,
  eventPath: string,
): ServerEventTarget[] | string {
  const list = readList(value);
  if (!list) {
    return refusal(eventPath, 'targets', 'a non-empty array of targets', value);
  }
  const listPath = `${eventPath}.targets`;
  const targets: ServerEventTarget[] = [];
  for (let index = 0; index < list.count; index += 1) {
    const targetPath = `${listPath}[${index}]`;
    const element = ownElement(list.items, index);
    if (!isRecord(element)) {
      return refusal(listPath, targetPath, 'an object', element);
    }
    const kind = element.kind;
    if (kind === 'connection') {
      const connectionId = element.connectionId;
      if (!isNonEmptyString(connectionId)) {
        return stringRefusal(targetPath, 'connectionId', connectionId);
      }
      targets.push({ kind, connectionId });
    } else if (kind === 'session') {
      const sessionId = element.sessionId;
      if (!isNonEmptyString(sessionId)) {
        return stringRefusal(targetPath, 'sessionId', sessionId);
      }
      targets.push({ kind, sessionId });
    } else {
      return refusal(targetPath, 'kind', '"connection" or "session"', kind);
    }
  }
  return targets;
}

/** A hole reads as `undefined` instead of whatever the prototype holds. */
function ownElement(list: readonly unknown[], index: number): unknown {
  return Object.hasOwn(list, index) ? list[index] : undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function stringRefusal(scope: string, field: string, value: unknown): string {
  return refusal(
    scope,
    field,
    typeof value === 'string' ? 'a non-empty string' : 'a string',
    value,
  );
}

function refusal(
  scope: string,
  field: string,
  expected: string,
  value: unknown,
): string {
  return `"${scope}" field "${field}" must be ${expected}, received ${describeValue(value)}`;
}
