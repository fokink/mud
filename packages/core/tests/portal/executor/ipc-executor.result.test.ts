import { describe, expect, test } from 'bun:test';

import { IpcExecutor } from '../../../src/portal/executor/ipc-executor.ts';
import type { ExecutorOutcome } from '../../../src/shared/executor.ts';
import { CLIENT_REQUEST_ID_EMPTY_MESSAGE } from '../../../src/shared/validation.ts';
import {
  FakeServerProcess,
  failureOf,
  flushMicrotasks,
  harness,
  readyMessage,
  request,
  requestMessages,
  started,
  successMessage,
} from '../../support/ipc-executor.ts';

// The connection layer owns the outcome, not the IPC envelope.
function expectNoWireFields(outcome: ExecutorOutcome): void {
  expect(outcome).not.toHaveProperty('type');
  expect(outcome).not.toHaveProperty('requestId');
  expect(outcome).not.toHaveProperty('attemptId');
  expect(outcome).not.toHaveProperty('requestSessionId');
}

describe('IpcExecutor result', () => {
  test('rejects an explicitly empty clientRequestId without delivering it', async () => {
    const h = harness();
    const server = await started(h);

    const outcome = await h.executor.execute(request({ clientRequestId: '' }));

    expect(failureOf(outcome)).toEqual({
      code: 'INTERNAL_ERROR',
      message: CLIENT_REQUEST_ID_EMPTY_MESSAGE,
    });
    expect(requestMessages(server)).toHaveLength(0);
    const rejected = h.logs().find((line) => line.msg === 'request rejected');
    expect(rejected).toMatchObject({ code: 'INTERNAL_ERROR' });
    // The invalid value never becomes a correlation key in the log.
    expect(rejected).not.toHaveProperty('clientRequestId');
    await h.executor.close();
  });

  test('returns the server result as a success outcome', async () => {
    const h = harness();
    const server = await started(h);

    const outcomePromise = h.executor.execute(
      request({
        requestId: 'req-1',
        connectionId: 'c9',
        clientRequestId: 'client-9',
        sessionId: 's1',
        method: 'look',
        payload: { at: 'rock' },
      }),
    );

    const [message] = requestMessages(server);
    expect(message).toMatchObject({
      type: 'request',
      requestId: 'req-1',
      attemptId: 1,
      connectionId: 'c9',
      clientRequestId: 'client-9',
      sessionId: 's1',
      method: 'look',
      payload: { at: 'rock' },
      replayCount: 0,
    });
    // The Portal sends the remaining budget, which may already be a millisecond
    // below the ceiling by the time the message is built.
    expect(message?.timeoutMs).toBeGreaterThan(0);
    expect(message?.timeoutMs).toBeLessThanOrEqual(1000);
    server.send(successMessage('req-1', 1, { hp: 3 }));
    expect(await outcomePromise).toEqual({ ok: true, result: { hp: 3 } });
    await h.executor.close();
  });

  test('a completed requestId can be reused without accepting stale or untagged failures', async () => {
    const h = harness();
    const server = await started(h);
    const first = h.executor.execute(request());
    server.send(successMessage('req-1', 1, 'done'));
    expect(await first).toEqual({ ok: true, result: 'done' });

    const second = h.executor.execute(request());
    const [old, fresh] = requestMessages(server);
    const failure = {
      type: 'result',
      requestId: 'req-1',
      ok: false,
      error: { code: 'DENIED', message: 'not allowed' },
    } as const;
    expect([old.attemptId, fresh.attemptId]).toEqual([1, 2]);
    server.sendRaw(failure);
    const rejected = h
      .logs()
      .filter((line) => line.msg === 'ipc message rejected');
    expect(rejected).toMatchObject([
      {
        level: 'warn',
        pid: 4242,
        reason:
          'ipc "result" field "attemptId" must be a positive safe integer, received undefined',
      },
    ]);
    expect(rejected[0]).not.toHaveProperty('code');
    server.send({ ...failure, attemptId: old.attemptId });
    server.send({
      ...failure,
      attemptId: fresh.attemptId,
      error: { code: 'MISSING', message: 'not found' },
    });
    expect(await second).toEqual({
      ok: false,
      error: { code: 'MISSING', message: 'not found' },
    });
    expect(
      h.logs().filter((line) => line.msg === 'late result discarded'),
    ).toMatchObject([
      { level: 'debug', requestId: 'req-1', reason: 'request-not-buffered' },
    ]);
    expect(
      h.logs().filter((line) => line.msg === 'result received'),
    ).toHaveLength(2);
    await h.executor.close();
  });

  test('passes a business failure through unchanged', async () => {
    const h = harness();
    const server = await started(h);

    const outcomePromise = h.executor.execute(request({ requestId: 'req-1' }));
    server.send({
      type: 'result',
      requestId: 'req-1',
      attemptId: 1,
      ok: false,
      error: { code: 'NOT_ENOUGH_GOLD', message: 'you cannot afford that' },
    });

    const outcome = await outcomePromise;
    expect(outcome.ok).toBe(false);
    expect(failureOf(outcome)).toEqual({
      code: 'NOT_ENOUGH_GOLD',
      message: 'you cannot afford that',
    });
    expectNoWireFields(outcome);
    await h.executor.close();
  });

  test('carries the session change a result reports into the outcome', async () => {
    const h = harness();
    const server = await started(h);

    const outcomePromise = h.executor.execute(request({ requestId: 'req-1' }));
    server.send(
      successMessage('req-1', 1, 'welcome', {
        type: 'bind',
        sessionId: 'session-1',
      }),
    );

    const outcome = await outcomePromise;
    expect(outcome).toEqual({
      ok: true,
      result: 'welcome',
      sessionChange: { type: 'bind', sessionId: 'session-1' },
    });
    expectNoWireFields(outcome);
    const received = h.logs().find((line) => line.msg === 'result received');
    // No entry Session: the log names no `sessionId`, and the binding is
    // carried by `sessionChange`.
    expect(received).not.toHaveProperty('sessionId');
    expect(received).toMatchObject({
      sessionChange: { type: 'bind', sessionId: 'session-1' },
    });
    await h.executor.close();
  });

  test('carries an unbind change a result reports into the outcome', async () => {
    const h = harness();
    const server = await started(h);

    const outcomePromise = h.executor.execute(
      request({ requestId: 'req-1', sessionId: 'entry-1' }),
    );
    server.send(successMessage('req-1', 1, 'bye', { type: 'unbind' }));

    const outcome = await outcomePromise;
    expect(outcome).toEqual({
      ok: true,
      result: 'bye',
      sessionChange: { type: 'unbind' },
    });
    expectNoWireFields(outcome);
    const received = h.logs().find((line) => line.msg === 'result received');
    expect(received).toMatchObject({
      sessionId: 'entry-1',
      sessionChange: { type: 'unbind' },
    });
    await h.executor.close();
  });

  test('logs the session a request already holds when the result reports none', async () => {
    const h = harness();
    const server = await started(h);

    const outcomePromise = h.executor.execute(
      request({ requestId: 'req-1', sessionId: 's-existing' }),
    );
    server.send({
      type: 'result',
      requestId: 'req-1',
      attemptId: 1,
      ok: false,
      error: { code: 'NOT_ENOUGH_GOLD', message: 'you cannot afford that' },
    });

    await outcomePromise;
    const received = h.logs().find((line) => line.msg === 'result received');
    expect(received).toMatchObject({ sessionId: 's-existing' });
    expect(received).not.toHaveProperty('sessionChange');
    await h.executor.close();
  });

  test('omits the session id when the result reports none', async () => {
    const h = harness();
    const server = await started(h);

    const outcomePromise = h.executor.execute(request({ requestId: 'req-1' }));
    server.send(successMessage('req-1', 1, 'ok'));

    expect(await outcomePromise).toEqual({ ok: true, result: 'ok' });
    const received = h.logs().find((line) => line.msg === 'result received');
    expect(received).not.toHaveProperty('sessionId');
    expect(received).not.toHaveProperty('sessionChange');
    await h.executor.close();
  });

  test.each([
    [
      'logs the request session of a late failure result',
      {},
      {
        requestSessionId: 'entry-1',
        ok: false,
        error: { code: 'FRAMEWORK_TIMEOUT', message: 'too late' },
      },
      'entry-1',
    ],
    [
      'prefers the request echo over the binding of a late success',
      {},
      {
        requestSessionId: 'entry-1',
        ok: true,
        result: 'late',
        sessionChange: { type: 'bind', sessionId: 'bound-1' },
      },
      'entry-1',
    ],
    [
      'logs the echoed entry session of a late success that bound nothing',
      { sessionId: 'entry-1' },
      { requestSessionId: 'entry-1', ok: true, result: 'late' },
      'entry-1',
    ],
    [
      'leaves a late result without a session when the result carries no echo',
      { sessionId: 'entry-1' },
      { ok: true, result: 'late' },
      undefined,
    ],
  ] as const)('%s', async (_name, entry, result, expectedSessionId) => {
    const h = harness({ timeoutMs: 5000 });
    const server = await started(h);
    const pending = h.executor.execute(
      request({ requestId: 'req-1', ...entry }),
    );
    await h.executor.cancel('req-1', 'TRANSPORT_CLOSED');
    const outcome = await pending;

    server.send({
      type: 'result',
      requestId: 'req-1',
      attemptId: 1,
      ...result,
    });
    await flushMicrotasks();

    // Cancellation removed the pending entry. Only an echo can name its
    // session, never a new binding carried by the discarded result.
    const late = h.logs().find((line) => line.msg === 'late result discarded');
    expect(late).toMatchObject({ requestId: 'req-1' });
    if (expectedSessionId === undefined) {
      expect(late).not.toHaveProperty('sessionId');
    } else {
      expect(late).toHaveProperty('sessionId', expectedSessionId);
    }
    expect(outcome).toEqual({
      ok: false,
      error: {
        code: 'TRANSPORT_CLOSED',
        message: 'request req-1 was cancelled',
      },
    });
    expectNoWireFields(outcome);
    await h.executor.close();
  });

  test('keeps the entry session and reports the binding as a session change on result received', async () => {
    const h = harness();
    const server = await started(h);

    const outcomePromise = h.executor.execute(
      request({ requestId: 'req-1', sessionId: 'entry-1' }),
    );
    server.send({
      type: 'result',
      requestId: 'req-1',
      attemptId: 1,
      requestSessionId: 'entry-1',
      ok: true,
      result: 'welcome',
      sessionChange: { type: 'bind', sessionId: 'bound-1' },
    });

    await outcomePromise;
    const received = h.logs().find((line) => line.msg === 'result received');
    // The entry Session stays the request's identity; the new binding is the
    // change, not a replacement for `sessionId`.
    expect(received).toMatchObject({
      sessionId: 'entry-1',
      sessionChange: { type: 'bind', sessionId: 'bound-1' },
    });
    await h.executor.close();
  });

  test('keeps the request session echo out of the settled outcome', async () => {
    const h = harness();
    const server = await started(h);

    const first = h.executor.execute(request({ requestId: 'req-1' }));
    server.send({
      type: 'result',
      requestId: 'req-1',
      attemptId: 1,
      requestSessionId: 'entry-1',
      ok: true,
      result: 'welcome',
      sessionChange: { type: 'bind', sessionId: 'bound-1' },
    });
    const firstOutcome = await first;
    expect(firstOutcome).toEqual({
      ok: true,
      result: 'welcome',
      sessionChange: { type: 'bind', sessionId: 'bound-1' },
    });
    expectNoWireFields(firstOutcome);

    const second = h.executor.execute(request({ requestId: 'req-2' }));
    server.send({
      type: 'result',
      requestId: 'req-2',
      attemptId: 2,
      requestSessionId: 'entry-2',
      ok: false,
      error: { code: 'NOT_ENOUGH_GOLD', message: 'you cannot afford that' },
    });
    const secondOutcome = await second;
    expect(secondOutcome).toEqual({
      ok: false,
      error: { code: 'NOT_ENOUGH_GOLD', message: 'you cannot afford that' },
    });
    expectNoWireFields(secondOutcome);
    await h.executor.close();
  });

  test('starts and completes a request without an explicit logger', async () => {
    const server = new FakeServerProcess({ autoCloseOnShutdown: true });
    const executor = new IpcExecutor({
      spawn: () => server.handle,
      timeoutMs: 1000,
    });

    const startPromise = executor.start(() => undefined);
    server.send(readyMessage());
    await startPromise;

    const outcomePromise = executor.execute(request({ requestId: 'req-1' }));
    server.send(successMessage('req-1', 1, 'ok'));

    expect(await outcomePromise).toEqual({ ok: true, result: 'ok' });
    await executor.close();
  });
});
