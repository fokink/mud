import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';

import { advanceTimersByTime, rejectionOf } from '@fokink/mud-test-support';

import {
  flushMicrotasks,
  harness,
  readyMessage,
  serverAt,
  started,
} from '../../support/ipc-executor.ts';

describe('IpcExecutor health', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('is idle before start', () => {
    const h = harness({ timeoutMs: 5000 });

    expect(h.executor.health()).toEqual({ state: 'idle', ready: false });
  });

  test('is starting while the first handshake is still pending', async () => {
    const h = harness({ timeoutMs: 5000 });
    const start = h.executor.start(h.receive);

    expect(h.executor.health()).toEqual({ state: 'starting', ready: false });
    await flushMicrotasks();
    expect(h.executor.health()).toEqual({ state: 'starting', ready: false });

    serverAt(h, 0).send(readyMessage());
    await start;
    await h.executor.close();
  });

  test('is ready once the server completed the handshake', async () => {
    const h = harness({ timeoutMs: 5000 });
    await started(h);

    expect(h.executor.health()).toEqual({ state: 'ready', ready: true });

    await h.executor.close();
  });

  test('is recovering while a replacement server is not ready', async () => {
    const h = harness({ timeoutMs: 5000 });
    const first = await started(h);

    first.closeChannel();
    // The synchronous close normally triggers a kill that records the exit.
    // The fake ignores this later crash notification if exit is already known.
    first.crash();
    await advanceTimersByTime(1);

    expect(h.executor.health()).toEqual({ state: 'recovering', ready: false });

    serverAt(h, 1).send(readyMessage());
    await flushMicrotasks();
    expect(h.executor.health()).toEqual({ state: 'ready', ready: true });

    await h.executor.close();
  });

  test('is recovering while a replacement is being prepared', async () => {
    const h = harness({ timeoutMs: 5000 });
    await started(h);
    const switching = h.executor.switchTo({
      spawn: () => h.makeServer({ silentOnHello: true }),
    });
    await flushMicrotasks();

    expect(h.executor.health()).toEqual({ state: 'recovering', ready: false });

    const closing = h.executor.close();
    expect((await rejectionOf(switching)).message).toMatch(/closing/);
    await closing;
  });

  test('is blocked when a lost writer exit is unconfirmed', async () => {
    const h = harness({ timeoutMs: 5000 });
    const first = await started(h);

    first.unobservableExit();
    await flushMicrotasks();

    expect(h.executor.health()).toEqual({ state: 'blocked', ready: false });
    expect(h.servers).toHaveLength(1);

    // The same condition makes close() fail, which is the terminal signal; the
    // health snapshot must not promise readiness in the meantime.
    await rejectionOf(h.executor.close());
  });

  test('is closed while shutdown is in progress and after it completes', async () => {
    const h = harness({ timeoutMs: 5000 });
    await started(h);

    const closing = h.executor.close();
    expect(h.executor.health()).toEqual({ state: 'closed', ready: false });

    await closing;
    expect(h.executor.health()).toEqual({ state: 'closed', ready: false });
  });

  test('converges to closed after a successful close that follows a blocked recovery', async () => {
    const h = harness({ timeoutMs: 5000, killExits: false });
    const first = await started(h);
    first.closeChannel();
    await advanceTimersByTime(2001);
    expect(h.executor.health()).toEqual({ state: 'blocked', ready: false });

    const closing = h.executor.close();
    await flushMicrotasks();
    // The retained writer finally confirms its exit, so close() succeeds; the
    // stale blocked flag must not outlive the close that cleared the barrier.
    first.crash();
    await flushMicrotasks();
    await closing;
    expect(h.executor.health()).toEqual({ state: 'closed', ready: false });
  });

  test('reports blocked, not closed, when close fails on an unconfirmed exit', async () => {
    const h = harness({
      timeoutMs: 5000,
      exitOnShutdown: false,
      killExits: false,
      shutdownTimeoutMs: 20,
    });
    const startPromise = h.executor.start(h.receive);
    serverAt(h, 0).send(readyMessage());
    await startPromise;

    const failed = rejectionOf(h.executor.close());
    // Let the sequence arm its first exit wait, then run each bounded wait in
    // turn: the next timer is armed only after the previous one settles.
    await advanceTimersByTime(2001);
    await advanceTimersByTime(2001);
    await advanceTimersByTime(2001);
    const error = await failed;

    expect(error.message).toMatch(/could not confirm/);
    // The only observable signal that a writer may still be alive:
    // reporting `closed` here would erase it.
    expect(h.executor.health()).toEqual({ state: 'blocked', ready: false });
  });

  test('reports a timed-out startup as blocked until its process exit is observed', async () => {
    const h = harness({
      timeoutMs: 5000,
      silentOnHello: true,
      killExits: false,
      startTimeoutMs: 20,
    });
    const start = h.executor.start(h.receive);
    const server = serverAt(h, 0);

    const failure = rejectionOf(start);
    await advanceTimersByTime(20);
    await failure;

    expect(server.killCount).toBe(1);
    expect(h.executor.health()).toEqual({ state: 'blocked', ready: false });

    server.crash();
    await flushMicrotasks();

    expect(h.executor.health()).toEqual({ state: 'closed', ready: false });
    expect(h.servers).toHaveLength(1);
  });

  test('reports a timed-out recovery generation as blocked until its exit is observed', async () => {
    const h = harness({
      timeoutMs: 5000,
      silentOnHello: true,
      killExits: false,
      restartBackoffMs: 1,
      startTimeoutMs: 20,
    });
    const start = h.executor.start(h.receive);
    const first = serverAt(h, 0);
    first.send({ type: 'prepared', pid: 4242 });
    await flushMicrotasks();
    first.send(readyMessage());
    await start;

    first.crash();
    await advanceTimersByTime(1);
    const replacement = serverAt(h, 1);

    vi.advanceTimersByTime(20);
    await flushMicrotasks();

    expect(replacement.killCount).toBe(1);
    expect(h.executor.health()).toEqual({ state: 'blocked', ready: false });

    replacement.crash();
    await flushMicrotasks();
    expect(h.executor.health()).toEqual({ state: 'closed', ready: false });
    expect(h.servers).toHaveLength(2);
    await h.executor.close();
  });

  test('reports a terminal failed start as closed', async () => {
    const h = harness({
      timeoutMs: 5000,
      silentOnHello: true,
      startTimeoutMs: 20,
    });

    const failure = rejectionOf(h.executor.start(h.receive));
    await advanceTimersByTime(20);
    const error = await failure;

    expect(error.message).toMatch(/did not become ready/);
    expect(h.executor.health()).toEqual({ state: 'closed', ready: false });
  });
});
