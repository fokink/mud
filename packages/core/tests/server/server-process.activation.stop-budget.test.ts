import { afterEach, describe, expect, spyOn, test, vi } from 'bun:test';

import {
  withDeadline,
  advanceTimersByTime,
  rejectionOf,
} from '@fokink/mud-test-support';

import type { IpcChannel } from '../../src/ipc/channel.ts';
import type {
  Extension,
  ExtensionRegistrar,
} from '../../src/server/extension.ts';
import { ServerChannelClosedError } from '../../src/server/server-process.ts';
import type { StorageBackend } from '../../src/storage/types.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { flushMicrotasks, flushUntil } from '../support/ipc-executor.ts';
import {
  activate,
  activationHarness,
  hello,
  types,
} from '../support/server-process.activation.ts';
import {
  fieldsOf,
  refusingExtension,
  startupFailure,
} from '../support/server-process.ts';

const BUDGET_MS = 20;
/** Far above every budget under test, so only a wait that never ends fails. */
const SETTLE_WITHIN_MS = 1000;

/**
 * Counts close calls; with `hangClose` no close ever settles, with
 * `closeError` every close rejects with it.
 */
function countedBackend(
  options: { hangClose?: boolean; closeError?: Error } = {},
) {
  const inner = new MemoryStorageBackend();
  let closes = 0;
  const backend: StorageBackend = {
    capabilities: () => inner.capabilities(),
    transaction: (fn) => inner.transaction(fn),
    async close(): Promise<void> {
      closes += 1;
      if (options.hangClose === true) {
        await Promise.withResolvers<void>().promise;
      }
      if (options.closeError !== undefined) {
        throw options.closeError;
      }
      await inner.close();
    },
  };
  return { backend, closes: () => closes };
}

/** An Extension whose `register` stays pending until `finish` is called. */
function stalledExtension() {
  const gate = Promise.withResolvers<void>();
  let registrar: ExtensionRegistrar | undefined;
  const extension: Extension = {
    name: 'stalled',
    register: (given) => {
      registrar = given;
      return gate.promise;
    },
  };
  return {
    extension,
    started: () => registrar !== undefined,
    finish: () => gate.resolve(),
    /** The registrar the pending `register` was given. */
    registrar: (): ExtensionRegistrar => {
      if (registrar === undefined) {
        throw new Error('the stalled extension was never asked to register');
      }
      return registrar;
    },
  };
}

/** What a stalled `register` that resumes would do: add one more handler. */
function registerLate(registrar: ExtensionRegistrar): void {
  registrar.register('late', (_ctx, payload) => Promise.resolve(payload), {
    access: 'public',
  });
}

/**
 * The skipped-extension warning is in the last synchronous part of `run()`.
 * Stopping in the next microtask lands after execution is attached to the
 * resources but before `startAndServe` can install the runner or send `ready`.
 */
function stopAsTheStartReturns(stop: (portal: IpcChannel) => void) {
  return activationHarness({
    createBackend: () =>
      Promise.resolve(
        new MemoryStorageBackend({ capabilities: { transactions: 'none' } }),
      ),
    extensions: [
      {
        name: 'needs-full',
        requires: { transactions: 'full' },
        register: () => undefined,
      },
    ],
    onLog: (line, portal) => {
      if (line.msg === 'no extension registered: every extension was skipped') {
        queueMicrotask(() => {
          stop(portal);
        });
      }
    },
  });
}

