import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';
import { isPromise } from 'node:util/types';
import {
  advanceTimersByTime,
  nextTurn,
  rejectionOf,
  silentLogger,
} from '@fokink/mud-test-support';
import { IpcExecutor } from '../../../src/portal/executor/ipc-executor.ts';
import { isServerSwitchError } from '../../../src/portal/executor/switch-failure.ts';
import {
  flushMicrotasks,
  flushUntil,
  failureOf,
  harness,
  preparedMessage,
  readyMessage,
  request,
  requestIds,
  requestMessages,
  serverAt,
  started,
  successMessage,
} from '../../support/ipc-executor.ts';
import { messagesTo } from '../../support/version-switch.ts';

const DRAIN_MS = 40;

function recoveryHarness(
  exit: 'native' | 'forwarded' | 'delayed' | 'draining',
  maxReplays?: number,
) {
  const h = harness({ readyOnActivate: true, maxReplays });
  if (exit === 'native') return h;
  const executor = new IpcExecutor({
    timeoutMs: 1000,
    maxReplays,
    logger: silentLogger(),
    spawn() {
      const handle = h.makeServer(
        exit === 'draining' && h.servers.length === 0
          ? {
              closeChannelOnExit: false,
              stderrTail: ['tail'],
              stderrDrainMs: DRAIN_MS,
            }
          : {},
      );
      handle.exited = new Proxy(handle.exited, {
        get(target, key): unknown {
          if (key !== 'then') return Reflect.get(target, key);
          if (exit !== 'delayed') return target.then.bind(target);
          // Forward callbacks immediately; only the returned chain waits a turn.
          const then: typeof target.then = (ok, err) =>
            target.then(ok, err).finally(nextTurn);
          return then;
        },
      });
      return handle;
    },
  });
  return { ...h, executor };
}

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

  test('a failure warning cannot overwrite crash recovery', async () => {
    let old: ReturnType<typeof serverAt> | undefined;
    let duringRecovery: Promise<unknown> | undefined;
    const h = harness({
      readyOnActivate: true,
      restartBackoffMs: 100,
      logger: {
        ...silentLogger(),
        warn(_, message) {
          if (
            message ===
            'server switch failed; the previous server keeps serving'
          ) {
            duringRecovery = h.executor.execute(
              request({ requestId: 'during-recovery' }),
            );
            old?.crash();
          }
        },
      },
    });
    old = await started(h);

    const error = await rejectionOf(
      h.executor.switchTo({
        spawn: () => {
          throw new Error('factory unavailable');
        },
      }),
    );
    expect(error.message).toContain('factory unavailable');
    expect(requestIds(old)).not.toContain('during-recovery');

    const overlapping = await rejectionOf(
      h.executor.switchTo({
        spawn: () => {
          throw new Error('unexpected overlapping switch');
        },
      }),
    );
    expect(overlapping.message).toMatch(
      /cannot switch while (switching|starting)/,
    );

    await advanceTimersByTime(100);
    const recovered = serverAt(h, 1);
    recovered.send(readyMessage());
    await flushMicrotasks();
    expect(requestIds(recovered)).toEqual(['during-recovery']);
    recovered.send(successMessage('during-recovery', 1, 'recovered'));
    expect(await duringRecovery).toEqual({ ok: true, result: 'recovered' });
    const outcome = h.executor.execute(request({ requestId: 'after' }));
    expect(requestIds(recovered)).toEqual(['during-recovery', 'after']);
    recovered.send(successMessage('after', 2, 'recovered'));
    expect(await outcome).toEqual({ ok: true, result: 'recovered' });
    await h.executor.close();
  });

  test.each([true, false])(
    'a lastExit close re-entry cannot restore readiness or deliver requests (closeChannelOnExit=%s)',
    async (closeChannelOnExit) => {
      const h = harness({
        readyOnActivate: true,
        holdRequests: true,
        closeChannelOnExit,
      });
      const old = await started(h);
      const originalLastExit = old.handle.lastExit.bind(old.handle);
      let closing: Promise<void> | undefined;
      let reads = 0;
      Object.defineProperty(old.handle, 'lastExit', {
        configurable: true,
        value: () => {
          reads += 1;
          if (reads === 1) closing = h.executor.close();
          return originalLastExit();
        },
      });

      const failure = rejectionOf(
        h.executor.switchTo({
          spawn: () => {
            throw new Error('factory unavailable');
          },
        }),
      );
      const duringClose = h.executor.execute(
        request({ requestId: 'during-close' }),
      );
      await failure;
      expect(reads).toBe(1);
      expect(closing).toBeDefined();
      expect(failureOf(await duringClose)).toMatchObject({
        code: 'FRAMEWORK_SHUTDOWN',
      });
      await closing;
      expect(h.executor.health()).toEqual({ state: 'closed', ready: false });
      expect(requestIds(old)).not.toContain('during-close');
    },
  );

  test('a throwing lastExit settles the switch, serves queued work and allows retry', async () => {
    const h = harness({ readyOnActivate: true });
    const old = await started(h);
    const originalLastExit = old.handle.lastExit.bind(old.handle);
    let reads = 0;
    Object.defineProperty(old.handle, 'lastExit', {
      configurable: true,
      value: () => {
        reads += 1;
        if (reads === 1) throw new Error('exit record unavailable');
        return originalLastExit();
      },
    });

    const switching = h.executor.switchTo({
      spawn: () => {
        throw new Error('factory unavailable');
      },
    });
    const duringSwitch = h.executor.execute(
      request({ requestId: 'during-switch' }),
    );
    const secondDuringSwitch = h.executor.execute(
      request({ requestId: 'second-during-switch' }),
    );
    const error = await rejectionOf(switching);
    await flushUntil(
      () =>
        requestIds(old).includes('during-switch') &&
        requestIds(old).includes('second-during-switch'),
    );
    old.send(successMessage('during-switch', 1, 'still-old'));
    old.send(successMessage('second-during-switch', 2, 'still-old'));
    expect(await duringSwitch).toEqual({
      ok: true,
      result: 'still-old',
    });
    expect(await secondDuringSwitch).toEqual({
      ok: true,
      result: 'still-old',
    });
    expect(reads).toBe(1);
    expect(error.message).toContain('factory unavailable');
    expect(h.executor.health()).toEqual({ state: 'ready', ready: true });

    await h.executor.switchTo({
      spawn: () => h.makeServer({ readyOnActivate: true }),
    });
    await h.executor.close();
  });

  test.each([
    { exit: 'native', budget: 'zero' },
    { exit: 'native', budget: 'default' },
    { exit: 'forwarded', budget: 'zero' },
    { exit: 'forwarded', budget: 'default' },
    { exit: 'delayed', budget: 'zero' },
    { exit: 'delayed', budget: 'default' },
    { exit: 'draining', budget: 'zero' },
    { exit: 'draining', budget: 'default' },
  ] as const)(
    'switch recovery cannot deliver to an exited server ($exit, $budget replay budget)',
    async ({ exit, budget }) => {
      const h = recoveryHarness(exit, budget === 'zero' ? 0 : undefined);
      const old = await started(h);
      expect(old.handle.exited).toBeInstanceOf(Promise);
      expect(isPromise(old.handle.exited)).toBe(exit === 'native');
      using lastExit = vi.spyOn(old.handle, 'lastExit');
      if (exit !== 'draining') {
        lastExit.mockImplementationOnce(() => {
          old.crash();
          throw new Error('exit record unavailable');
        });
      }

      const switching = h.executor.switchTo({
        spawn: () => {
          throw new Error('factory unavailable');
        },
      });
      const duringRecovery = h.executor.execute(
        request({ requestId: 'during-recovery' }),
      );
      // Await directly: rejectionOf adds a hop that can hide transient readiness.
      let failure: unknown;
      try {
        await switching;
      } catch (error) {
        failure = error;
      }
      const readyOnRejection = h.executor.health().ready;
      if (exit === 'draining') old.crash();
      const onRejection = h.executor.execute(
        request({ requestId: 'on-rejection' }),
      );
      const spawn = vi.fn(() => {
        throw new Error('unexpected overlapping switch');
      });
      const overlap = await rejectionOf(h.executor.switchTo({ spawn }));
      expect(failure).toMatchObject({
        message: expect.stringContaining('factory unavailable'),
      });
      expect(spawn).not.toHaveBeenCalled();
      expect(readyOnRejection).toBe(false);
      expect(overlap.message).toMatch(
        /cannot switch while (switching|starting)/,
      );
      expect(requestIds(old)).toEqual([]);

      if (exit === 'delayed') {
        expect((await old.handle.exited).observed).toBe(true);
        expect(requestIds(old)).toEqual([]);
      }
      if (exit === 'draining') {
        expect(old.handle.lastExit()?.observed).toBe(true);
        await nextTurn();
        expect(h.executor.health().ready).toBe(false);
        expect(h.servers).toHaveLength(1);
        expect(requestIds(old)).toEqual([]);
        await advanceTimersByTime(DRAIN_MS);
      }
      await advanceTimersByTime(1);
      const recovered = serverAt(h, 1);
      expect(requestIds(old)).toEqual([]);
      expect(requestMessages(recovered)).toMatchObject([
        { requestId: 'during-recovery', replayCount: 0 },
        { requestId: 'on-rejection', replayCount: 0 },
      ]);
      recovered.send(successMessage('during-recovery', 1, 'first'));
      recovered.send(successMessage('on-rejection', 2, 'second'));
      expect(await Promise.all([duringRecovery, onRejection])).toEqual([
        { ok: true, result: 'first' },
        { ok: true, result: 'second' },
      ]);
      await h.executor.switchTo({
        spawn: () => h.makeServer({ readyOnActivate: true }),
      });
      await h.executor.close();
    },
  );

  test.each(['retry', 'close'])(
    'a pending forwarded exit allows %s after a throwing lastExit',
    async (action) => {
      const h = recoveryHarness('forwarded');
      const old = await started(h);
      using lastExit = vi.spyOn(old.handle, 'lastExit');
      lastExit.mockImplementationOnce(() => {
        throw new Error('exit record unavailable');
      });
      const switching = h.executor.switchTo({
        spawn: () => {
          throw new Error('factory unavailable');
        },
      });
      const queued = h.executor.execute(request({ requestId: 'queued' }));
      await rejectionOf(switching);
      expect(requestIds(old)).toEqual([]);
      if (action === 'close') {
        await h.executor.close();
        await nextTurn();
        expect(h.executor.health()).toEqual({ state: 'closed', ready: false });
        expect(requestIds(old)).toEqual([]);
        expect(failureOf(await queued).code).toBe('FRAMEWORK_SHUTDOWN');
        return;
      }
      await nextTurn();
      expect(h.executor.health()).toEqual({ state: 'ready', ready: true });
      expect(requestIds(old)).toEqual(['queued']);
      old.send(successMessage('queued', 1, 'still-old'));
      expect(await queued).toEqual({ ok: true, result: 'still-old' });
      await h.executor.switchTo({
        spawn: () => h.makeServer({ readyOnActivate: true }),
      });
      await h.executor.close();
    },
  );

  test('close from the final forwarded exit check owns delivery even if the check throws', async () => {
    const h = recoveryHarness('forwarded');
    const old = await started(h);
    const switching = h.executor.switchTo({
      spawn: () => {
        throw new Error('factory unavailable');
      },
    });
    const queued = h.executor.execute(request({ requestId: 'queued' }));
    await rejectionOf(switching);

    let closing: Promise<void> | undefined;
    using lastExit = vi.spyOn(old.handle, 'lastExit');
    lastExit.mockImplementationOnce(() => {
      closing = h.executor.close();
      throw new Error('exit record unavailable');
    });
    await nextTurn();
    expect(closing).toBeDefined();
    expect(requestIds(old)).toEqual([]);
    await closing;
    expect(h.executor.health()).toEqual({ state: 'closed', ready: false });
    expect(failureOf(await queued).code).toBe('FRAMEWORK_SHUTDOWN');
  });

  // An `observed: false` record is not proof of death. Keep the old server
  // serving; this is the existing defensive boundary for an unconfirmed exit.
  test('an unobserved lastExit record keeps the old server serving', async () => {
    const h = harness({ readyOnActivate: true });
    const old = await started(h);
    const originalLastExit = old.handle.lastExit.bind(old.handle);
    let reads = 0;
    Object.defineProperty(old.handle, 'lastExit', {
      configurable: true,
      value: () => {
        reads += 1;
        if (reads === 1) {
          return { code: null, signal: null, observed: false };
        }
        return originalLastExit();
      },
    });

    const switching = h.executor.switchTo({
      spawn: () => {
        throw new Error('factory unavailable');
      },
    });
    const duringSwitch = h.executor.execute(
      request({ requestId: 'during-unobserved' }),
    );
    await rejectionOf(switching);
    await flushUntil(() => requestIds(old).includes('during-unobserved'));
    old.send(successMessage('during-unobserved', 1, 'still-old'));
    expect(await duringSwitch).toEqual({ ok: true, result: 'still-old' });
    expect(reads).toBe(1);
    expect(h.executor.health()).toEqual({ state: 'ready', ready: true });
    await h.executor.close();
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
