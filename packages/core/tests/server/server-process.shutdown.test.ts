import {
  afterEach,
  beforeEach,
  describe,
  expect,
  vi,
  spyOn,
  test,
} from 'bun:test';

import {
  advanceTimersByTime,
  rejectionOf,
  tick,
} from 'mud-framework-test-support';

import { parseIpcMessage } from '../../src/ipc/protocol.ts';
import type { StorageBackend } from '../../src/storage/types.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { flushMicrotasks, flushUntil } from '../support/ipc-messages.ts';
import {
  activate,
  activationHarness,
  grant,
  hello,
  types,
} from '../support/server-process.activation.ts';
import {
  echoRegistration,
  isGranted,
  numberField,
  publicMethod,
  received,
  requestMessage,
  results,
  startServer,
  startStuckServer,
} from '../support/server-process.ts';

describe('runServerProcess shutdown', () => {
  test('stops accepting, closes the backend, then sends closed', async () => {
    const events: string[] = [];
    const inner = new MemoryStorageBackend();
    const backend: StorageBackend = {
      capabilities: () => inner.capabilities(),
      transaction: (fn) => inner.transaction(fn),
      async close(): Promise<void> {
        events.push('backend.close');
        await inner.close();
      },
    };
    const harness = startServer({
      backend,
      extensions: [{ name: 'echo', register: echoRegistration }],
      onPortalMessage: (raw) => {
        const parsed = parseIpcMessage(raw);
        if (parsed.ok) {
          events.push(`message.${parsed.message.type}`);
        }
      },
    });
    await harness.ready;

    harness.portal.send(requestMessage());
    harness.portal.send({ type: 'shutdown', timeoutMs: 2000 });
    harness.portal.send(
      requestMessage({ requestId: 'req-late', attemptId: 2 }),
    );
    await harness.done;

    // The accepted request still reports before `closed`, the late one is
    // refused with a stable code, and the backend is closed before the
    // announcement.
    expect(events).toEqual([
      'message.prepared',
      'message.ready',
      'message.granted',
      'message.result',
      'message.result',
      'backend.close',
      'message.closed',
    ]);
    const outcomes = results(harness.messages);
    expect(outcomes).toHaveLength(2);
    expect(outcomes.find((outcome) => outcome.requestId === 'req-1')).toEqual({
      type: 'result',
      requestId: 'req-1',
      attemptId: 1,
      ok: true,
      result: 'hi',
    });
    expect(
      outcomes.find((outcome) => outcome.requestId === 'req-late'),
    ).toEqual({
      type: 'result',
      requestId: 'req-late',
      attemptId: 2,
      ok: false,
      error: { code: 'FRAMEWORK_SHUTDOWN', message: 'server is shutting down' },
    });
    const refused = harness
      .logs()
      .filter((line) => line.code === 'SERVER_SHUTTING_DOWN');
    expect(refused).toHaveLength(1);
    const closed = received(harness.messages).at(-1);
    expect(closed).toEqual({ type: 'closed', reason: 'shutdown' });
  });

  test('logs failed result and closed sends and warns once for a repeated shutdown', async () => {
    const h = activationHarness({
      extensions: [{ name: 'echo', register: echoRegistration }],
      wrapChannel: (channel) => ({
        ...channel,
        send: (message) => {
          if (message.type === 'result' || message.type === 'closed') {
            throw new Error(`wire refused ${message.type}`);
          }
          channel.send(message);
        },
      }),
    });
    hello(h);
    activate(h);
    await tick();
    grant(h);

    h.portal.send(requestMessage());
    h.portal.send({ type: 'shutdown', timeoutMs: 2000 });
    h.portal.send({ type: 'shutdown', timeoutMs: 2000 });
    await h.done;

    expect(types(h)).toEqual(['prepared', 'ready', 'granted']);
    const logs = h.logs();
    expect(logs.filter((line) => line.code === 'IPC_SEND_FAILED')).toEqual([
      expect.objectContaining({
        level: 'error',
        reason: 'wire refused result',
      }),
      expect.objectContaining({
        level: 'error',
        reason: 'wire refused closed',
      }),
    ]);
    expect(logs.filter((line) => line.code === 'SHUTDOWN_IN_PROGRESS')).toEqual(
      [
        expect.objectContaining({
          level: 'warn',
          reason: 'the server is already stopping',
        }),
      ],
    );
  });

  test('answers every request that arrives during shutdown with FRAMEWORK_SHUTDOWN', async () => {
    const harness = startServer({
      extensions: [{ name: 'echo', register: echoRegistration }],
    });
    await harness.ready;

    harness.portal.send({ type: 'shutdown', timeoutMs: 2000 });
    harness.portal.send(requestMessage({ requestId: 'req-a', attemptId: 41 }));
    harness.portal.send(requestMessage({ requestId: 'req-b', attemptId: 42 }));
    await harness.done;

    const outcomes = results(harness.messages);
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toMatchObject([
      { requestId: 'req-a', attemptId: 41 },
      { requestId: 'req-b', attemptId: 42 },
    ]);
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({
        ok: false,
        error: { code: 'FRAMEWORK_SHUTDOWN' },
      });
    }
  });

  test('lets an in-flight request finish with its real result during shutdown', async () => {
    // A replay of an attempt already running is owed that execution's result:
    // refusing it would report a failure for work that still succeeds, and the
    // real result would then arrive for an id Portal had already settled.
    const gate = Promise.withResolvers<void>();
    const harness = startServer({
      extensions: [
        publicMethod('slow', async () => {
          await gate.promise;
          return 'done';
        }),
      ],
    });
    await harness.ready;

    harness.portal.send(requestMessage({ method: 'slow' }));
    await tick();
    harness.portal.send({ type: 'shutdown', timeoutMs: 2000 });
    harness.portal.send(requestMessage({ method: 'slow', replayCount: 1 }));
    await tick();

    gate.resolve();
    await harness.done;

    expect(results(harness.messages)).toEqual([
      {
        type: 'result',
        requestId: 'req-1',
        attemptId: 1,
        ok: true,
        result: 'done',
      },
    ]);
    const duplicates = harness
      .logs()
      .filter((line) => line.code === 'DUPLICATE_REQUEST');
    expect(duplicates).toHaveLength(1);
    expect(
      harness.logs().filter((line) => line.code === 'SERVER_SHUTTING_DOWN'),
    ).toHaveLength(0);
  });

  test('waits for an in-flight request before closing', async () => {
    const gate = Promise.withResolvers<void>();
    const events: string[] = [];
    const harness = startServer({
      extensions: [
        publicMethod('slow', async () => {
          await gate.promise;
          return 'done';
        }),
      ],
      onPortalMessage: (raw) => {
        const parsed = parseIpcMessage(raw);
        if (parsed.ok) {
          events.push(`message.${parsed.message.type}`);
        }
      },
    });
    await harness.ready;

    harness.portal.send(requestMessage({ method: 'slow' }));
    await tick();
    harness.portal.send({ type: 'shutdown', timeoutMs: 2000 });
    await tick();

    // Still draining: the backend must not close under a running handler.
    expect(events).not.toContain('message.closed');

    gate.resolve();
    await harness.done;

    expect(events).toEqual([
      'message.prepared',
      'message.ready',
      'message.granted',
      'message.result',
      'message.closed',
    ]);
  });
});

