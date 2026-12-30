import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';

import { advanceTimersByTime } from 'mud-framework-test-support';

import type { ResultMessage } from '../../../src/ipc/protocol.ts';
import { SHUTDOWN_ACK_SLACK_MS } from '../../../src/shared/budget.ts';
import {
  expectHandshake,
  failureOf,
  flushMicrotasks,
  harness,
  messagesOf,
  readyMessage,
  request,
  requestIds,
  requestMessages,
  serverAt,
  started,
  successMessage,
} from '../../support/ipc-executor.ts';

describe('IpcExecutor cancel', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('cancel sends a cancel message to the server', async () => {
    const h = harness({ timeoutMs: 5000 });
    const server = await started(h);

    void h.executor.execute(request({ requestId: 'req-1', sessionId: 's1' }));
    expect(requestIds(server)).toEqual(['req-1']);

    await h.executor.cancel('req-1', 'TRANSPORT_CLOSED');

    expect(messagesOf(server)).toContainEqual({
      type: 'cancel',
      requestId: 'req-1',
      attemptId: 1,
      code: 'TRANSPORT_CLOSED',
    });
    const cancelled = h.logs().find((line) => line.msg === 'request cancelled');
    expect(cancelled).toMatchObject({
      level: 'warn',
      requestId: 'req-1',
      connectionId: 'c1',
      clientRequestId: 'client-1',
      sessionId: 's1',
      code: 'TRANSPORT_CLOSED',
    });
    expect(cancelled?.durationMs).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(cancelled?.durationMs)).toBe(true);
    await h.executor.close();
  });

  test('cancel settles locally and stops replaying the request', async () => {
    const h = harness({ timeoutMs: 5000 });
    const first = await started(h);

    const outcomePromise = h.executor.execute(request({ requestId: 'req-1' }));
    expect(requestIds(first)).toEqual(['req-1']);

    await h.executor.cancel('req-1', 'TRANSPORT_CLOSED');
    const outcome = await outcomePromise;

    expect(outcome.ok).toBe(false);
    expect(failureOf(outcome)).toEqual({
      code: 'TRANSPORT_CLOSED',
      message: 'request req-1 was cancelled',
    });

    // The buffer no longer holds the id, so a crash cannot replay it: its
    // answer was already discarded, and a replay would be work nobody reads.
    first.crash();
    await advanceTimersByTime(1);
    const second = serverAt(h, 1);
    second.send(readyMessage());
    await flushMicrotasks();
    expect(requestIds(second)).toEqual([]);

    // A result for the cancelled id is a late result, not a second settlement.
    const [cancelled] = requestMessages(first);
    second.send(
      successMessage(cancelled.requestId, cancelled.attemptId, 'too late'),
    );
    await flushMicrotasks();
    expect(h.logs().some((line) => line.msg === 'late result discarded')).toBe(
      true,
    );
    await h.executor.close();
  });

  test.each(['old first', 'fresh first'])(
    'an old success cannot bind a session or emit events for a reused requestId (%s)',
    async (order) => {
      const h = harness({ maxPending: 1 });
      const server = await started(h);
      const input = request({ requestId: 'x' });
      const first = h.executor.execute(input);
      await h.executor.cancel('x', 'TRANSPORT_CLOSED');
      expect(failureOf(await first).code).toBe('TRANSPORT_CLOSED');

      const second = h.executor.execute(input);
      const [old, fresh] = requestMessages(server);
      const oldResult: ResultMessage = {
        type: 'result',
        requestId: 'x',
        attemptId: old.attemptId,
        ok: true,
        result: 'old',
        sessionChange: { type: 'bind', sessionId: 'stale' },
        events: [
          {
            targets: [{ kind: 'session', sessionId: 'stale' }],
            event: 'stale-event',
            payload: null,
          },
        ],
      };
      const freshResult: ResultMessage = {
        type: 'result',
        requestId: 'x',
        attemptId: fresh.attemptId,
        ok: true,
        result: 'fresh',
      };
      server.send(order === 'old first' ? oldResult : freshResult);
      server.send(order === 'old first' ? freshResult : oldResult);

      expect(await second).toEqual({ ok: true, result: 'fresh' });
      expect(requestIds(server)).toEqual(['x', 'x']);
      expect(old?.attemptId).toBeDefined();
      expect(fresh?.attemptId).toBeDefined();
      expect(fresh?.attemptId).not.toBe(old?.attemptId);
      expect(fresh).toMatchObject({
        clientRequestId: 'client-1',
        replayCount: 0,
      });
      expect(
        h.logs().filter((line) => line.msg === 'request cancelled'),
      ).toHaveLength(1);
      expect(
        h.logs().filter((line) => line.msg === 'result received'),
      ).toHaveLength(1);
      expect(
        h.logs().filter((line) => line.code === 'EVENTS_DROPPED'),
      ).toMatchObject([
        { requestId: 'x', reason: 'request-not-buffered', count: 1 },
      ]);
      await h.executor.close();
    },
  );

  test('a synchronous result during the cancel send cannot undo local cancellation', async () => {
    const h = harness();
    const server = await started(h);
    const channel = server.handle.channel;
    const send = channel.send.bind(channel);
    channel.send = (message) => {
      send(message);
      if (message.type === 'cancel') {
        server.send(
          successMessage(message.requestId, message.attemptId, 'too late'),
        );
      }
    };

    const first = h.executor.execute(request());
    await h.executor.cancel('req-1', 'TRANSPORT_CLOSED');
    expect(failureOf(await first).code).toBe('TRANSPORT_CLOSED');
    expect(
      h.logs().filter((line) => line.msg === 'result received'),
    ).toHaveLength(0);
    expect(
      h.logs().filter((line) => line.msg === 'late result discarded'),
    ).toHaveLength(1);
    await h.executor.close();
  });

  test('a cancel cannot target a synchronously reentered attempt with the same requestId', async () => {
    const h = harness({ maxPending: 1 });
    const server = await started(h);
    const input = request({ requestId: 'x' });
    const first = h.executor.execute(input);
    const channel = server.handle.channel;
    const send = channel.send.bind(channel);
    let second: ReturnType<typeof h.executor.execute> | undefined;
    channel.send = (message) => {
      if (message.type === 'cancel') {
        // Re-enter before the old cancel reaches the Server. This is the P1
        // ordering: the new attempt is already delivered when the old cancel
        // is finally sent.
        second = h.executor.execute(input);
      }
      send(message);
    };

    await h.executor.cancel('x', 'TRANSPORT_CLOSED');
    expect(failureOf(await first).code).toBe('TRANSPORT_CLOSED');
    if (second === undefined) {
      throw new Error('expected the reused requestId to be accepted');
    }
    const attempts = requestMessages(server);
    expect(attempts).toMatchObject([
      { requestId: 'x', attemptId: 1 },
      { requestId: 'x', attemptId: 2 },
    ]);
    const [, fresh] = attempts;
    server.send({
      type: 'result',
      requestId: 'x',
      attemptId: fresh.attemptId,
      ok: true,
      result: 'fresh',
    });
    expect(await second).toEqual({ ok: true, result: 'fresh' });
    expect(messagesOf(server)).toContainEqual({
      type: 'cancel',
      requestId: 'x',
      attemptId: 1,
      code: 'TRANSPORT_CLOSED',
    });
    await h.executor.close();
  });

  test('cancel for an unknown requestId is a no-op', async () => {
    const h = harness({ timeoutMs: 5000 });
    const server = await started(h);

    await h.executor.cancel('never-seen', 'TRANSPORT_CLOSED');

    // Nothing was accepted under that id, so there is nothing to tell the
    // Server: only the handshake ever went out.
    expectHandshake(server, true);
    expect(h.logs().some((line) => line.msg === 'request cancelled')).toBe(
      false,
    );
    await h.executor.close();
  });

  test('logs a cancel the channel refuses with the request session', async () => {
    const h = harness({ timeoutMs: 5000, shutdownTimeoutMs: 20 });
    const server = await started(h);

    const outcomePromise = h.executor.execute(
      request({ requestId: 'req-1', sessionId: 's1' }),
    );
    expect(requestIds(server)).toEqual(['req-1']);

    // Closing the executor-side endpoint directly makes `channel.send` throw.
    // The side that closes locally is not notified, so on the in-memory
    // channel this is a synthetic way into that catch; it does not cover the
    // peer-died path.
    server.handle.channel.close('test channel closed');
    await h.executor.cancel('req-1', 'TRANSPORT_CLOSED');

    const failedCancel = h
      .logs()
      .find((line) => line.msg === 'cancel could not be sent');
    expect(failedCancel).toMatchObject({
      level: 'warn',
      requestId: 'req-1',
      connectionId: 'c1',
      clientRequestId: 'client-1',
      sessionId: 's1',
      code: 'TRANSPORT_CLOSED',
    });
    expect(failureOf(await outcomePromise).code).toBe('TRANSPORT_CLOSED');
    const closing = h.executor.close();
    await advanceTimersByTime(20 + SHUTDOWN_ACK_SLACK_MS);
    await closing;
  });
});
