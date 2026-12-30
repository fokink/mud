import { describe, expect, test, vi } from 'bun:test';

import {
  parseFrame,
  rejectionOf,
  throwingLogger,
} from 'mud-framework-test-support';

import { createJsonLogger } from '../../../src/logging/json-logger.ts';
import {
  flushMicrotasks,
  harness,
  messagesOf,
  readyMessage,
  request,
  serverAt,
  started,
  successMessage,
} from '../../support/ipc-executor.ts';

describe('IpcExecutor logger safety', () => {
  test('starts, executes and cancels with a throwing logger', async () => {
    const h = harness({ timeoutMs: 5000, logger: throwingLogger() });
    const startPromise = h.executor.start(h.receive);
    const server = serverAt(h, 0);
    server.send(readyMessage());
    // `onReady` logs before it resolves the start waiter: a throwing logger
    // here used to leave `start()` pending and `execute()` buffered forever.
    await startPromise;

    const outcomePromise = h.executor.execute(request({ requestId: 'req-1' }));
    await flushMicrotasks();
    server.send(successMessage('req-1', 1, 'ok'));
    expect(await outcomePromise).toEqual({ ok: true, result: 'ok' });

    // A throwing logger must not make cancel throw after local settlement.
    const pendingPromise = h.executor.execute(request({ requestId: 'req-2' }));
    await flushMicrotasks();
    await h.executor.cancel('req-2', 'FRAMEWORK_TIMEOUT');
    const cancelled = await pendingPromise;
    if (cancelled.ok) {
      throw new Error('expected the cancelled request to fail');
    }
    expect(cancelled.error.code).toBe('FRAMEWORK_TIMEOUT');

    await h.executor.close();
  }, 2000);

  test('a cancel re-entering from the result log sees a terminal request', async () => {
    let cancels = 0;
    const h = harness({
      logger: createJsonLogger({
        level: 'debug',
        sink: (line) => {
          if (parseFrame(line).msg === 'result received') {
            cancels += 1;
            void h.executor.cancel('req-1', 'TRANSPORT_CLOSED');
          }
        },
      }),
    });
    const server = await started(h);
    const outcome = h.executor.execute(request());
    server.send(successMessage('req-1', 1, 'done'));

    expect(await outcome).toEqual({ ok: true, result: 'done' });
    expect(cancels).toBe(1);
    expect(
      messagesOf(server).filter((message) => message.type === 'cancel'),
    ).toEqual([]);
    await h.executor.close();
  });

  test('fails a start attempt within its bound when the logger throws', async () => {
    vi.useFakeTimers();
    try {
      const h = harness({
        timeoutMs: 5000,
        startTimeoutMs: 10,
        logger: throwingLogger(),
      });
      const startPromise = h.executor.start(h.receive);

      const failed = rejectionOf(startPromise);
      vi.advanceTimersByTime(10);
      const error = await failed;

      expect(error.message).toMatch(/failed to start/);
      // The Server that never handshook must still be abandoned, not left as an
      // orphan writer.
      expect(serverAt(h, 0).killCount).toBeGreaterThanOrEqual(1);
      await h.executor.close();
    } finally {
      vi.useRealTimers();
    }
  }, 2000);
});