describe('runServerProcess shutdown deadlines', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('bounds the shutdown close when the backend waits on a stuck handler', async () => {
    // A backend whose `close` awaits its queue (SQLite does) makes
    // storage shutdown wait for the handler as well, so an unbounded close
    // would keep `closed` from ever being sent when a handler never returns.
    const { harness, release, isStorageClosed } = startStuckServer({
      timeoutMs: 10,
    });
    await flushUntil(() => isGranted(received(harness.messages).at(-1)));

    harness.portal.send(requestMessage({ method: 'stuck' }));
    await flushMicrotasks();
    harness.portal.send({ type: 'shutdown', timeoutMs: 20 });
    await advanceTimersByTime(10);
    await advanceTimersByTime(10);
    // The declared budget bounds the close, so `closed` must arrive while the
    // handler is still holding the backend.
    await harness.done;

    expect(received(harness.messages).at(-1)).toEqual({
      type: 'closed',
      reason: 'shutdown',
    });
    const closeTimeouts = harness
      .logs()
      .filter((line) => line.code === 'STORAGE_CLOSE_TIMEOUT');
    expect(closeTimeouts).toHaveLength(1);
    // A timeout settles the request, not the callback or rollback.
    expect(closeTimeouts[0]).toMatchObject({
      timeoutMs: 0,
      pendingRequests: 1,
      requestIds: ['req-1'],
      pendingWork: 0,
      workIds: [],
    });
    expect(
      harness.logs().filter((line) => line.code === 'SHUTDOWN_DRAIN_TIMEOUT'),
    ).toMatchObject([
      {
        timeoutMs: 20,
        pendingRequests: 1,
        requestIds: ['req-1'],
        pendingWork: 0,
        workIds: [],
      },
    ]);
    // The code alone says the close overran; a pending creation has its own.
    expect(closeTimeouts[0]).not.toHaveProperty('stage');
    expect(isStorageClosed()).toBe(false);
    release.resolve();
    await flushMicrotasks();
    expect(isStorageClosed()).toBe(true);
    expect(
      harness.logs().filter((line) => line.code === 'STORAGE_CLOSE_TIMEOUT'),
    ).toEqual(closeTimeouts);
    expect(
      received(harness.messages).filter((message) => message.type === 'closed'),
    ).toHaveLength(1);
  });

  test('shares one deadline between the drain and the backend close', async () => {
    // The defect this covers: drain and close each got the full budget, so a
    // Server that spent its whole declared budget draining then got a second,
    // fresh budget for the close — exactly the overrun that made the Portal kill
    // a Server closing correctly. Here the drain consumes the whole budget, so
    // the close must see only the remainder.
    const { harness, release } = startStuckServer({
      // The request ceiling is far above the declared budget, so the drain
      // cannot settle by the dispatcher's timeout and runs out the budget.
      timeoutMs: 5000,
    });
    await flushUntil(() => isGranted(received(harness.messages).at(-1)));

    harness.portal.send(requestMessage({ method: 'stuck' }));
    await flushMicrotasks();
    const startedAt = performance.now();
    harness.portal.send({ type: 'shutdown', timeoutMs: 80 });
    await advanceTimersByTime(80);
    await harness.done;
    const elapsedMs = performance.now() - startedAt;

    // A per-step budget would spend 80ms twice (160ms). One shared deadline ends
    // near 80ms, which is what the Portal is actually waiting for.
    expect(elapsedMs).toBe(80);
    const drainTimeouts = harness
      .logs()
      .filter((line) => line.code === 'SHUTDOWN_DRAIN_TIMEOUT');
    expect(drainTimeouts).toHaveLength(1);
    const closeTimeouts = harness
      .logs()
      .filter((line) => line.code === 'STORAGE_CLOSE_TIMEOUT');
    expect(closeTimeouts).toHaveLength(1);
    // The drain consumed the entire budget. Even 1ms would be a new allowance.
    expect(closeTimeouts[0]).toMatchObject({
      timeoutMs: 0,
      pendingRequests: 1,
      requestIds: ['req-1'],
    });
    release.resolve();
    await flushMicrotasks();
  });
});