describe('stop requests while the start is running', () => {
  afterEach(() => vi.useRealTimers());

  test('a subscription throwing after replay aborts startup and closes a late backend', async () => {
    vi.useFakeTimers();
    const failure = new Error('subscription failed after replay');
    const storage = countedBackend();
    const creation = Promise.withResolvers<StorageBackend>();
    const stalled = stalledExtension();
    const events: string[] = [];
    const h = activationHarness({
      buffered: [{ type: 'hello' }],
      respond(message, portal) {
        if (message.type === 'prepared') portal.send({ type: 'activate' });
      },
      wrapChannel: (channel) => ({
        ...channel,
        onMessage(handler) {
          channel.onMessage(handler);
          throw failure;
        },
      }),
      abortTimeoutMs: BUDGET_MS,
      createBackend({ signal, onDispose }) {
        signal.addEventListener('abort', () => events.push('abort'));
        onDispose(() => {
          events.push('dispose');
        });
        return creation.promise;
      },
      extensions: [stalled.extension],
    });
    const rejected = rejectionOf(h.done);
    expect(events).toContain('abort');
    await advanceTimersByTime(BUDGET_MS - 1);
    expect(Bun.peek.status(h.done)).toBe('pending');
    await advanceTimersByTime(1);
    expect(await rejected).toBe(failure);
    expect(h.created()).toBe(1);
    expect(events).toEqual(['abort', 'dispose']);
    expect(
      h.logs().filter((line) => line.code === 'STORAGE_CREATE_TIMEOUT'),
    ).toHaveLength(1);
    expect(() => hello(h)).toThrow(/closed/);
    creation.resolve(storage.backend);
    await flushMicrotasks();
    expect(storage.closes()).toBe(1);
    expect(stalled.started()).toBe(false);
    expect(types(h)).toEqual(['prepared']);
  });

  test.each([
    ['shutdown', 200, 'release'],
    ['disconnect', BUDGET_MS, 'release'],
    ['shutdown', 200, 'timeout'],
    ['disconnect', BUDGET_MS, 'timeout'],
  ] as const)(
    'a subscription throwing after replay and %s waits for the original %dms stop until %s',
    async (stop, budget, until) => {
      vi.useFakeTimers();
      const failure = new Error('subscription failed after stop');
      const elapsedBeforeThrow = 5;
      const storage = countedBackend();
      const release = Promise.withResolvers<void>();
      const events: string[] = [];
      let portal: IpcChannel;
      const h = activationHarness({
        buffered: [{ type: 'hello' }],
        respond(message, sender) {
          if (message.type === 'prepared') {
            portal = sender;
            portal.send({ type: 'activate' });
          }
        },
        wrapChannel: (channel) => ({
          ...channel,
          onMessage(handler) {
            channel.onMessage(handler);
            if (stop === 'shutdown') {
              portal.send({ type: 'shutdown', timeoutMs: budget });
            } else {
              portal.close('portal gone');
            }
            // Part of the original budget has elapsed before begin fails.
            vi.advanceTimersByTime(elapsedBeforeThrow);
            throw failure;
          },
        }),
        abortTimeoutMs: BUDGET_MS,
        createBackend({ signal, onDispose }) {
          signal.addEventListener('abort', () => events.push('abort'));
          onDispose(async () => {
            events.push('dispose');
            await release.promise;
          });
          return Promise.resolve(storage.backend);
        },
      });
      // Observe the close at rejection, not after later cleanup microtasks.
      const rejected = h.done.catch((error: unknown) => ({
        error,
        closes: storage.closes(),
        messages: types(h),
      }));
      await advanceTimersByTime(budget - elapsedBeforeThrow - 1);
      expect(events).toEqual(['abort', 'dispose']);
      expect(storage.closes()).toBe(0);
      expect(types(h)).toEqual(['prepared']);
      expect(Bun.peek.status(h.done)).toBe('pending');

      if (until === 'release') release.resolve();
      await advanceTimersByTime(until === 'timeout' ? 1 : 0);
      expect(Bun.peek.status(h.done)).toBe('rejected');
      const atRejection = await rejected;
      expect(atRejection?.error).toBe(failure);
      expect(atRejection?.closes).toBe(1);
      expect(atRejection?.messages).toEqual(
        stop === 'shutdown' ? ['prepared', 'closed'] : ['prepared'],
      );
      if (until === 'timeout') release.resolve();
      expect(
        h.logs().filter((line) => line.code === 'EXTENSION_DISPOSE_TIMEOUT'),
      ).toHaveLength(until === 'timeout' ? 1 : 0);
      expect(
        h.logs().filter((line) => line.code === 'IPC_SEND_FAILED'),
      ).toEqual([]);
    },
  );

  test('a close in the prepare log prevents sending prepared even during buffered hello replay', async () => {
    const attempted: string[] = [];
    const h = activationHarness({
      buffered: [{ type: 'hello' }],
      wrapChannel: (channel) => ({
        ...channel,
        send(message) {
          attempted.push(message.type);
          channel.send(message);
        },
      }),
      onLog(line, portal) {
        if (line.msg === 'server prepared; waiting for activation') {
          portal.close('portal gone');
        }
      },
    });

    expect(await rejectionOf(h.done)).toBeInstanceOf(ServerChannelClosedError);
    expect(attempted).toEqual([]);
    expect(h.created()).toBe(0);
    expect(h.logs().filter((line) => line.level === 'error')).toMatchObject([
      { code: 'IPC_CHANNEL_CLOSED', reason: 'portal gone' },
    ]);
  });

  test.each([
    ['activation received; starting server', 0],
    ['storage capability degraded', 1],
  ] as const)(
    'a close in the "%s" log stops before registration and leaves no open storage',
    async (message, opened) => {
      vi.useFakeTimers();
      const storage = countedBackend();
      const stalled = stalledExtension();
      const h = activationHarness({
        abortTimeoutMs: BUDGET_MS,
        createBackend: () => Promise.resolve(storage.backend),
        extensions: [stalled.extension],
        onLog(line, portal) {
          if (line.msg === message) portal.close('portal gone');
        },
      });

      const failure = rejectionOf(h.done);
      hello(h);
      activate(h);
      await advanceTimersByTime(BUDGET_MS);

      expect(Bun.peek.status(h.done)).toBe('rejected');
      expect(await failure).toBeInstanceOf(ServerChannelClosedError);
      expect(h.created()).toBe(opened);
      expect(stalled.started()).toBe(false);
      expect(storage.closes()).toBe(opened);
      expect(types(h)).toEqual(['prepared']);
      expect(h.logs().filter((line) => line.level === 'error')).toMatchObject([
        { code: 'IPC_CHANNEL_CLOSED', reason: 'portal gone' },
      ]);
    },
  );

  test('a close while reading register cannot start the hook after storage closes', async () => {
    const storage = countedBackend();
    const stalled = stalledExtension();
    const h = activationHarness({
      createBackend: () => Promise.resolve(storage.backend),
      extensions: [
        {
          name: 'stalled',
          get register() {
            h.portal.close('portal gone');
            return stalled.extension.register.bind(stalled.extension);
          },
        },
      ],
    });

    hello(h);
    activate(h);
    expect(await rejectionOf(h.done)).toBeInstanceOf(ServerChannelClosedError);
    expect(storage.closes()).toBe(1);
    expect(stalled.started()).toBe(false);
  });

  test('the startup stop budget includes the first shutdown log', async () => {
    vi.useFakeTimers();
    const storage = countedBackend();
    const h = activationHarness({
      createBackend: () => Promise.resolve(storage.backend),
      extensions: [stalledExtension().extension],
      onLog(line) {
        if (
          line.msg ===
          'shutdown requested during activation; stopping the start'
        ) {
          vi.advanceTimersByTime(BUDGET_MS);
        }
      },
    });
    hello(h);
    activate(h);
    await flushMicrotasks();
    h.portal.send({ type: 'shutdown', timeoutMs: BUDGET_MS });
    await h.done;
    expect(storage.closes()).toBe(1);
    expect(
      h.logs().filter((line) => line.code === 'STORAGE_CLOSE_TIMEOUT'),
    ).toMatchObject([{ timeoutMs: 0 }]);
  });

  test('cleanup after failed creation cannot time out a nonexistent backend close', async () => {
    vi.useFakeTimers();
    const h = activationHarness({
      abortTimeoutMs: BUDGET_MS,
      createBackend: async ({ onDispose }) => {
        onDispose(() => {
          vi.advanceTimersByTime(BUDGET_MS);
        });
        throw new Error('open failed');
      },
    });
    hello(h);
    activate(h);
    expect((await startupFailure(h.done)).reason).toContain('open failed');
    expect(
      h
        .logs()
        .filter((line) => line.level === 'error')
        .map((line) => line.code),
    ).toEqual(['SERVER_STARTUP_FAILED', 'EXTENSION_DISPOSE_TIMEOUT']);
  });

  test('storage close timeout omits the snapshot before a runner is installed', async () => {
    vi.useFakeTimers();
    const h = stopAsTheStartReturns((portal) => {
      portal.send({ type: 'shutdown', timeoutMs: BUDGET_MS });
      vi.advanceTimersByTime(BUDGET_MS);
    });
    hello(h);
    activate(h);
    await h.done;
    expect(types(h)).toEqual(['prepared', 'closed']);
    expect(
      h
        .logs()
        .filter((line) => line.code === 'STORAGE_CLOSE_TIMEOUT')
        .map(fieldsOf),
    ).toEqual([['code', 'timeoutMs']]);
  });

  test('a shutdown ends within its budget while a registration never returns', async () => {
    const storage = countedBackend();
    const stalled = stalledExtension();
    const h = activationHarness({
      createBackend: () => Promise.resolve(storage.backend),
      extensions: [stalled.extension],
    });
    hello(h);
    activate(h);
    await flushMicrotasks();
    expect(h.created()).toBe(1);

    h.portal.send({ type: 'shutdown', timeoutMs: BUDGET_MS });

    await withDeadline(
      h.done,
      SETTLE_WITHIN_MS,
      'runServerProcess did not resolve within the shutdown budget',
    );
    expect(types(h)).toEqual(['prepared', 'closed']);
    expect(storage.closes()).toBe(1);

    // A registration that returns after the stop must not reopen the barrier.
    stalled.finish();
    await flushMicrotasks();
    expect(types(h)).toEqual(['prepared', 'closed']);
    expect(storage.closes()).toBe(1);
    // Stopped, not failed: the abandoned start reports nothing of its own.
    expect(
      h.logs().filter((line) => line.code === 'SERVER_STARTUP_FAILED'),
    ).toEqual([]);
  });

  test('a closed link aborts within the abort budget while a registration never returns', async () => {
    const storage = countedBackend();
    const stalled = stalledExtension();
    const h = activationHarness({
      createBackend: () => Promise.resolve(storage.backend),
      extensions: [stalled.extension],
      abortTimeoutMs: BUDGET_MS,
    });
    hello(h);
    activate(h);
    await flushMicrotasks();

    h.portal.close('portal gone');

    const error = await withDeadline(
      rejectionOf(h.done),
      SETTLE_WITHIN_MS,
      'runServerProcess did not reject within the abort budget',
    );
    expect(error).toBeInstanceOf(ServerChannelClosedError);
    expect(error.message).toContain('portal gone');
    expect(storage.closes()).toBe(1);
    expect(types(h)).toEqual(['prepared']);
  });

  test('a lost parent aborts within the abort budget while a registration never returns', async () => {
    vi.useFakeTimers();
    let parentPid = 1000;
    const storage = countedBackend();
    const stalled = stalledExtension();
    const h = activationHarness({
      createBackend: () => Promise.resolve(storage.backend),
      extensions: [stalled.extension],
      abortTimeoutMs: BUDGET_MS,
      parentCheckIntervalMs: 5,
      readParentPid: () => parentPid,
    });
    hello(h);
    activate(h);
    await flushMicrotasks();

    parentPid = 2000;
    const failure = rejectionOf(h.done);
    vi.advanceTimersByTime(5);
    const error = await failure;
    expect(error).toBeInstanceOf(ServerChannelClosedError);
    expect(error.message).toContain('parent process is gone');
    expect(storage.closes()).toBe(1);
    expect(types(h)).toEqual(['prepared']);
    // An orphan's open link would keep its event loop alive.
    expect(() => hello(h)).toThrow(/closed/);
  });

  test('a shutdown ends within its budget when the backend close never settles', async () => {
    const storage = countedBackend({ hangClose: true });
    const stalled = stalledExtension();
    const h = activationHarness({
      createBackend: () => Promise.resolve(storage.backend),
      extensions: [stalled.extension],
    });
    hello(h);
    activate(h);
    await flushMicrotasks();

    vi.useFakeTimers();
    try {
      let settled = false;
      void h.done.then(
        () => (settled = true),
        () => (settled = true),
      );
      h.portal.send({ type: 'shutdown', timeoutMs: BUDGET_MS });
      await advanceTimersByTime(BUDGET_MS - 1);
      expect(settled).toBe(false);

      vi.advanceTimersByTime(1);
      await flushMicrotasks();
      expect(settled).toBe(true);
      await h.done;

      expect(types(h)).toEqual(['prepared', 'closed']);
      expect(storage.closes()).toBe(1);
      const timeouts = h
        .logs()
        .filter((line) => line.code === 'STORAGE_CLOSE_TIMEOUT');
      expect(timeouts).toHaveLength(1);
      expect(timeouts[0]).toMatchObject({
        level: 'error',
        timeoutMs: BUDGET_MS,
      });
      // A start accepted no request, so the line has none to name.
      expect(fieldsOf(timeouts[0])).toEqual(['code', 'timeoutMs']);
    } finally {
      vi.clearAllTimers();
    }
  });

  test('a failed start stops waiting for a backend close that never settles', async () => {
    vi.useFakeTimers();
    const storage = countedBackend({ hangClose: true });
    const h = activationHarness({
      createBackend: () => Promise.resolve(storage.backend),
      extensions: [refusingExtension()],
      abortTimeoutMs: BUDGET_MS,
    });
    hello(h);
    activate(h);

    const failure = startupFailure(h.done);
    await flushUntil(() => storage.closes() === 1);
    await advanceTimersByTime(BUDGET_MS);
    const error = await failure;
    expect(error.reason).toContain('extension refused');
    expect(storage.closes()).toBe(1);
    expect(
      h
        .logs()
        .filter((line) => line.code === 'STORAGE_CLOSE_TIMEOUT')
        .map((line) => fieldsOf(line)),
    ).toEqual([['code', 'timeoutMs']]);
    expect(types(h)).toEqual(['prepared']);
  });

  test('a shutdown during a failed start cleanup is not reported as a second shutdown', async () => {
    vi.useFakeTimers();
    const storage = countedBackend({ hangClose: true });
    const h = activationHarness({
      createBackend: () => Promise.resolve(storage.backend),
      extensions: [refusingExtension()],
      abortTimeoutMs: BUDGET_MS,
    });
    hello(h);
    activate(h);
    await flushMicrotasks();
    expect(storage.closes()).toBe(1);

    h.portal.send({ type: 'shutdown', timeoutMs: BUDGET_MS });

    const failure = startupFailure(h.done);
    await advanceTimersByTime(BUDGET_MS);
    await failure;
    expect(
      h.logs().filter((line) => line.code === 'SHUTDOWN_IN_PROGRESS'),
    ).toEqual([
      expect.objectContaining({ reason: 'the server is already stopping' }),
    ]);
  });

  test('a creation still running when the budget ends is logged apart from a close that overran', async () => {
    vi.useFakeTimers();
    const creating = Promise.withResolvers<StorageBackend>();
    const h = activationHarness({ createBackend: () => creating.promise });
    hello(h);
    activate(h);
    await flushMicrotasks();

    h.portal.send({ type: 'shutdown', timeoutMs: BUDGET_MS });
    await advanceTimersByTime(BUDGET_MS);
    await h.done;
    const pending = h
      .logs()
      .filter((line) => line.code === 'STORAGE_CREATE_TIMEOUT');
    expect(pending).toEqual([
      expect.objectContaining({ level: 'error', timeoutMs: BUDGET_MS }),
    ]);
    expect(fieldsOf(pending[0])).toEqual(['code', 'timeoutMs']);
    // No close had begun, so none can have overrun.
    expect(
      h.logs().filter((line) => line.code === 'STORAGE_CLOSE_TIMEOUT'),
    ).toEqual([]);
    creating.resolve(new MemoryStorageBackend());
  });

  test.each([
    [0, BUDGET_MS, 'creation'],
    [0, BUDGET_MS + 5, 'creation'],
    // The absolute deadline rounds up, but 30.24 - 10.24 is exactly 20.
    [10.24, 30.24, 'creation'],
    [10.24, 30.24, 'timer'],
    // Conversely, 32.05 is the deadline but 32.05 - 12.05 rounds down.
    [12.05, 32.05, 'creation'],
  ] as const)(
    'a stop at %dms and backend arrival at %dms report creation timeout and late close failure with %s first',
    async (startedAt, createdAt, first) => {
      const creating = Promise.withResolvers<StorageBackend>();
      const storage = countedBackend({
        closeError: new Error('disk detached'),
      });
      const h = activationHarness({ createBackend: () => creating.promise });
      hello(h);
      activate(h);
      await flushMicrotasks();

      vi.useFakeTimers();
      const clock = spyOn(performance, 'now').mockReturnValue(startedAt);
      try {
        h.portal.send({ type: 'shutdown', timeoutMs: BUDGET_MS });
        await flushMicrotasks();
        clock.mockReturnValue(createdAt);
        if (first === 'timer') {
          vi.advanceTimersByTime(BUDGET_MS);
          await h.done;
          expect(storage.closes()).toBe(0);
        }
        creating.resolve(storage.backend);
        await h.done;
        await flushMicrotasks();
        expect(types(h)).toEqual(['prepared', 'closed']);
        expect(storage.closes()).toBe(1);
        const errors = h.logs().filter((line) => line.level === 'error');
        expect(errors).toMatchObject([
          { code: 'STORAGE_CREATE_TIMEOUT', timeoutMs: BUDGET_MS },
          { code: 'STORAGE_LATE_CLOSE_FAILED', reason: 'disk detached' },
        ]);
        expect(errors.map(fieldsOf)).toEqual([
          ['code', 'timeoutMs'],
          ['code', 'reason'],
        ]);
      } finally {
        clock.mockRestore();
        vi.clearAllTimers();
      }
    },
  );

  test('a creation that returns within the budget leaves the close as the call that overran', async () => {
    vi.useFakeTimers();
    const creating = Promise.withResolvers<StorageBackend>();
    const storage = countedBackend({ hangClose: true });
    const h = activationHarness({ createBackend: () => creating.promise });
    hello(h);
    activate(h);
    await flushMicrotasks();

    h.portal.send({ type: 'shutdown', timeoutMs: BUDGET_MS });
    creating.resolve(storage.backend);

    await advanceTimersByTime(BUDGET_MS);
    await h.done;
    expect(storage.closes()).toBe(1);
    expect(
      h
        .logs()
        .filter((line) => line.code === 'STORAGE_CLOSE_TIMEOUT')
        .map((line) => fieldsOf(line)),
    ).toEqual([['code', 'timeoutMs']]);
    expect(
      h.logs().filter((line) => line.code === 'STORAGE_CREATE_TIMEOUT'),
    ).toEqual([]);
  });

  test('a backend created after the stop ended is still closed', async () => {
    vi.useFakeTimers();
    const creating = Promise.withResolvers<StorageBackend>();
    const storage = countedBackend();
    const registered: string[] = [];
    const h = activationHarness({
      createBackend: () => creating.promise,
      extensions: [
        {
          name: 'echo',
          register: () => {
            registered.push('echo');
          },
        },
      ],
    });
    hello(h);
    activate(h);
    await flushMicrotasks();

    h.portal.send({ type: 'shutdown', timeoutMs: BUDGET_MS });

    // The stop does not wait past its budget for a creation still running.
    await advanceTimersByTime(BUDGET_MS);
    await h.done;
    expect(types(h)).toEqual(['prepared', 'closed']);
    expect(storage.closes()).toBe(0);

    creating.resolve(storage.backend);
    await flushMicrotasks();
    expect(storage.closes()).toBe(1);
    // The abandoned start takes no further step and reports no failure.
    expect(registered).toEqual([]);
    expect(
      h.logs().filter((line) => line.code === 'SERVER_STARTUP_FAILED'),
    ).toEqual([]);
    expect(
      h.logs().filter((line) => line.code === 'STORAGE_LATE_CLOSE_FAILED'),
    ).toEqual([]);
    expect(types(h)).toEqual(['prepared', 'closed']);
  });

  test('a backend created after the stop ended is logged when its close fails', async () => {
    vi.useFakeTimers();
    const creating = Promise.withResolvers<StorageBackend>();
    const storage = countedBackend({ closeError: new Error('disk detached') });
    const h = activationHarness({ createBackend: () => creating.promise });
    hello(h);
    activate(h);
    await flushMicrotasks();
    h.portal.send({ type: 'shutdown', timeoutMs: BUDGET_MS });
    await advanceTimersByTime(BUDGET_MS);
    await h.done;

    creating.resolve(storage.backend);
    await flushMicrotasks();

    expect(storage.closes()).toBe(1);
    const failures = h
      .logs()
      .filter((line) => line.code === 'STORAGE_LATE_CLOSE_FAILED');
    expect(failures).toEqual([
      expect.objectContaining({ level: 'error', reason: 'disk detached' }),
    ]);
    expect(fieldsOf(failures[0])).toEqual(['code', 'reason']);
    // The flow already ended with STORAGE_CREATE_TIMEOUT; its own close
    // failure code would make the flow report two outcomes.
    expect(
      h.logs().filter((line) => line.code === 'STORAGE_CLOSE_FAILED'),
    ).toEqual([]);
  });

  test('a close that fails within the budget is not reported as a late one', async () => {
    const creating = Promise.withResolvers<StorageBackend>();
    const storage = countedBackend({ closeError: new Error('disk detached') });
    const h = activationHarness({ createBackend: () => creating.promise });
    hello(h);
    activate(h);
    await flushMicrotasks();
    h.portal.send({ type: 'shutdown', timeoutMs: BUDGET_MS });
    creating.resolve(storage.backend);

    await withDeadline(
      h.done,
      SETTLE_WITHIN_MS,
      'runServerProcess did not resolve within the shutdown budget',
    );
    await flushMicrotasks();

    expect(
      h.logs().filter((line) => line.code === 'STORAGE_CLOSE_FAILED'),
    ).toEqual([
      expect.objectContaining({ level: 'error', reason: 'disk detached' }),
    ]);
    expect(
      h.logs().filter((line) => line.code === 'STORAGE_LATE_CLOSE_FAILED'),
    ).toEqual([]);
  });

  test('a shutdown that lands as the start returns keeps ready from being sent', async () => {
    const h = stopAsTheStartReturns((portal) => {
      portal.send({ type: 'shutdown', timeoutMs: BUDGET_MS });
    });
    hello(h);
    activate(h);

    await withDeadline(
      h.done,
      SETTLE_WITHIN_MS,
      'runServerProcess did not resolve after the shutdown',
    );
    expect(types(h)).toEqual(['prepared', 'closed']);
  });

  test('a link that closes as the start returns keeps the start from crossing the barrier', async () => {
    const h = stopAsTheStartReturns((portal) => {
      portal.close('portal gone');
    });
    hello(h);
    activate(h);

    const error = await withDeadline(
      rejectionOf(h.done),
      SETTLE_WITHIN_MS,
      'runServerProcess did not reject after the link closed',
    );
    expect(error).toBeInstanceOf(ServerChannelClosedError);
    // A start that went on would try `ready` on the dead link and report it
    // as a failed start.
    expect(
      h.logs().filter((line) => line.code === 'SERVER_STARTUP_FAILED'),
    ).toEqual([]);
  });

  test('a shutdown releases the start in its own turn', async () => {
    const stalled = stalledExtension();
    const h = activationHarness({ extensions: [stalled.extension] });
    hello(h);
    activate(h);
    await flushMicrotasks();
    const registrar = stalled.registrar();

    h.portal.send({ type: 'shutdown', timeoutMs: BUDGET_MS });

    // Still the shutdown's turn: a start released only later would accept
    // this, allowing a handler to register while resources are being released.
    expect(() => {
      registerLate(registrar);
    }).toThrow(/closed.*stalled.*late/);
    await withDeadline(
      h.done,
      SETTLE_WITHIN_MS,
      'runServerProcess did not resolve after the shutdown',
    );
  });

  test('a closed link releases the start in its own turn', async () => {
    const stalled = stalledExtension();
    const h = activationHarness({
      extensions: [stalled.extension],
      abortTimeoutMs: BUDGET_MS,
    });
    hello(h);
    activate(h);
    await flushMicrotasks();
    const registrar = stalled.registrar();

    h.portal.close('portal gone');

    expect(() => {
      registerLate(registrar);
    }).toThrow(/closed.*stalled.*late/);
    const error = await withDeadline(
      rejectionOf(h.done),
      SETTLE_WITHIN_MS,
      'runServerProcess did not reject after the link closed',
    );
    expect(error).toBeInstanceOf(ServerChannelClosedError);
  });
});
