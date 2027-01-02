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
} from '@fokink/mud-test-support';

import { parseIpcMessage } from '../../src/ipc/protocol.ts';
import type { Extension } from '../../src/server/extension.ts';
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
  messageTypes,
  numberField,
  publicMethod,
  received,
  requestMessage,
  results,
  startServer,
  startStuckServer,
} from '../support/server-process.ts';

function observeShutdown(extension: Extension) {
  const events: string[] = [];
  const inner = new MemoryStorageBackend();
  const backend: StorageBackend = {
    capabilities: () => inner.capabilities(),
    transaction: (fn) => inner.transaction(fn),
    async close() {
      events.push('backend.close');
      await inner.close();
    },
  };
  const harness = startServer({
    backend,
    extensions: [extension],
    onPortalMessage: (raw) => {
      const parsed = parseIpcMessage(raw);
      if (parsed.ok) events.push(`message.${parsed.message.type}`);
    },
  });
  return { harness, events };
}

describe('runServerProcess shutdown', () => {
  test('stops accepting, closes the backend, then sends closed', async () => {
    const { harness, events } = observeShutdown({
      name: 'echo',
      register: echoRegistration,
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
    const { harness, events } = observeShutdown(
      publicMethod('slow', async () => {
        await gate.promise;
        return 'done';
      }),
    );
    try {
      await harness.ready;
      harness.portal.send(requestMessage({ method: 'slow' }));
      await tick();
      harness.portal.send({ type: 'shutdown', timeoutMs: 2000 });
      await tick();

      // The backend must not close under a running handler, even if `closed` waits.
      expect(events).not.toContain('backend.close');
      expect(events).not.toContain('message.closed');
      gate.resolve();
      await harness.done;
      expect(events).toEqual([
        'message.prepared',
        'message.ready',
        'message.granted',
        'message.result',
        'backend.close',
        'message.closed',
      ]);
    } finally {
      gate.resolve();
      await harness.stop();
    }
  });
});

function closeTimeouts(h: ReturnType<typeof startServer>) {
  return h.logs().filter((line) => line.code === 'STORAGE_CLOSE_TIMEOUT');
}

describe('runServerProcess shutdown deadlines', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test.each([
    [10, 20],
    [5000, 80],
  ] as const)(
    'a stuck handler (Server limit %dms) shares one deadline of %dms with backend close',
    async (timeoutMs, budgetMs) => {
      // A backend that waits on its queue can still be blocked after a request
      // times out: the callback and its rollback have not finished.
      const { harness, release, isStorageClosed } = startStuckServer({
        timeoutMs,
      });
      try {
        await flushUntil(() => isGranted(received(harness.messages).at(-1)));
        harness.portal.send(requestMessage({ method: 'stuck' }));
        await flushMicrotasks();
        const startedAt = performance.now();
        harness.portal.send({ type: 'shutdown', timeoutMs: budgetMs });
        if (timeoutMs < budgetMs) {
          await advanceTimersByTime(timeoutMs);
          expect(results(harness.messages)).toMatchObject([
            { ok: false, error: { code: 'FRAMEWORK_TIMEOUT' } },
          ]);
          expect(Bun.peek.status(harness.done)).toBe('pending');
          await advanceTimersByTime(budgetMs - timeoutMs - 1);
        } else {
          await advanceTimersByTime(budgetMs - 1);
        }
        expect(Bun.peek.status(harness.done)).toBe('pending');
        expect(messageTypes(harness.messages)).not.toContain('closed');
        await advanceTimersByTime(1);
        if (timeoutMs >= budgetMs) {
          expect(results(harness.messages)).toEqual([]);
        }
        await harness.done;
        expect(performance.now() - startedAt).toBe(budgetMs);
        expect(received(harness.messages).at(-1)).toEqual({
          type: 'closed',
          reason: 'shutdown',
        });

        const pending = {
          pendingRequests: 1,
          requestIds: ['req-1'],
          pendingWork: 0,
          workIds: [],
        };
        const drain = harness
          .logs()
          .filter((line) => line.code === 'SHUTDOWN_DRAIN_TIMEOUT');
        expect(drain).toMatchObject([{ timeoutMs: budgetMs, ...pending }]);
        // Drain consumed the entire budget. Even 1ms would be a new allowance.
        const timeouts = closeTimeouts(harness);
        expect(timeouts).toHaveLength(1);
        expect(timeouts[0]).toMatchObject({ timeoutMs: 0, ...pending });
        expect(timeouts[0]).not.toHaveProperty('stage');
        expect(isStorageClosed()).toBe(false);
        release.resolve();
        await flushMicrotasks();
        expect(isStorageClosed()).toBe(true);
        expect(closeTimeouts(harness)).toEqual(timeouts);
        expect(
          received(harness.messages).filter(
            (message) => message.type === 'closed',
          ),
        ).toHaveLength(1);
      } finally {
        release.resolve();
        await harness.stop();
      }
    },
  );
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
  return {
    ...h,
    request,
    closing,
    closes: () => closes,
    errors: () => h.logs().filter((line) => line.level === 'error'),
    drainToClose() {
      request.resolve();
      return flushUntil(() => closes === 1);
    },
  };
}

// The monotonic deadline and Bun's integer timer queue can advance separately.
function shutdownClock(origin = 0) {
  const clock = spyOn(performance, 'now').mockReturnValue(origin);
  return (now: number, timers?: { advanceBy: number }) => {
    clock.mockReturnValue(now);
    if (timers) vi.advanceTimersByTime(timers.advanceBy);
  };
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
      const setNow = shutdownClock();
      const done = trigger === 'abort' ? rejectionOf(h.done) : h.done;
      if (trigger === 'abort') h.portal.close('portal gone');
      else h.portal.send({ type: 'shutdown', timeoutMs: 20 });

      setNow(elapsed, { advanceBy: 20 });
      await flushUntil(() => h.closes() === 1);
      await flushMicrotasks();
      expect(closeTimeouts(h)).toMatchObject([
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
    const setNow = shutdownClock(1000);
    h.portal.send({ type: 'shutdown', timeoutMs: 0.3 });
    // The absolute deadline has arrived, even though subtracting the origin
    // from this reading gives slightly less than 0.3.
    setNow(1000.3);
    const timer = spyOn(globalThis, 'setTimeout');
    await h.drainToClose();
    await flushMicrotasks();

    expect(timer.mock.calls).toHaveLength(0);
    expect(closeTimeouts(h)).toMatchObject([
      { timeoutMs: 0, pendingRequests: 0, requestIds: [] },
    ]);
    expect(received(h.messages).at(-1)?.type).toBe('closed');
    await h.done;
    h.closing.resolve();
  });

  test('a close settling at the fractional deadline cannot beat a delayed timer', async () => {
    const h = await runningServer();
    const setNow = shutdownClock(1000);
    h.portal.send({ type: 'shutdown', timeoutMs: 0.3 });
    await h.drainToClose();

    setNow(1000.3);
    h.closing.resolve();
    await h.done;
    expect(closeTimeouts(h)).toMatchObject([
      { timeoutMs: 0.3, pendingRequests: 0, requestIds: [] },
    ]);
  });

  test('accepts a close that finishes within a positive sub-millisecond budget', async () => {
    const h = await runningServer();
    const setNow = shutdownClock();
    h.portal.send({ type: 'shutdown', timeoutMs: 0.5 });
    await h.drainToClose();
    setNow(0.25);
    h.closing.resolve();
    await h.done;
    expect(received(h.messages).at(-1)?.type).toBe('closed');
    expect(h.errors()).toEqual([]);
  });

  test.each(['succeeds', 'fails', 'hangs'] as const)(
    'an early timer keeps waiting within the 20ms deadline when close %s',
    async (outcome) => {
      const h = await runningServer();
      const setNow = shutdownClock();
      h.portal.send({ type: 'shutdown', timeoutMs: 20 });
      const timer = spyOn(globalThis, 'setTimeout');
      setNow(0.02);
      await h.drainToClose();
      expect(timer.mock.calls[0]?.[1]).toBe(19.98);

      // Bun can truncate the 19.98ms delay to 19ms. The monotonic clock,
      // not the firing of that timer, decides whether the deadline passed.
      setNow(19.25, { advanceBy: 19 });
      await flushMicrotasks();
      expect(received(h.messages).at(-1)?.type).toBe('result');
      expect(h.errors()).toEqual([]);
      expect(timer.mock.calls[1]?.[1]).toBe(0.75);

      if (outcome === 'hangs') {
        setNow(20, { advanceBy: 1 });
      } else {
        setNow(19.75);
        if (outcome === 'fails') h.closing.reject(new Error('close failed'));
        else h.closing.resolve();
      }
      await flushUntil(() => received(h.messages).at(-1)?.type === 'closed');
      await h.done;
      expect(h.closes()).toBe(1);
      const errors = h.errors();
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
      const setNow = shutdownClock();
      const h = await runningServer(() => {
        setNow(drainedMs + startingMs);
      });
      h.portal.send({ type: 'shutdown', timeoutMs });
      setNow(drainedMs);
      const timer = spyOn(globalThis, 'setTimeout');
      await h.drainToClose();
      await flushMicrotasks();
      expect(received(h.messages).at(-1)?.type).toBe('result');
      expect(timer.mock.calls).toHaveLength(1);
      expect(timer.mock.calls[0]?.[1]).toBeCloseTo(remainingMs, 10);

      // The close beats its timer callback, but not the original deadline.
      setNow(timeoutMs);
      h.closing.resolve();
      await h.done;
      expect(received(h.messages).at(-1)?.type).toBe('closed');
      const timeouts = closeTimeouts(h);
      expect(timeouts).toMatchObject([{ pendingRequests: 0, requestIds: [] }]);
      expect(numberField(timeouts[0], 'timeoutMs')).toBeCloseTo(
        remainingMs,
        10,
      );
    },
  );
});
