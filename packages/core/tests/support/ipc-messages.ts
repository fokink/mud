import type { IpcMessage } from '../../src/ipc/protocol.ts';
import type {
  ExecutorOutcome,
  ExecutorRequest,
  SessionChange,
} from '../../src/shared/executor.ts';

/** Enough microtask hops for a timer callback's continuation to finish. */
export async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/**
 * Flushes microtasks until `condition` holds; throws after `maxRounds` to fail
 * loudly instead of hanging. A fixed flush count breaks whenever a wrapper adds
 * one async hop, so wait on the effect the test needs instead.
 */
export async function flushUntil(
  condition: () => boolean,
  maxRounds = 50,
): Promise<void> {
  const poll = async (round: number): Promise<void> => {
    if (condition()) {
      return;
    }
    if (round >= maxRounds) {
      throw new Error(
        `condition was not met after ${String(maxRounds)} microtask flushes: ${String(condition)}`,
      );
    }
    await flushMicrotasks();
    return poll(round + 1);
  };
  return poll(0);
}

export function preparedMessage(pid = 4242): IpcMessage {
  return { type: 'prepared', pid };
}

export function readyMessage(
  maxTransactionDurationMs = 5000,
  pid = 4242,
): IpcMessage {
  return {
    type: 'ready',
    pid,
    capabilities: {
      transactions: 'full',
      concurrency: 'pooled',
      snapshotRead: true,
      uniqueConstraint: true,
      maxTransactionDurationMs,
    },
  };
}

export function successMessage(
  requestId: string,
  attemptId: number,
  result: unknown,
  sessionChange?: SessionChange,
): IpcMessage {
  return sessionChange === undefined
    ? { type: 'result', requestId, attemptId, ok: true, result }
    : { type: 'result', requestId, attemptId, ok: true, result, sessionChange };
}

export function request(
  overrides: Partial<ExecutorRequest> = {},
): ExecutorRequest {
  return {
    requestId: 'req-1',
    connectionId: 'c1',
    clientRequestId: 'client-1',
    method: 'echo',
    payload: null,
    ...overrides,
  };
}

export function failureOf(outcome: ExecutorOutcome): {
  code: string;
  message: string;
} {
  if (outcome.ok) {
    throw new Error('expected a failure outcome');
  }
  return outcome.error;
}
