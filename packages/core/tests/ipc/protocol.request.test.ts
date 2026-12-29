import { describe, expect, test } from 'bun:test';

import { parseIpcMessage } from '../../src/ipc/protocol.ts';
import { MAX_TIMER_DELAY_MS } from '../../src/shared/validation.ts';
import { expectRejected } from '../support/protocol.ts';

const requestIds = {
  type: 'request',
  requestId: 'req-1',
  attemptId: 1,
  connectionId: 'conn-1',
} as const;

const lookRequest = {
  ...requestIds,
  clientRequestId: 'client-1',
  method: 'look',
} as const;

describe('parseIpcMessage', () => {
  test.each([
    {
      name: 'accepts a request without sessionId or payload',
      input: {
        clientRequestId: 'client-1',
        method: 'ping',
        timeoutMs: 250,
        replayCount: 2,
      },
      expected: { clientRequestId: 'client-1', replayCount: 2 },
    },
    {
      name: 'accepts a request without a clientRequestId',
      input: { method: 'ping', timeoutMs: 250, replayCount: 0 },
      expected: { clientRequestId: undefined, replayCount: 0 },
    },
  ] as const)('$name', ({ input, expected }) => {
    const parsed = parseIpcMessage({ ...requestIds, ...input });

    expect(parsed).toEqual({
      ok: true,
      message: {
        type: 'request',
        requestId: 'req-1',
        attemptId: 1,
        connectionId: 'conn-1',
        clientRequestId: expected.clientRequestId,
        sessionId: undefined,
        method: 'ping',
        payload: undefined,
        timeoutMs: 250,
        replayCount: expected.replayCount,
      },
    });
  });

  test('rejects an empty clientRequestId', () => {
    const request = {
      ...requestIds,
      clientRequestId: '',
      method: 'ping',
      timeoutMs: 250,
      replayCount: 0,
    };
    expectRejected(request, '"clientRequestId" must be a non-empty string');
    expectRejected(
      { ...request, clientRequestId: 42 },
      '"clientRequestId" must be a string',
    );
  });

  test('accepts activate and drops extra fields', () => {
    const parsed = parseIpcMessage({ type: 'activate', futureField: true });

    expect(parsed).toStrictEqual({
      ok: true,
      message: { type: 'activate' },
    });
  });

  test.each([
    ['a field of the wrong type', 42, 'requestId'],
    ['an empty string identifier', '', 'non-empty string'],
  ] as const)('rejects %s', (_case, requestId, reason) => {
    expectRejected(
      { type: 'cancel', requestId, attemptId: 1, code: 'FRAMEWORK_TIMEOUT' },
      reason,
    );
  });

  test('rejects a non-finite timeoutMs', () => {
    expectRejected(
      { ...lookRequest, timeoutMs: Number.POSITIVE_INFINITY, replayCount: 0 },
      'timeoutMs',
    );
  });

  test('rejects a shutdown without a budget', () => {
    // A Server must know how long the Portal will wait; without the field it
    // would fall back to a budget derived from its own request ceiling, which is
    // exactly the mismatch that let a correctly closing Server be killed.
    expectRejected({ type: 'shutdown' }, 'timeoutMs');
  });

  test('rejects a shutdown budget that is not a positive number', () => {
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectRejected({ type: 'shutdown', timeoutMs }, 'timeoutMs');
    }
  });

  test('rejects a shutdown budget that is not a number', () => {
    expectRejected({ type: 'shutdown', timeoutMs: '5000' }, 'timeoutMs');
  });

  test('bounds a shutdown budget by the largest timer delay', () => {
    expect(
      parseIpcMessage({ type: 'shutdown', timeoutMs: MAX_TIMER_DELAY_MS }),
    ).toEqual({
      ok: true,
      message: { type: 'shutdown', timeoutMs: MAX_TIMER_DELAY_MS },
    });
    expectRejected(
      { type: 'shutdown', timeoutMs: MAX_TIMER_DELAY_MS + 1 },
      'timeoutMs',
    );
  });

  test('rejects a negative replayCount', () => {
    expectRejected(
      { ...lookRequest, timeoutMs: 100, replayCount: -1 },
      'replayCount',
    );
  });
});
