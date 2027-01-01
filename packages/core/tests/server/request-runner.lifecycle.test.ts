import { describe, expect, spyOn, test } from 'bun:test';

import { nextTurn } from '@fokink/mud-test-support';

import { heldHandler } from '../support/dispatcher.ts';
import { startRunner } from '../support/request-runner.ts';
import { requestMessage } from '../support/server-process.ts';

describe('RequestRunner', () => {
  test('a same-batch request spends its budget while waiting to start', async () => {
    const harness = startRunner();
    const calls: string[] = [];
    let now = 1000;
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    try {
      harness.register(
        'echo',
        async ({ connectionId }) => {
          calls.push(connectionId);
          // Synchronous work holds up the next dispatch, including its timer.
          if (connectionId === 'c1') now += 25;
          return 'done';
        },
        { access: 'public' },
      );
      harness.runner.accept(requestMessage());
      harness.runner.accept(
        requestMessage({
          requestId: 'req-2',
          connectionId: 'c2',
          timeoutMs: 5,
        }),
      );
      await nextTurn();

      expect(calls).toEqual(['c1']);
      expect(harness.backend.stats()).toEqual({ committed: 1, rolledBack: 0 });
      expect(harness.sent).toContainEqual(
        expect.objectContaining({
          requestId: 'req-2',
          ok: false,
          error: expect.objectContaining({ code: 'FRAMEWORK_TIMEOUT' }),
        }),
      );
      expect(harness.dispatcher.execution.pending.pendingRequests).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  test('drain waits for a running handler', async () => {
    const harness = startRunner();
    const held = heldHandler('done');
    harness.register('slow', held.handler, { access: 'public' });

    harness.runner.accept(requestMessage({ method: 'slow' }));
    await held.entered;
    let drained = false;
    const drain = harness.dispatcher.execution.drain().then(() => {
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
    expect(harness.dispatcher.execution.pending.pendingRequests).toBe(0);

    harness.runner.accept(requestMessage({ method: 'slow' }));
    // Counted synchronously: a `shutdown` in the same batch must see the
    // request even before its handler started.
    expect(harness.runner.pending).toBe(1);
    expect(harness.dispatcher.execution.pending.pendingRequests).toBe(1);
    expect(harness.dispatcher.execution.pending.requestIds).toEqual(['req-1']);

    await nextTurn();
    expect(harness.runner.pending).toBe(1);
    expect(harness.dispatcher.execution.pending.pendingRequests).toBe(1);

    gate.resolve();
    await nextTurn();
    expect(harness.runner.pending).toBe(0);
    expect(harness.dispatcher.execution.pending.pendingRequests).toBe(0);
    expect(harness.dispatcher.execution.pending.requestIds).toEqual([]);
  });
});
