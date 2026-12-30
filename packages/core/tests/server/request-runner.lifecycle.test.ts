import { describe, expect, test } from 'bun:test';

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
