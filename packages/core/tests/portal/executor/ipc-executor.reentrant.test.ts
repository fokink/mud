import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';
import { advanceTimersByTime, silentLogger } from '@fokink/mud-test-support';
import type { ExecutorOutcome } from '../../../src/shared/executor.ts';
import {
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

describe('IpcExecutor synchronous channel and logger callbacks', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('a send throwing after delivery consumes the replay budget', async () => {
    const h = harness({ maxReplays: 0 });
    const first = await started(h);
    const send = first.handle.channel.send.bind(first.handle.channel);
    first.handle.channel.send = (message) => {
      send(message);
      if (message.type === 'request') throw new Error('possibly delivered');
    };
    const result = h.executor.execute(request());
    expect(requestIds(first)).toEqual(['req-1']);
    await advanceTimersByTime(1);
    const second = serverAt(h, 1);
    second.send(readyMessage());
    expect(requestIds(second)).toEqual([]);
    expect(failureOf(await result).code).toBe('FRAMEWORK_REPLAY_EXHAUSTED');
    await h.executor.close();
  });

  test('a replay that throws after delivery cannot spend the same replay twice', async () => {
    const h = harness({ maxReplays: 1, restartBackoffMs: 10 });
    const first = await started(h);
    const result = h.executor.execute(request());
    first.crash();
    await advanceTimersByTime(1);
    const second = serverAt(h, 1);
    const send = second.handle.channel.send.bind(second.handle.channel);
    second.handle.channel.send = (message) => {
      send(message);
      if (message.type === 'request') throw new Error('possibly replayed');
    };
    second.send(readyMessage());
    expect(requestMessages(second)[0]).toMatchObject({
      attemptId: 1,
      replayCount: 1,
    });
    await advanceTimersByTime(10);
    const third = serverAt(h, 2);
    third.send(readyMessage());
    expect(requestIds(third)).toEqual([]);
    expect(failureOf(await result).code).toBe('FRAMEWORK_REPLAY_EXHAUSTED');
    await h.executor.close();
  });

  test('cancel from inside send targets the in-flight attempt on that channel', async () => {
    const h = harness();
    const server = await started(h);
    const send = server.handle.channel.send.bind(server.handle.channel);
    server.handle.channel.send = (message) => {
      send(message);
      if (message.type === 'request')
        void h.executor.cancel(message.requestId, 'TRANSPORT_CLOSED');
    };
    expect(failureOf(await h.executor.execute(request())).code).toBe(
      'TRANSPORT_CLOSED',
    );
    expect(messagesOf(server).at(-1)).toMatchObject({
      type: 'cancel',
      requestId: 'req-1',
      attemptId: 1,
      code: 'TRANSPORT_CLOSED',
    });
    await h.executor.close();
  });

  test('execute re-entering the recovery ready log stays behind buffered requests', async () => {
    const outcomes: Promise<ExecutorOutcome>[] = [];
    const h = harness({
      logger: {
        ...silentLogger(),
        info(_, message) {
          if (message === 'server ready' && h.servers.length === 2) {
            outcomes.push(h.executor.execute(request({ requestId: 'C' })));
          }
        },
      },
    });
    const first = await started(h);
    for (const requestId of ['A', 'B'])
      outcomes.push(h.executor.execute(request({ requestId })));
    first.crash();
    await advanceTimersByTime(1);
    const next = serverAt(h, 1);
    next.send(readyMessage());
    expect(requestIds(next)).toEqual(['A', 'B', 'C']);
    for (const { requestId, attemptId } of requestMessages(next))
      next.send(successMessage(requestId, attemptId, null));
    expect(await Promise.all(outcomes)).toHaveLength(3);
    await h.executor.close();
  });

  test('close re-entering the replay log prevents further sends in the flush', async () => {
    let closing: Promise<void> | undefined;
    const h = harness({
      shutdownTimeoutMs: 20,
      logger: {
        ...silentLogger(),
        warn(_, message) {
          if (message === 'request replayed') closing ??= h.executor.close();
        },
      },
    });
    const first = await started(h);
    const results = ['A', 'B', 'C'].map((requestId) =>
      h.executor.execute(request({ requestId })),
    );
    first.crash();
    await advanceTimersByTime(1);
    const next = serverAt(h, 1);
    next.send(readyMessage());
    expect(closing).toBeDefined();
    expect(requestIds(next)).toEqual(['A']);
    await advanceTimersByTime(25);
    await closing;
    expect(
      (await Promise.all(results))
        .map(failureOf)
        .every((error) => error.code === 'FRAMEWORK_SHUTDOWN'),
    ).toBe(true);
  });

  test('a reused request object cannot rename a pending attempt or strand its slot', async () => {
    const h = harness({ timeoutMs: 100, maxPending: 1 });
    const server = await started(h);
    const input = request();
    const outcome = h.executor.execute(input);
    Object.assign(input, { requestId: 'other', method: 'later' });
    server.send(successMessage('req-1', 1, 'original'));
    await advanceTimersByTime(101);
    expect(Bun.peek.status(outcome)).toBe('fulfilled');
    expect(await outcome).toEqual({ ok: true, result: 'original' });
    const again = h.executor.execute(input);
    expect(requestIds(server)).toEqual(['req-1', 'other']);
    server.send(successMessage('other', 2, 'next'));
    expect(await again).toEqual({ ok: true, result: 'next' });
    await h.executor.close();
  });

  test('duplicate detection and delivery use the same admission key', async () => {
    const h = harness();
    const server = await started(h);
    const first = h.executor.execute(request());
    let key = 'req-2';
    const second = h.executor.execute({
      ...request(),
      get requestId() {
        const id = key;
        key = 'req-1';
        return id;
      },
    });
    expect(requestIds(server)).toEqual(['req-1', 'req-2']);
    server.send(successMessage('req-1', 1, 'first'));
    server.send(successMessage('req-2', 2, 'second'));
    expect(await Promise.all([first, second])).toEqual([
      { ok: true, result: 'first' },
      { ok: true, result: 'second' },
    ]);
    await h.executor.close();
  });

  test('full, closing and closed refuse without reading an unavailable payload', async () => {
    const h = harness({ maxPending: 1 });
    const server = await started(h);
    const first = h.executor.execute(request({ requestId: 'A' }));
    let reads = 0;
    const input = {
      ...request({ requestId: 'B', sessionId: 's2' }),
      get payload(): unknown {
        reads++;
        throw new Error('unavailable');
      },
    };
    const full = await h.executor.execute(input);
    const closing = h.executor.close();
    const during = await h.executor.execute(input);
    server.send(successMessage('A', 1, 'done'));
    await closing;
    const closed = await h.executor.execute(input);

    expect(
      [full, during, closed].map((outcome) => failureOf(outcome).code),
    ).toEqual([
      'FRAMEWORK_QUEUE_FULL',
      'FRAMEWORK_SHUTDOWN',
      'FRAMEWORK_SHUTDOWN',
    ]);
    expect(reads).toBe(0);
    const identity = {
      level: 'warn',
      requestId: 'B',
      connectionId: 'c1',
      clientRequestId: 'client-1',
      sessionId: 's2',
    };
    expect(h.logs().filter((line) => line.requestId === 'B')).toMatchObject([
      { ...identity, code: 'FRAMEWORK_QUEUE_FULL', pending: 1, limit: 1 },
      { ...identity, code: 'FRAMEWORK_SHUTDOWN', reason: 'executor closing' },
      { ...identity, code: 'FRAMEWORK_SHUTDOWN', reason: 'executor closed' },
    ]);
    expect(requestIds(server)).toEqual(['A']);
    expect(await first).toEqual({ ok: true, result: 'done' });
  });

  test('a duplicate is rejected before a method getter can run', async () => {
    const h = harness();
    const server = await started(h);
    const first = h.executor.execute(request());
    let reads = 0;
    const duplicate = await h.executor.execute({
      ...request(),
      get method(): string {
        reads++;
        throw new Error('unavailable');
      },
    });
    expect(reads).toBe(0);
    expect(failureOf(duplicate).code).toBe('INTERNAL_ERROR');
    expect(
      h.logs().find((line) => line.msg === 'request rejected'),
    ).toMatchObject({
      level: 'warn',
      reason: 'duplicate requestId',
      requestId: 'req-1',
    });
    server.send(successMessage('req-1', 1, 'first'));
    expect(await first).toEqual({ ok: true, result: 'first' });
    await h.executor.close();
  });

  test.each([1, 2])(
    'a payload getter can take the same key before admission (maxPending=%i)',
    async (maxPending) => {
      const h = harness({ maxPending });
      const server = await started(h);
      let inner: Promise<ExecutorOutcome> | undefined;
      const outer = h.executor.execute({
        ...request(),
        get payload() {
          inner = h.executor.execute(request());
          return null;
        },
      });
      expect(requestIds(server)).toEqual(['req-1']);
      expect(failureOf(await outer).code).toBe(
        maxPending === 1 ? 'FRAMEWORK_QUEUE_FULL' : 'INTERNAL_ERROR',
      );
      server.send(successMessage('req-1', 1, 'inner'));
      expect(await inner).toEqual({ ok: true, result: 'inner' });
      await h.executor.close();
    },
  );

  test.each(['returns', 'throws'])(
    'shutdown wins when a timeout getter closes the executor and then %s',
    async (action) => {
      const h = harness();
      const server = await started(h);
      let closing: Promise<void> | undefined;
      const outcome = await h.executor.execute({
        ...request(),
        get timeoutMs() {
          closing = h.executor.close();
          if (action === 'throws') throw new Error('unavailable');
          return 100;
        },
      });
      await closing;
      expect(failureOf(outcome).code).toBe('FRAMEWORK_SHUTDOWN');
      expect(requestIds(server)).toEqual([]);
      expect(
        h.logs().find((line) => line.msg === 'request rejected'),
      ).toMatchObject({
        level: 'warn',
        reason: 'executor closing',
        requestId: 'req-1',
      });
    },
  );

  test('an unreadable envelope fails without reserving the id or a buffer slot', async () => {
    const h = harness({ maxPending: 1 });
    const server = await started(h);
    const invalid = h.executor.execute({
      ...request(),
      get payload(): unknown {
        throw new Error('unavailable');
      },
    });
    expect(failureOf(await invalid).code).toBe('INTERNAL_ERROR');
    const valid = h.executor.execute(request());
    expect(requestIds(server)).toEqual(['req-1']);
    server.send(successMessage('req-1', 1, 'valid'));
    expect(await valid).toEqual({ ok: true, result: 'valid' });
    await h.executor.close();
  });

  test('a buffered request snapshots its envelope but retains its opaque payload', async () => {
    const h = harness();
    const start = h.executor.start(h.receive);
    const server = serverAt(h, 0);
    const payload = { value: 1 };
    const input = request({ payload });
    const result = h.executor.execute(input);
    Object.assign(input, {
      requestId: 'other',
      connectionId: 'c2',
      method: 'later',
      payload: null,
    });
    server.send(readyMessage());
    await start;
    const [sent] = requestMessages(server);
    expect(sent).toMatchObject({
      requestId: 'req-1',
      connectionId: 'c1',
      method: 'echo',
    });
    expect(sent?.payload).toBe(payload);
    server.send(successMessage('req-1', 1, 'original'));
    expect(await result).toEqual({ ok: true, result: 'original' });
    await h.executor.close();
  });

  test('debug logging cannot mutate the resolved session change', async () => {
    let edited = false;
    const h = harness({
      logger: {
        ...silentLogger(),
        debug(fields, message) {
          if (
            message === 'result received' &&
            typeof fields.sessionChange === 'object' &&
            fields.sessionChange !== null
          ) {
            Object.assign(fields.sessionChange, { sessionId: 'edited' });
            edited = true;
          }
        },
      },
    });
    const server = await started(h);
    const result = h.executor.execute(request());
    server.send(
      successMessage('req-1', 1, 'ok', { type: 'bind', sessionId: 'original' }),
    );
    await flushMicrotasks();
    expect(edited).toBe(true);
    expect(await result).toMatchObject({
      sessionChange: { type: 'bind', sessionId: 'original' },
    });
    await h.executor.close();
  });
});