async function runningServer(onClose?: () => void) {
  const request = Promise.withResolvers<void>();
  const closing = Promise.withResolvers<void>();
  const backend = new MemoryStorageBackend();
  let closes = 0;
  backend.close = () => {
    closes += 1;
    onClose?.();
    return closing.promise;
  };
  const h = startServer({
    backend,
    abortTimeoutMs: 20,
    extensions: [publicMethod('echo', () => request.promise)],
  });
  await flushUntil(() => isGranted(received(h.messages).at(-1)));
  h.portal.send(requestMessage());
  await flushMicrotasks();
  return { ...h, request, closing, closes: () => closes };
}

describe('runServerProcess storage close deadline', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test.each([
    ['shutdown', 20],
    ['abort', 21],
  ] as const)(
    '%s after %dms of draining starts the close but waits for no further timer',
    async (trigger, elapsed) => {
      const h = await runningServer();
      const clock = spyOn(performance, 'now').mockReturnValue(0);
      const done = trigger === 'abort' ? rejectionOf(h.done) : h.done;
      if (trigger === 'abort') h.portal.close('portal gone');
      else h.portal.send({ type: 'shutdown', timeoutMs: 20 });

      clock.mockReturnValue(elapsed);
      vi.advanceTimersByTime(20);
      await flushUntil(() => h.closes() === 1);
      await flushMicrotasks();
      expect(
        h.logs().filter((line) => line.code === 'STORAGE_CLOSE_TIMEOUT'),
      ).toMatchObject([
        { timeoutMs: 0, pendingRequests: 1, requestIds: ['req-1'] },
      ]);
      if (trigger === 'abort') {
        expect(await done).toMatchObject({
          message: expect.stringContaining('portal gone'),
        });
        expect(received(h.messages).at(-1)?.type).toBe('granted');
      } else {
        expect(received(h.messages).at(-1)?.type).toBe('closed');
        await done;
      }
      h.closing.reject(new Error('late close failure'));
      h.request.resolve();
      await flushMicrotasks();
      expect(h.closes()).toBe(1);
      expect(
        h.logs().filter((line) => line.code === 'STORAGE_CLOSE_FAILED'),
      ).toEqual([]);
    },
  );

  test('a fractional deadline at a nonzero origin leaves no timer or residual budget', async () => {
    const h = await runningServer();
    const clock = spyOn(performance, 'now').mockReturnValue(1000);
    h.portal.send({ type: 'shutdown', timeoutMs: 0.3 });
    // The absolute deadline has arrived, even though subtracting the origin
    // from this reading gives slightly less than 0.3.
    clock.mockReturnValue(1000.3);
    const timer = spyOn(globalThis, 'setTimeout');
    h.request.resolve();
    await flushUntil(() => h.closes() === 1);
    await flushMicrotasks();

    expect(timer.mock.calls).toHaveLength(0);
    expect(
      h.logs().filter((line) => line.code === 'STORAGE_CLOSE_TIMEOUT'),
    ).toMatchObject([{ timeoutMs: 0, pendingRequests: 0, requestIds: [] }]);
    expect(received(h.messages).at(-1)?.type).toBe('closed');
    await h.done;
    h.closing.resolve();
  });

  test('a close settling at the fractional deadline cannot beat a delayed timer', async () => {
    const h = await runningServer();
    const clock = spyOn(performance, 'now').mockReturnValue(1000);
    h.portal.send({ type: 'shutdown', timeoutMs: 0.3 });
    h.request.resolve();
    await flushUntil(() => h.closes() === 1);

    clock.mockReturnValue(1000.3);
    h.closing.resolve();
    await h.done;
    expect(
      h.logs().filter((line) => line.code === 'STORAGE_CLOSE_TIMEOUT'),
    ).toMatchObject([{ timeoutMs: 0.3, pendingRequests: 0, requestIds: [] }]);
  });

  test('accepts a close that finishes within a positive sub-millisecond budget', async () => {
    const h = await runningServer();
    const clock = spyOn(performance, 'now').mockReturnValue(0);
    h.portal.send({ type: 'shutdown', timeoutMs: 0.5 });
    h.request.resolve();
    await flushUntil(() => h.closes() === 1);
    clock.mockReturnValue(0.25);
    h.closing.resolve();
    await h.done;
    expect(received(h.messages).at(-1)?.type).toBe('closed');
    expect(h.logs().filter((line) => line.level === 'error')).toEqual([]);
  });

  test.each(['succeeds', 'fails', 'hangs'] as const)(
    'an early timer keeps waiting within the 20ms deadline when close %s',
    async (outcome) => {
      const h = await runningServer();
      const clock = spyOn(performance, 'now').mockReturnValue(0);
      h.portal.send({ type: 'shutdown', timeoutMs: 20 });
      const timer = spyOn(globalThis, 'setTimeout');
      clock.mockReturnValue(0.02);
      h.request.resolve();
      await flushUntil(() => h.closes() === 1);
      expect(timer.mock.calls[0]?.[1]).toBe(19.98);

      // Bun can truncate the 19.98ms delay to 19ms. The monotonic clock,
      // not the firing of that timer, decides whether the deadline passed.
      clock.mockReturnValue(19.25);
      vi.advanceTimersByTime(19);
      await flushMicrotasks();
      expect(received(h.messages).at(-1)?.type).toBe('result');
      expect(h.logs().filter((line) => line.level === 'error')).toEqual([]);
      expect(timer.mock.calls[1]?.[1]).toBe(0.75);

      if (outcome === 'hangs') {
        clock.mockReturnValue(20);
        vi.advanceTimersByTime(1);
      } else {
        clock.mockReturnValue(19.75);
        if (outcome === 'fails') h.closing.reject(new Error('close failed'));
        else h.closing.resolve();
      }
      await flushUntil(() => received(h.messages).at(-1)?.type === 'closed');
      await h.done;
      expect(h.closes()).toBe(1);
      const errors = h.logs().filter((line) => line.level === 'error');
      if (outcome === 'hangs') {
        expect(errors).toMatchObject([
          {
            code: 'STORAGE_CLOSE_TIMEOUT',
            timeoutMs: 19.98,
            pendingRequests: 0,
            requestIds: [],
          },
        ]);
        h.closing.resolve();
      } else if (outcome === 'fails') {
        expect(errors).toMatchObject([
          { code: 'STORAGE_CLOSE_FAILED', reason: 'close failed' },
        ]);
      } else {
        expect(errors).toEqual([]);
      }
    },
  );

  test.each([
    [0.5, 0, 0, 0.5],
    [20, 19.4, 0, 0.6],
    [20, 10, 2.25, 7.75],
  ])(
    'a %dms shutdown minus %dms draining and %dms starting close leaves %dms to wait',
    async (timeoutMs, drainedMs, startingMs, remainingMs) => {
      const clock = spyOn(performance, 'now').mockReturnValue(0);
      const h = await runningServer(() => {
        clock.mockReturnValue(drainedMs + startingMs);
      });
      h.portal.send({ type: 'shutdown', timeoutMs });
      clock.mockReturnValue(drainedMs);
      const timer = spyOn(globalThis, 'setTimeout');
      h.request.resolve();
      await flushUntil(() => h.closes() === 1);
      await flushMicrotasks();
      expect(received(h.messages).at(-1)?.type).toBe('result');
      expect(timer.mock.calls).toHaveLength(1);
      expect(timer.mock.calls[0]?.[1]).toBeCloseTo(remainingMs, 10);

      // The close beats its timer callback, but not the original deadline.
      clock.mockReturnValue(timeoutMs);
      h.closing.resolve();
      await h.done;
      expect(received(h.messages).at(-1)?.type).toBe('closed');
      const timeouts = h
        .logs()
        .filter((line) => line.code === 'STORAGE_CLOSE_TIMEOUT');
      expect(timeouts).toMatchObject([{ pendingRequests: 0, requestIds: [] }]);
      expect(numberField(timeouts[0], 'timeoutMs')).toBeCloseTo(
        remainingMs,
        10,
      );
    },
  );
});
