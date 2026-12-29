import { describe, expect, vi, test } from 'bun:test';

import { nextTurn } from 'mud-framework-test-support';

import { heldHandler } from '../support/dispatcher.ts';
import { startRunner } from '../support/request-runner.ts';
import { requestMessage } from '../support/server-process.ts';

describe('RequestRunner', () => {
  test('drain waits for a running handler', async () => {
    const harness = startRunner();
    const held = heldHandler('done');
    harness.register('slow', held.handler, { access: 'public' });

    harness.runner.accept(requestMessage({ method: 'slow' }));
    await held.entered;
    let drained = false;
    const drain = harness.runner.drain(500).then(() => {
      drained = true;
      return undefined;
    });

    await nextTurn();
    expect(drained).toBe(false);
    held.release();
    await drain;
    expect(drained).toBe(true);
    expect(harness.sent).toEqual([
      {
        type: 'result',
        requestId: 'req-1',
        attemptId: 1,
        ok: true,
        result: 'done',
      },
    ]);
  });

  test('drain returns when the budget runs out and names what is left', async () => {
    const harness = startRunner();
    const gate = Promise.withResolvers<void>();
    harness.register(
      'stuck',
      async () => {
        await gate.promise;
        return 'late';
      },
      { access: 'public' },
    );

    vi.useFakeTimers();
    try {
      harness.runner.accept(requestMessage({ method: 'stuck' }));
      await nextTurn();
      const draining = harness.runner.drain(10);
      vi.advanceTimersByTime(10);
      await draining;
    } finally {
      vi.useRealTimers();
    }

    const timeouts = harness
      .logs()
      .filter((line) => line.code === 'SHUTDOWN_DRAIN_TIMEOUT');
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]).toMatchObject({
      level: 'error',
      timeoutMs: 10,
      pendingRequests: 1,
      requestIds: ['req-1'],
    });
    gate.resolve();
    await nextTurn();
  });

  test('counts pending and running requests over a request lifecycle', async () => {
    const harness = startRunner();
    const gate = Promise.withResolvers<void>();
    harness.register(
      'slow',
      async () => {
        await gate.promise;
        return 'done';
      },
      { access: 'public' },
    );

    expect(harness.runner.pending).toBe(0);
    expect(harness.runner.running).toBe(0);

    harness.runner.accept(requestMessage({ method: 'slow' }));
    // Counted synchronously: a `shutdown` in the same batch must see the
    // request even before its handler started.
    expect(harness.runner.pending).toBe(1);
    expect(harness.runner.running).toBe(1);
    expect(harness.runner.pendingRequestIds).toEqual(['req-1']);

    await nextTurn();
    expect(harness.runner.pending).toBe(1);
    expect(harness.runner.running).toBe(1);

    gate.resolve();
    await nextTurn();
    expect(harness.runner.pending).toBe(0);
    expect(harness.runner.running).toBe(0);
    expect(harness.runner.pendingRequestIds).toEqual([]);
  });
});
