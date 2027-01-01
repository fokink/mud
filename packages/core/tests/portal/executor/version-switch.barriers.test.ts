import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';
import {
  advanceTimersByTime,
  rejectionOf,
  silentLogger,
} from '@fokink/mud-test-support';
import { IpcExecutor } from '../../../src/portal/executor/ipc-executor.ts';
import { isServerSwitchError } from '../../../src/portal/executor/switch-failure.ts';
import {
  failureOf,
  flushMicrotasks,
  flushUntil,
  harness,
  preparedMessage,
  request,
  requestIds,
  requestMessages,
  serverAt,
  started,
  successMessage,
} from '../../support/ipc-executor.ts';
import { messagesTo, SWITCH_FAILED } from '../../support/version-switch.ts';

describe('executor handshake and switch barriers', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test.each(['start', 'switchTo'])(
    '%s ignores prepared queued before hello',
    async (path) => {
      const h = harness({ readyOnActivate: true });
      const spawn = () => {
        const handle = h.makeServer({ silentOnHello: true });
        serverAt(h, h.servers.length - 1).send(preparedMessage());
        return handle;
      };
      const executor =
        path === 'start'
          ? new IpcExecutor({ spawn, timeoutMs: 1000, logger: silentLogger() })
          : h.executor;
      if (path === 'switchTo') await executor.start(h.receive);
      const operation =
        path === 'start'
          ? executor.start(h.receive)
          : executor.switchTo({ spawn });
      const candidate = serverAt(h, h.servers.length - 1);
      await flushMicrotasks();
      expect(messagesTo(candidate)).toEqual(['hello']);
      if (path === 'switchTo')
        expect(messagesTo(serverAt(h, 0))).not.toContain('shutdown');
      candidate.send(preparedMessage());
      await operation;
      expect(messagesTo(candidate)).toEqual(['hello', 'activate', 'grant']);
      await executor.close();
    },
  );

  test('close from the spawn getter aborts before starting a candidate', async () => {
    const h = harness();
    const old = await started(h);
    let closing: Promise<void> | undefined;
    const failure = rejectionOf(
      h.executor.switchTo({
        get spawn() {
          closing = h.executor.close();
          return () => h.makeServer({ readyOnActivate: true });
        },
      }),
    );
    expect(closing).toBeDefined();
    expect(h.executor.health()).toEqual({ state: 'closed', ready: false });
    await closing;
    expect(await failure).toMatchObject({
      details: {
        stage: 'preparing',
        closeAborted: true,
        promoted: false,
        previousServing: false,
        rolledBack: false,
      },
    });
    expect(h.executor.health()).toEqual({ state: 'closed', ready: false });
    expect(h.servers).toHaveLength(1);
    expect(messagesTo(old)).toContain('shutdown');
    expect(old.handle.lastExit()).toMatchObject({ observed: true, code: 0 });
  });

  test('a throwing spawn getter releases the switch for a retry', async () => {
    const h = harness();
    await started(h);
    const error = await rejectionOf(
      h.executor.switchTo({
        get spawn(): never {
          throw new Error('factory unavailable');
        },
      }),
    );
    expect(error).toMatchObject({
      details: {
        stage: 'preparing',
        previousServing: true,
        closeAborted: false,
      },
    });
    expect(h.servers).toHaveLength(1);
    await h.executor.switchTo({
      spawn: () => h.makeServer({ readyOnActivate: true }),
    });
    await h.executor.close();
  });

  test('a spawn getter failure reads the message once and keeps serving after a timed-out retry', async () => {
    const h = harness({ closeChannelOnExit: true, startTimeoutMs: 50 });
    const old = await started(h);
    let messageReads = 0;
    const failure = Object.defineProperty(new Error(), 'message', {
      get() {
        messageReads += 1;
        if (messageReads === 2) old.crash();
        return 'factory unavailable';
      },
    });
    const error = await rejectionOf(
      h.executor.switchTo({
        get spawn(): never {
          throw failure;
        },
      }),
    );
    // Retry before any scheduled crash recovery can run.
    const retry = rejectionOf(
      h.executor.switchTo({
        spawn: () => h.makeServer({ silentOnHello: true }),
      }),
    );
    await advanceTimersByTime(50);
    const timeout = await retry;
    expect(timeout.message).toMatch(/did not prepare/);
    expect(timeout).toMatchObject({
      details: { stage: 'preparing', previousServing: true },
    });
    expect(error.message).toContain('factory unavailable');
    expect(messageReads).toBe(1);
    expect(h.executor.health()).toEqual({ state: 'ready', ready: true });

    const outcome = h.executor.execute(request({ requestId: 'after' }));
    expect(requestIds(old)).toEqual(['after']);
    old.send(successMessage('after', 1, 'still-old'));
    expect(await outcome).toEqual({ ok: true, result: 'still-old' });
    await h.executor.close();
  });

  test.each(['crash', 'disconnect', 'close', 'abort'])(
    'a failure warning cannot overwrite %s or deliver to the lost generation',
    async (action) => {
      const stop = new AbortController();
      let duringWarning: ReturnType<IpcExecutor['execute']> | undefined;
      const h = harness({
        readyOnActivate: true,
        maxReplays: 0,
        logger: {
          ...silentLogger(),
          warn(_, message) {
            if (message !== SWITCH_FAILED) return;
            duringWarning = h.executor.execute(
              request({ requestId: 'queued' }),
            );
            if (action === 'close') void h.executor.close();
            else if (action === 'abort') stop.abort();
            else if (action === 'disconnect') serverAt(h, 0).closeChannel();
            else serverAt(h, 0).crash();
          },
        },
      });
      await h.executor.start(h.receive, stop.signal);
      const old = serverAt(h, 0);
      const failure = await rejectionOf(
        h.executor.switchTo({
          spawn() {
            throw new Error('factory unavailable');
          },
        }),
      );
      const stopping = action === 'close' || action === 'abort';
      expect(requestIds(old)).toEqual([]);
      expect(h.executor.health().ready).toBe(false);
      expect(failure).toMatchObject({
        message: expect.stringContaining('factory unavailable'),
        details: {
          previousServing: false,
          rolledBack: !stopping,
          closeAborted: stopping,
        },
      });
      const after = h.executor.execute(request({ requestId: 'after' }));
      if (!duringWarning) throw new Error('missing failure warning');
      if (stopping) {
        expect(failureOf(await after).code).toBe('FRAMEWORK_SHUTDOWN');
        await h.executor.close();
        expect(await duringWarning).toMatchObject({
          ok: false,
          error: { code: 'FRAMEWORK_SHUTDOWN' },
        });
        expect(h.executor.health()).toEqual({ state: 'closed', ready: false });
        expect(h.servers).toHaveLength(1);
        return;
      }
      const overlap = await rejectionOf(
        h.executor.switchTo({ spawn: () => h.makeServer() }),
      );
      expect(overlap.message).toMatch(/cannot switch while starting/);
      await advanceTimersByTime(1);
      expect(h.servers).toHaveLength(2);
      const recovered = serverAt(h, 1);
      expect(requestMessages(recovered)).toMatchObject([
        { requestId: 'queued', replayCount: 0 },
        { requestId: 'after', replayCount: 0 },
      ]);
      recovered.send(successMessage('queued', 1, 'first'));
      recovered.send(successMessage('after', 2, 'second'));
      expect(await Promise.all([duringWarning, after])).toEqual([
        { ok: true, result: 'first' },
        { ok: true, result: 'second' },
      ]);
      await h.executor.close();
    },
  );

  test('a failed rollback spawn cannot reopen admission after its logger closes', async () => {
    const h = harness({ readyOnActivate: true });
    const spawn = vi.fn(() => {
      if (h.servers.length > 0) throw new Error('rollback unavailable');
      return h.makeServer();
    });
    let stateAfterLaunch: string | undefined;
    const executor = new IpcExecutor({
      spawn,
      timeoutMs: 5000,
      logger: {
        ...silentLogger(),
        warn(_, message) {
          if (message === SWITCH_FAILED) serverAt(h, 0).crash();
        },
        error(_, message) {
          if (message !== 'server spawn failed') return;
          // Sample after launch unwinds but before close resumes from its first await.
          queueMicrotask(() => {
            stateAfterLaunch = executor.health().state;
          });
          void executor.close();
        },
      },
    });
    await executor.start(h.receive);
    await rejectionOf(executor.switchTo({ spawn }));
    await advanceTimersByTime(1);
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(stateAfterLaunch).toBe('closed');
    expect(failureOf(await executor.execute(request())).code).toBe(
      'FRAMEWORK_SHUTDOWN',
    );
    await executor.close();
    expect(executor.health().state).toBe('closed');
  });

  test('close from the retirement log prevents candidate activation', async () => {
    let closing: Promise<void> | undefined;
    const h = harness({
      logger: {
        ...silentLogger(),
        info(_, message) {
          if (message === 'previous server retired')
            closing = h.executor.close();
        },
      },
    });
    await started(h);
    const error = await rejectionOf(
      h.executor.switchTo({
        spawn: () => h.makeServer({ readyOnActivate: true }),
      }),
    );
    expect(closing).toBeDefined();
    await closing;
    expect(messagesTo(serverAt(h, 1))).not.toContain('activate');
    expect(error).toMatchObject({
      details: { closeAborted: true, rolledBack: false },
    });
  });

  test('close taking over after link loss is distinct from the first failure', async () => {
    const h = harness();
    const old = await started(h);
    const failure = rejectionOf(
      h.executor.switchTo({
        spawn: () => h.makeServer({ silentOnHello: true }),
      }),
    );
    old.closeChannel();
    await h.executor.close();
    expect(await failure).toMatchObject({
      details: {
        closeAborted: true,
        rolledBack: false,
        previousServing: false,
      },
    });
    expect(h.servers).toHaveLength(2);
  });

  test('time spent awaiting candidate ready cannot reset the restart streak of a retired process', async () => {
    const h = harness({
      stableResetMs: 90,
      restartBackoffMs: 50,
      startTimeoutMs: 500,
      readyOnActivate: true,
    });
    await h.executor.start(h.receive);
    serverAt(h, 0).crash();
    await advanceTimersByTime(1);
    expect(h.executor.health().ready).toBe(true);
    const failure = rejectionOf(
      h.executor.switchTo({
        spawn: () => h.makeServer({ readyOnActivate: false }),
      }),
    );
    const candidate = serverAt(h, 2);
    await flushUntil(() => messagesTo(candidate).includes('activate'));
    await advanceTimersByTime(100);
    candidate.crash();
    expect(await failure).toMatchObject({ details: { rolledBack: true } });
    await advanceTimersByTime(49);
    expect(h.servers).toHaveLength(3);
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(4);
    await h.executor.close();
  });

  test.each(['accessor', 'iterator'])(
    'a throwing stderrTail %s cannot prevent settlement, rollback or close',
    async (fault) => {
      const h = harness({ readyOnActivate: true });
      await h.executor.start(h.receive);
      const failure = rejectionOf(
        h.executor.switchTo({
          spawn: () => ({
            ...h.makeServer({ readyOnActivate: false }),
            stderrTail() {
              if (fault === 'accessor') throw new Error('tail unavailable');
              return Object.assign(['partial'], {
                [Symbol.iterator](): never {
                  throw new Error('tail copy failed');
                },
              });
            },
          }),
        }),
      );
      const candidate = serverAt(h, 1);
      await flushUntil(() => messagesTo(candidate).includes('activate'));
      candidate.crash();
      await advanceTimersByTime(1);
      expect(Bun.peek.status(failure)).toBe('fulfilled');
      const error = await failure;
      expect(error).toMatchObject({
        details: { rolledBack: true, stage: 'activating' },
      });
      expect(
        isServerSwitchError(error) && error.details.stderrTail,
      ).toBeUndefined();
      expect(h.executor.health().ready).toBe(true);
      await h.executor.close();
    },
  );

  test('close takes ownership even when a failing diagnostic re-enters during settlement', async () => {
    const h = harness({ readyOnActivate: true });
    await h.executor.start(h.receive);
    let closing: Promise<void> | undefined;
    const failure = rejectionOf(
      h.executor.switchTo({
        spawn: () => ({
          ...h.makeServer({ readyOnActivate: false }),
          stderrTail() {
            closing = h.executor.close();
            throw new Error('no tail');
          },
        }),
      }),
    );
    const candidate = serverAt(h, 1);
    await flushUntil(() => messagesTo(candidate).includes('activate'));
    candidate.crash();
    const error = await failure;
    expect(closing).toBeDefined();
    await closing;
    expect(error).toMatchObject({
      details: {
        closeAborted: true,
        rolledBack: false,
        previousServing: false,
      },
    });
    expect(h.servers).toHaveLength(2);
  });

  test('a name alone cannot establish a structured switch failure', () => {
    const valid = {
      stage: 'preparing',
      previousServing: true,
      rolledBack: false,
      promoted: false,
      closeAborted: false,
      pendingExits: 1,
    };
    const sparseTail: string[] = [];
    sparseTail.length = 1;
    for (const details of [
      null,
      {},
      { ...valid, stage: 'unknown' },
      { ...valid, promoted: 0 },
      { ...valid, previousServing: null },
      { ...valid, rolledBack: 1 },
      { ...valid, closeAborted: 'yes' },
      { ...valid, pendingExits: -1 },
      { ...valid, pendingExits: 0.5 },
      { ...valid, stderrTail: [1] },
      { ...valid, stderrTail: sparseTail },
    ]) {
      expect(
        isServerSwitchError(
          Object.assign(new Error('other'), {
            name: 'ServerSwitchError',
            details,
          }),
        ),
      ).toBe(false);
    }
  });
});
