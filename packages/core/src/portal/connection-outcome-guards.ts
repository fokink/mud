import { checkEventList } from '../shared/event-list.ts';
import type { ExecutorOutcome, SessionChange } from '../shared/executor.ts';
import { isRecord, messageOf } from '../shared/validation.ts';
import { INTERNAL_ERROR } from '../shared/wire-codes.ts';

/**
 * Snapshot the selected branch inside the caller's execute try/catch. A getter
 * can change or throw on a second read, after binding has already taken effect.
 * The result and event payloads themselves remain opaque to the framework.
 */
export function readExecutorOutcome(
  value: unknown,
): ExecutorOutcome | undefined {
  if (!isRecord(value)) return undefined;
  const ok = value.ok;
  if (ok === false) {
    const error = value.error;
    if (!isRecord(error)) return undefined;
    const { code, message } = error;
    if (
      typeof code !== 'string' ||
      code.length === 0 ||
      typeof message !== 'string'
    ) {
      return undefined;
    }
    return { ok, error: { code, message } };
  }
  if (ok !== true) return undefined;
  const outcome: ExecutorOutcome = { ok, result: value.result };
  const change = value.sessionChange;
  if (change !== undefined) {
    const checked = readSessionChange(change);
    if (checked === undefined) return undefined;
    outcome.sessionChange = checked;
  }
  const events = value.events;
  if (events !== undefined) {
    const checked = checkEventList(events, 'outcome', 'events');
    if (!checked.ok) return undefined;
    outcome.events = checked.events;
  }
  return outcome;
}

function readSessionChange(value: unknown): SessionChange | undefined {
  if (!isRecord(value)) return undefined;
  const { type, sessionId } = value;
  if (
    type === 'bind' &&
    typeof sessionId === 'string' &&
    sessionId.length > 0
  ) {
    return { type, sessionId };
  }
  if (type === 'unbind' && sessionId === undefined) return { type };
  return undefined;
}

/** Maps anything the executor threw, or a malformed result, to the failure path. */
export function toFailure(error: unknown): ExecutorOutcome {
  return {
    ok: false,
    error: { code: INTERNAL_ERROR, message: messageOf(error) },
  };
}
