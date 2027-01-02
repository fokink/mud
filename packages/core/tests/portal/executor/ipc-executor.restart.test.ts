import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';

import { advanceTimersByTime, rejectionOf } from '@fokink/mud-test-support';

import type { ExecutorOutcome } from '../../../src/shared/executor.ts';
import {
  failureOf,
  flushMicrotasks,
  harness,
  readyMessage,
  request,
  requestIds,
  serverAt,
  started,
  successMessage,
} from '../../support/ipc-executor.ts';

describe('IpcExecutor restart', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('treats exit and channel close as one crash', async () => {
    const h = harness({ timeoutMs: 5000 });
    const first = await started(h);

    const outcomePromise = h.executor.execute(request({ requestId: 'req-1' }));
    // Closing the channel synchronously triggers kill, which records the exit.
    // The fake ignores this later crash report; the two signals are close and exit.
    first.closeChannel();
    first.crash();
    await advanceTimersByTime(1);

    expect(h.servers).toHaveLength(2);
    const second = serverAt(h, 1);
    second.send(readyMessage());
    await flushMicrotasks();

    // Still exactly one buffered request: a double restart would have lost or
    // duplicated it.
    expect(requestIds(second)).toEqual(['req-1']);
    second.send(successMessage('req-1', 1, 'once'));
    expect(await outcomePromise).toEqual({ ok: true, result: 'once' });
    await h.executor.close();
  });

  test('kills an orphaned server before restarting', async () => {
    const h = harness({ timeoutMs: 5000 });
    const first = await started(h);
    void h.executor.execute(request({ requestId: 'req-1' }));

    // The pipe dies but the process is still alive: restarting beside it would
    // leave two storage writers.
    first.closeChannel();
    await advanceTimersByTime(1);

    expect(first.killCount).toBe(1);
    expect(h.servers).toHaveLength(2);

    // Settle the replay so close() does not wait out the 5s deadline.
    const second = serverAt(h, 1);
    second.send(readyMessage());
    await flushMicrotasks();
    second.send(successMessage('req-1', 1, null));
    await h.executor.close();
  });

  test('waits for the process to exit before restarting after a lost channel', async () => {
    // The replacement must not open storage while the old process is still
    // holding it. A kill that has not taken effect yet is the exact
    // window this covers.
    const h = harness({ timeoutMs: 5000, killExits: false });
    const first = await started(h);

    first.closeChannel();
    await advanceTimersByTime(1);

    expect(first.killCount).toBe(1);
    // Killed but not yet gone: no replacement may be spawned.
    expect(h.servers).toHaveLength(1);

    first.crash();
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(2);
    // Let the replacement handshake so close() takes the graceful path.
    serverAt(h, 1).send(readyMessage());
    await flushMicrotasks();
    await h.executor.close();
  });

  test('does not restart a server whose exit could not be observed', async () => {
    const h = harness({ timeoutMs: 5000 });
    const first = await started(h);

    // An unobservable exit means "the process may still be alive". Treating it
    // as gone would skip the only kill and start a second writer beside it,
    // so the defensive kill must still run.
    first.unobservableExit();
    await advanceTimersByTime(1);

    expect(first.killCount).toBe(1);
    expect(
      h
        .logs()
        .some(
          (line) =>
            line.msg ===
            'server channel lost while the process was alive; killing it',
        ),
    ).toBe(true);
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(1);
    expect((await rejectionOf(h.executor.close())).message).toMatch(
      /could not confirm/,
    );
  });

  test('a late confirmed exit releases the timed-out recovery gate exactly once', async () => {
    const h = harness({ timeoutMs: 5000, killExits: false });
    const first = await started(h);

    first.closeChannel();
    await advanceTimersByTime(2001);
    vi.advanceTimersByTime(1);
    await flushMicrotasks();
    expect(h.servers).toHaveLength(1);

    first.crash();
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(2);
    serverAt(h, 1).send(readyMessage());
    // Re-closing the old channel is a no-op. Advancing past the exit wait
    // would expose a second restart left armed by the late exit.
    first.closeChannel();
    vi.advanceTimersByTime(2500);
    await flushMicrotasks();
    expect(h.servers).toHaveLength(2);
    await h.executor.close();
  });

  test('an exit wait timeout fails buffered and new requests without spawning', async () => {
    const h = harness({ timeoutMs: 5000, killExits: false });
    const first = await started(h);
    first.closeChannel();
    let outcome: ExecutorOutcome | undefined;
    void h.executor.execute(request({ requestId: 'blocked' })).then((value) => {
      outcome = value;
      return undefined;
    });
    await advanceTimersByTime(2001);

    expect(outcome).toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    });
    expect(h.servers).toHaveLength(1);
    expect(
      failureOf(await h.executor.execute(request({ requestId: 'late' }))).code,
    ).toBe('INTERNAL_ERROR');

    first.crash();
    await advanceTimersByTime(1);
    serverAt(h, 1).send(readyMessage());
    await h.executor.close();
  });

  test('close retains a timed-out lost process, rejects boundedly, and never revives it', async () => {
    const h = harness({ timeoutMs: 5000, killExits: false });
    const first = await started(h);
    first.closeChannel();
    await advanceTimersByTime(2001);

    let settled = false;
    const closing = h.executor.close().then(
      () => {
        settled = true;
        return undefined;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    await flushMicrotasks();
    expect(settled).toBe(false);
    vi.advanceTimersByTime(2000);
    await flushMicrotasks();
    expect(first.killCount).toBe(2);
    vi.advanceTimersByTime(2000);
    await flushMicrotasks();
    expect(await closing).toBeInstanceOf(Error);
    expect(settled).toBe(true);

    first.crash();
    await advanceTimersByTime(5000);
    expect(h.servers).toHaveLength(1);
    expect(failureOf(await h.executor.execute(request())).code).toBe(
      'FRAMEWORK_SHUTDOWN',
    );
  });

  test('backs off when each server exits immediately after sending ready', async () => {
    // Resetting the crash streak on `ready` would restart every generation
    // immediately. The fake exits during activation, before any request.
    const h = harness({
      timeoutMs: 1000,
      crashOnActivate: true,
      restartBackoffMs: 200,
    });
    void h.executor.start(h.receive).catch(() => undefined);
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(2);
    await advanceTimersByTime(199);
    expect(h.servers).toHaveLength(2);
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(3);
    await advanceTimersByTime(99);
    expect(h.servers).toHaveLength(3);
    await h.executor.close();
  });

  test('caps the restart backoff at maxRestartBackoffMs', async () => {
    const h = harness({
      timeoutMs: 5000,
      restartBackoffMs: 100,
      maxRestartBackoffMs: 150,
    });
    const first = await started(h);

    first.crash();
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(2);
    serverAt(h, 1).send(readyMessage());
    await flushMicrotasks();

    serverAt(h, 1).crash();
    await advanceTimersByTime(100);
    expect(h.servers).toHaveLength(3);
    serverAt(h, 2).send(readyMessage());
    await flushMicrotasks();

    // Uncapped this restart would wait 200ms; the configured cap is 150ms.
    serverAt(h, 2).crash();
    await advanceTimersByTime(149);
    expect(h.servers).toHaveLength(3);
    vi.advanceTimersByTime(1);
    await flushMicrotasks();
    expect(h.servers).toHaveLength(4);
    serverAt(h, 3).send(readyMessage());
    await flushMicrotasks();
    await h.executor.close();
  });

  test('the default stability window covers a raised backoff cap', async () => {
    const h = harness({ timeoutMs: 5000, maxRestartBackoffMs: 35_000 });
    await started(h);

    serverAt(h, 0).crash();
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(2);
    serverAt(h, 1).send(readyMessage());
    await flushMicrotasks();

    // Past the old 30s floor, still inside the cap-derived 35s window.
    vi.advanceTimersByTime(30_001);
    await flushMicrotasks();
    serverAt(h, 1).crash();
    await flushMicrotasks();

    // The streak survived, so this restart waits the 100ms base backoff. A
    // 30s window would have reset it and restarted immediately.
    vi.advanceTimersByTime(99);
    await flushMicrotasks();
    expect(h.servers).toHaveLength(2);
    vi.advanceTimersByTime(1);
    await flushMicrotasks();
    expect(h.servers).toHaveLength(3);
    serverAt(h, 2).send(readyMessage());
    await flushMicrotasks();
    await h.executor.close();
  });

  test('a recovery generation stuck before ready fails within its own start timeout', async () => {
    const h = harness({ timeoutMs: 5000, startTimeoutMs: 50 });
    const first = await started(h);
    vi.advanceTimersByTime(40);
    first.crash();
    // Run the immediate restart without spending any of the new 50ms budget.
    await advanceTimersByTime(0);
    const recovering = serverAt(h, 1);
    let outcome: ExecutorOutcome | undefined;
    void h.executor
      .execute(request({ requestId: 'recovering' }))
      .then((value) => {
        outcome = value;
        return undefined;
      });

    vi.advanceTimersByTime(49);
    await flushMicrotasks();
    expect(recovering.killCount).toBe(0);
    expect(outcome).toBeUndefined();
    vi.advanceTimersByTime(1);
    await flushMicrotasks();
    expect(recovering.killCount).toBe(1);
    expect(outcome).toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    });
    expect(
      failureOf(await h.executor.execute(request({ requestId: 'late' }))).code,
    ).toBe('INTERNAL_ERROR');
    vi.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(h.servers).toHaveLength(2);
    await h.executor.close();
  });

  test('fails start after startTimeoutMs when the server never becomes ready', async () => {
    const h = harness({ timeoutMs: 5000, startTimeoutMs: 50 });
    const starting = rejectionOf(h.executor.start(h.receive));
    await advanceTimersByTime(49);
    expect(h.executor.health().state).toBe('starting');
    await advanceTimersByTime(1);
    const error = await starting;

    // A broken entry script must be visible in seconds, not hang forever while
    // the restart loop keeps spawning processes.
    expect(error.message).toMatch(/did not become ready within 50ms/);
    const logged = h
      .logs()
      .find(
        (line) =>
          line.msg === 'server did not become ready before the start timeout',
      );
    expect(logged).toMatchObject({
      level: 'error',
      timeoutMs: 50,
      attempts: 0,
    });
    await h.executor.close();
  });

  test('stops spawning once the start timeout fired', async () => {
    const h = harness({
      timeoutMs: 5000,
      startTimeoutMs: 50,
      restartBackoffMs: 5,
    });
    const starting = rejectionOf(h.executor.start(h.receive));
    await advanceTimersByTime(50);
    await starting;
    const spawnedAtReject = h.servers.length;

    await advanceTimersByTime(150);

    expect(h.servers.length).toBe(spawnedAtReject);
    await h.executor.close();
  });

  test('fails buffered requests when the start timeout fires', async () => {
    const h = harness({ timeoutMs: 5000, startTimeoutMs: 50 });
    const startPromise = h.executor.start(h.receive);
    const outcomePromise = h.executor.execute(
      request({ requestId: 'queued', sessionId: 's-queued' }),
    );

    const failedStart = rejectionOf(startPromise);
    await advanceTimersByTime(50);
    await failedStart;

    // A request buffered while the Server was starting cannot complete once
    // the restart loop is stopped; it is failed instead of waiting out its
    // deadline with no Server coming.
    expect(failureOf(await outcomePromise).code).toBe('INTERNAL_ERROR');
    const failed = h
      .logs()
      .filter((line) => line.msg === 'pending request failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      level: 'warn',
      code: 'INTERNAL_ERROR',
      reason: 'executor failed to start',
      requestId: 'queued',
      connectionId: 'c1',
      clientRequestId: 'client-1',
      sessionId: 's-queued',
    });
    expect(failed[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(failed[0]?.durationMs)).toBe(true);
    await h.executor.close();
  });

  test('execute fails immediately after a failed start instead of buffering', async () => {
    const h = harness({ timeoutMs: 5000, startTimeoutMs: 20 });
    const starting = rejectionOf(h.executor.start(h.receive));
    await advanceTimersByTime(20);
    await starting;
    const outcome = await h.executor.execute(
      request({ requestId: 'late', sessionId: 's-late' }),
    );

    expect(failureOf(outcome).code).toBe('INTERNAL_ERROR');
    expect(failureOf(outcome).message).toContain('failed to start');
    const rejected = h.logs().find((line) => line.msg === 'request rejected');
    expect(rejected).toMatchObject({
      code: 'INTERNAL_ERROR',
      sessionId: 's-late',
    });
    await h.executor.close();
  });

  test('reports the real exit code when the channel close wins the race', async () => {
    // The real spawn closes the channel before `exited` settles, and the close
    // handler is synchronous while the promise continuation is a microtask.
    // Without a synchronous view of the exit the crash line had
    // `exitCode: null` and the code survived only inside the free-text reason.
    const h = harness({ timeoutMs: 5000, closeChannelOnExit: true });
    await started(h);

    serverAt(h, 0).crash(17);
    await advanceTimersByTime(1);

    const lost = h.logs().find((line) => line.msg === 'server process lost');
    expect(lost).toMatchObject({ level: 'error', exitCode: 17, signal: null });
    serverAt(h, 1).send(readyMessage());
    await flushMicrotasks();
    await h.executor.close();
  });
});
