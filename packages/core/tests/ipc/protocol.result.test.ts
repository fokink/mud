import { describe, expect, test } from 'bun:test';

import { FRAMEWORK_SERVER_BUSY } from '../../src/index.ts';
import { parseIpcMessage } from '../../src/ipc/protocol.ts';
import { capabilities, expectRejected } from '../support/protocol.ts';

const resultIds = { type: 'result', requestId: 'req-1', attemptId: 1 } as const;
const successResult = { ...resultIds, ok: true, result: null } as const;

describe('parseIpcMessage', () => {
  test('accepts a prepared message', () => {
    const parsed = parseIpcMessage({ type: 'prepared', pid: 4242 });

    expect(parsed).toEqual({
      ok: true,
      message: { type: 'prepared', pid: 4242 },
    });
  });

  test('rejects a prepared without a usable pid', () => {
    for (const pid of [undefined, 0, -1, 1.5, '4242']) {
      expectRejected({ type: 'prepared', pid }, 'pid');
    }
  });

  test('keeps a success result that carries no value', () => {
    const parsed = parseIpcMessage({ ...resultIds, ok: true });

    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.message).toEqual({
        type: 'result',
        requestId: 'req-1',
        attemptId: 1,
        ok: true,
        result: undefined,
        sessionChange: undefined,
      });
    }
  });

  test.each([
    {
      name: 'accepts a success result carrying a bind change',
      input: { type: 'bind', sessionId: 'session-1' },
      expected: { type: 'bind', sessionId: 'session-1' },
    },
    {
      name: 'accepts a success result carrying an unbind change',
      input: { type: 'unbind' },
      expected: { type: 'unbind' },
    },
  ] as const)('$name', ({ input, expected }) => {
    const parsed = parseIpcMessage({ ...successResult, sessionChange: input });

    expect(parsed).toEqual({
      ok: true,
      message: {
        type: 'result',
        requestId: 'req-1',
        attemptId: 1,
        ok: true,
        result: null,
        sessionChange: expected,
      },
    });
  });

  test.each([
    ['an unknown session change type', { type: 'rebind' }, 'bind'],
    ['a session change that is not an object', 'bind', 'sessionChange'],
  ] as const)('rejects %s', (_case, sessionChange, reason) => {
    expectRejected({ ...successResult, sessionChange }, reason);
  });

  test('rejects a bind change without a usable session id', () => {
    expectRejected(
      {
        ...successResult,
        sessionChange: { type: 'bind' },
      },
      'sessionId',
    );
    expectRejected(
      {
        ...successResult,
        sessionChange: { type: 'bind', sessionId: '' },
      },
      'non-empty string',
    );
  });

  test('rejects an unbind change that carries a session id', () => {
    expectRejected(
      {
        ...successResult,
        sessionChange: { type: 'unbind', sessionId: 'session-1' },
      },
      'absent for an unbind',
    );
  });

  test('accepts a success result carrying the request session id', () => {
    const parsed = parseIpcMessage({
      ...successResult,
      requestSessionId: 'entry-1',
      sessionChange: { type: 'bind', sessionId: 'bound-1' },
    });

    expect(parsed).toEqual({
      ok: true,
      message: {
        type: 'result',
        requestId: 'req-1',
        attemptId: 1,
        requestSessionId: 'entry-1',
        ok: true,
        result: null,
        sessionChange: { type: 'bind', sessionId: 'bound-1' },
      },
    });
  });

  test('accepts a failed result carrying the request session id', () => {
    const parsed = parseIpcMessage({
      ...resultIds,
      requestSessionId: 'entry-1',
      ok: false,
      error: { code: 'FRAMEWORK_TIMEOUT', message: 'timed out' },
    });

    expect(parsed).toEqual({
      ok: true,
      message: {
        type: 'result',
        requestId: 'req-1',
        attemptId: 1,
        requestSessionId: 'entry-1',
        ok: false,
        error: { code: 'FRAMEWORK_TIMEOUT', message: 'timed out' },
      },
    });
  });

  test('accepts a server capacity refusal without a change or events', () => {
    const failure = {
      ...resultIds,
      requestSessionId: 'entry-1',
      ok: false,
      error: { code: FRAMEWORK_SERVER_BUSY, message: 'server busy' },
    } as const;
    expect(parseIpcMessage(failure)).toEqual({
      ok: true,
      message: {
        ...resultIds,
        requestSessionId: 'entry-1',
        ok: false,
        error: { code: 'FRAMEWORK_SERVER_BUSY', message: 'server busy' },
      },
    });
  });

  test('rejects an empty request session id', () => {
    expectRejected(
      { ...successResult, requestSessionId: '' },
      'non-empty string',
    );
    expectRejected(
      {
        ...resultIds,
        requestSessionId: '',
        ok: false,
        error: { code: 'FRAMEWORK_TIMEOUT', message: 'timed out' },
      },
      'non-empty string',
    );
  });

  test('rejects a non-string request session id', () => {
    expectRejected(
      { ...successResult, requestSessionId: 7 },
      'requestSessionId',
    );
  });

  test('reports no request session id when the peer sent none', () => {
    const success = parseIpcMessage({ ...resultIds, ok: true });
    // Value only: `toEqual` ignores undefined own keys, so the presence of the
    // key itself is not part of the contract.
    expect(success).toEqual({
      ok: true,
      message: {
        type: 'result',
        requestId: 'req-1',
        attemptId: 1,
        requestSessionId: undefined,
        ok: true,
        result: undefined,
        sessionChange: undefined,
      },
    });
    expect(success.ok).toBe(true);
    if (success.ok && success.message.type === 'result') {
      expect(success.message.requestSessionId).toBeUndefined();
    }

    const failed = parseIpcMessage({
      ...resultIds,
      ok: false,
      error: { code: 'FRAMEWORK_TIMEOUT', message: 'timed out' },
    });
    expect(failed).toEqual({
      ok: true,
      message: {
        type: 'result',
        requestId: 'req-1',
        attemptId: 1,
        requestSessionId: undefined,
        ok: false,
        error: { code: 'FRAMEWORK_TIMEOUT', message: 'timed out' },
      },
    });
    expect(failed.ok).toBe(true);
    if (failed.ok && failed.message.type === 'result') {
      expect(failed.message.requestSessionId).toBeUndefined();
    }
  });

  test.each([
    ['an empty', '', 'non-empty string'],
    ['a non-string', 7, 'sessionId'],
  ] as const)(
    'rejects %s session id on a success bind change',
    (_case, sessionId, reason) => {
      expectRejected(
        { ...successResult, sessionChange: { type: 'bind', sessionId } },
        reason,
      );
    },
  );

  test.each([
    ['a result without ok', {}, 'ok'],
    ['a result whose ok is not a boolean', { ok: 'yes' }, 'must be a boolean'],
    ['a failed result without an error object', { ok: false }, 'error'],
    [
      'a failed result whose error lacks a code',
      { ok: false, error: { message: 'boom' } },
      'code',
    ],
  ] as const)('rejects %s', (_case, fields, reason) => {
    expectRejected({ ...resultIds, ...fields }, reason);
  });

  test('rejects a ready message without capabilities', () => {
    expectRejected({ type: 'ready', pid: 1 }, 'capabilities');
  });

  test.each([
    [
      'a capability value outside its enum',
      { transactions: 'partial' },
      'transactions',
    ],
    [
      'a capability that is not a boolean',
      { snapshotRead: 'yes' },
      'snapshotRead',
    ],
    [
      'a null transaction ceiling',
      { maxTransactionDurationMs: null },
      'maxTransactionDurationMs',
    ],
  ] as const)('rejects %s', (_case, invalid, reason) => {
    expectRejected(
      { type: 'ready', pid: 1, capabilities: { ...capabilities, ...invalid } },
      reason,
    );
  });

  test('keeps a positive finite transaction ceiling as is', () => {
    const parsed = parseIpcMessage({
      type: 'ready',
      pid: 1,
      capabilities: { ...capabilities, maxTransactionDurationMs: 250 },
    });

    expect(parsed).toEqual({
      ok: true,
      message: {
        type: 'ready',
        pid: 1,
        capabilities: { ...capabilities, maxTransactionDurationMs: 250 },
      },
    });
  });

  test('rejects a transaction ceiling that would clamp the timeout', () => {
    for (const value of [0, -1, Number.NaN, Number.NEGATIVE_INFINITY]) {
      expectRejected(
        {
          type: 'ready',
          pid: 1,
          capabilities: { ...capabilities, maxTransactionDurationMs: value },
        },
        'a positive finite number or Infinity',
      );
    }
  });
});
