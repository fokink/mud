import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';

import { advanceTimersByTime, rejectionOf } from 'mud-framework-test-support';

import type { StartupContext } from '../../src/server/extension.ts';
import type { StartupAbortTrigger } from '../../src/server/server-startup.ts';
import { ServerStartupAbortedError } from '../../src/server/server-startup.ts';
import type { StorageBackend } from '../../src/storage/types.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { flushMicrotasks, flushUntil } from '../support/ipc-executor.ts';
import type { ActivationHarnessOptions } from '../support/server-process.activation.ts';
import {
  activate,
  activationHarness,
  hello,
  types,
} from '../support/server-process.activation.ts';
import {
  refusingExtension,
  startupFailure,
} from '../support/server-process.ts';

const BUDGET_MS = 20;
const PARENT_POLL_MS = 5;
/** A budget a cooperative creation must not come near. */
const LONG_BUDGET_MS = 1000;

const TRIGGERS: readonly StartupAbortTrigger[] = [
  'shutdown',
  'channel-closed',
  'parent-gone',
];

type Harness = ReturnType<typeof activationHarness>;

interface Stopper {
  readonly options: ActivationHarnessOptions;
  /**
   * Issues the stop and resolves with what `observe` returned once the turn
   * that handled the stop was over, before the close flow resumed from any
   * `await`.
   */
  readonly stop: (h: Harness, observe: () => unknown) => Promise<unknown>;
  /** How `runServerProcess` settles after this stop. */
  readonly settled: (h: Harness) => Promise<unknown>;
}

/** Each stop, issued the way Portal or the OS issues it. */
const STOPPERS: Record<StartupAbortTrigger, (budgetMs: number) => Stopper> = {
  shutdown: (budgetMs) => ({
    options: {},
    stop: (h, observe) => {
      h.portal.send({ type: 'shutdown', timeoutMs: budgetMs });
      return Promise.resolve(observe());
    },
    settled: (h) => h.done,
  }),
  'channel-closed': (budgetMs) => ({
    options: { abortTimeoutMs: budgetMs },
    stop: (h, observe) => {
      h.portal.close('portal gone');
      return Promise.resolve(observe());
    },
    settled: (h) => rejectionOf(h.done),
  }),
  'parent-gone': (budgetMs) => {
    let gone = false;
    let observe: (() => unknown) | undefined;
    const observed = Promise.withResolvers<unknown>();
    return {
      options: {
        abortTimeoutMs: budgetMs,
        parentCheckIntervalMs: PARENT_POLL_MS,
        readParentPid: () => {
          if (!gone) {
            return 1000;
          }
          // The watch reacts inside the poll that reads the new parent; a
          // microtask queued here runs once that poll is over.
          queueMicrotask(() => {
            observed.resolve(observe?.());
          });
          return 2000;
        },
      },
      stop: (_h, given) => {
        observe = given;
        gone = true;
        vi.advanceTimersByTime(PARENT_POLL_MS);
        return observed.promise;
      },
      settled: (h) => rejectionOf(h.done),
    };
  },
};

function stopper(trigger: StartupAbortTrigger, budgetMs = BUDGET_MS): Stopper {
  return STOPPERS[trigger](budgetMs);
}

/** A creation that ends only by rejecting with its signal's reason. */
function creationUntilAborted(signal: AbortSignal): Promise<StorageBackend> {
  const creation = Promise.withResolvers<StorageBackend>();
  signal.addEventListener(
    'abort',
    () => {
      creation.reject(signal.reason);
    },
    { once: true },
  );
  return creation.promise;
}

/** Counts close calls on an in-memory backend. */
function countedBackend() {
  const inner = new MemoryStorageBackend();
  const closed = Promise.withResolvers<void>();
  let closes = 0;
  const backend: StorageBackend = {
    capabilities: () => inner.capabilities(),
    transaction: (fn) => inner.transaction(fn),
    close: async () => {
      closes += 1;
      await inner.close();
      closed.resolve();
    },
  };
  return { backend, closes: () => closes, closed: closed.promise };
}

function codes(h: Harness, code: string): Record<string, unknown>[] {
  return h.logs().filter((line) => line.code === code);
}

/**
 * Observes `done` from the start, so a test that fails before waiting on it
 * does not leave an unhandled rejection that fails the next test.
 */
function harness(options: ActivationHarnessOptions): Harness {
  const h = activationHarness(options);
  void h.done.catch(() => undefined);
  return h;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the startup signal during the start', () => {
  test.each(TRIGGERS)(
    'a %s aborts the signal createBackend got, in the turn it stops the start',
    async (trigger) => {
      const stop = stopper(trigger);
      let context: StartupContext | undefined;
      const creating = Promise.withResolvers<StorageBackend>();
      const h = harness({
        ...stop.options,
        createBackend: (given) => {
          context = given;
          return creating.promise;
        },
      });
      hello(h);
      activate(h);
      await flushMicrotasks();
      expect(context?.signal.aborted).toBe(false);

      const done = stop.settled(h);
      const abortedInTurn = await stop.stop(h, () => context?.signal.aborted);

      expect(abortedInTurn).toBe(true);
      const reason: unknown = context?.signal.reason;
      expect(reason).toBeInstanceOf(ServerStartupAbortedError);
      expect(reason).toMatchObject({
        code: 'SERVER_STARTUP_ABORTED',
        trigger,
      });
      await flushMicrotasks();
      vi.advanceTimersByTime(BUDGET_MS);
      await done;
      creating.resolve(new MemoryStorageBackend());
      await flushMicrotasks();
    },
  );

  test.each(TRIGGERS)(
    'a %s aborts the signal a pending register got, the one createBackend got',
    async (trigger) => {
      const stop = stopper(trigger);
      let backendContext: StartupContext | undefined;
      let registerContext: StartupContext | undefined;
      const h = harness({
        ...stop.options,
        createBackend: (given) => {
          backendContext = given;
          return Promise.resolve(new MemoryStorageBackend());
        },
        extensions: [
          {
            name: 'stalled',
            register: (_registrar, given) => {
              registerContext = given;
              return Promise.withResolvers<void>().promise;
            },
          },
        ],
      });
      hello(h);
      activate(h);
      await flushUntil(() => registerContext !== undefined);
      expect(registerContext?.signal.aborted).toBe(false);
      expect(registerContext?.signal).toBe(backendContext?.signal);

      const abortedInTurn = await stop.stop(
        h,
        () => registerContext?.signal.aborted,
      );

      expect(abortedInTurn).toBe(true);
      expect(registerContext?.signal.reason).toMatchObject({
        code: 'SERVER_STARTUP_ABORTED',
        trigger,
      });
      await stop.settled(h);
    },
  );

  test('keeps the first shutdown reason when the channel closes in the same turn', async () => {
    let context: StartupContext | undefined;
    const h = harness({
      extensions: [
        {
          name: 'stalled',
          register: (_registrar, given) => {
            context = given;
            return Promise.withResolvers<void>().promise;
          },
        },
      ],
    });
    hello(h);
    activate(h);
    await flushUntil(() => context !== undefined);
    expect(context?.signal.aborted).toBe(false);

    h.portal.send({ type: 'shutdown', timeoutMs: BUDGET_MS });
    expect(context?.signal.aborted).toBe(true);
    const reason: unknown = context?.signal.reason;
    expect(reason).toBeInstanceOf(ServerStartupAbortedError);
    h.portal.close('portal gone after shutdown');

    expect(context?.signal.reason).toBe(reason);
    expect(context?.signal.reason).toMatchObject({
      code: 'SERVER_STARTUP_ABORTED',
      trigger: 'shutdown',
    });
    expect(codes(h, 'IPC_CHANNEL_CLOSED')).toEqual([]);
    await h.done;
  });

  test('aborts the startup signal before closing the backend', async () => {
    let context: StartupContext | undefined;
    const abortedAtClose: boolean[] = [];
    const inner = new MemoryStorageBackend();
    const h = harness({
      createBackend: ({ signal }) =>
        Promise.resolve({
          capabilities: () => inner.capabilities(),
          transaction: (fn) => inner.transaction(fn),
          close: () => {
            abortedAtClose.push(signal.aborted);
            return inner.close();
          },
        }),
      extensions: [
        {
          name: 'stalled',
          register: (_registrar, given) => {
            context = given;
            return Promise.withResolvers<void>().promise;
          },
        },
      ],
    });
    hello(h);
    activate(h);
    await flushUntil(() => context !== undefined);
    expect(context?.signal.aborted).toBe(false);
    expect(abortedAtClose).toEqual([]);

    h.portal.send({ type: 'shutdown', timeoutMs: BUDGET_MS });

    expect(context?.signal.aborted).toBe(true);
    expect(abortedAtClose).toEqual([true]);
    await h.done;
  });

  test.each(TRIGGERS)(
    'a createBackend that rejects on abort lets a %s end long before its budget',
    async (trigger) => {
      const stop = stopper(trigger, LONG_BUDGET_MS);
      let context: StartupContext | undefined;
      const h = harness({
        ...stop.options,
        createBackend: (given) => {
          context = given;
          return creationUntilAborted(given.signal);
        },
      });
      hello(h);
      activate(h);
      await flushUntil(() => context !== undefined);
      expect(context?.signal.aborted).toBe(false);

      await stop.stop(h, () => undefined);
      await stop.settled(h);

      // The creation settled inside the budget: nothing overran, and the
      // rejection it ended with is the stop's, not a failed start.
      expect(codes(h, 'STORAGE_CREATE_TIMEOUT')).toEqual([]);
      expect(codes(h, 'SERVER_STARTUP_FAILED')).toEqual([]);
    },
  );

  test.each(TRIGGERS)(
    'a createBackend that ignores the abort still lets a %s end within its budget',
    async (trigger) => {
      const stop = stopper(trigger);
      let context: StartupContext | undefined;
      const entered = Promise.withResolvers<void>();
      const creating = Promise.withResolvers<StorageBackend>();
      const storage = countedBackend();
      const h = harness({
        ...stop.options,
        createBackend: (given) => {
          context = given;
          entered.resolve();
          return creating.promise;
        },
      });
      hello(h);
      activate(h);
      await entered.promise;
      let settled = false;
      const done = stop.settled(h).then((result) => {
        settled = true;
        return result;
      });

      expect(await stop.stop(h, () => context?.signal.aborted)).toBe(true);
      await advanceTimersByTime(BUDGET_MS - 1);
      expect(settled).toBe(false);
      expect(codes(h, 'STORAGE_CREATE_TIMEOUT')).toEqual([]);

      vi.advanceTimersByTime(1);
      await flushMicrotasks();
      expect(settled).toBe(true);
      await done;
      expect(context?.signal.aborted).toBe(true);
      expect(codes(h, 'STORAGE_CREATE_TIMEOUT')).toEqual([
        expect.objectContaining({ timeoutMs: BUDGET_MS }),
      ]);
      expect(storage.closes()).toBe(0);
      creating.resolve(storage.backend);
      await storage.closed;
      expect(storage.closes()).toBe(1);
    },
  );
});

describe('the startup signal once the start is over', () => {
  test.each(TRIGGERS)(
    'stays unaborted through ready and a %s that stops the running Server',
    async (trigger) => {
      const stop = stopper(trigger);
      let backendContext: StartupContext | undefined;
      let registerContext: StartupContext | undefined;
      const ready = Promise.withResolvers<void>();
      const h = harness({
        ...stop.options,
        createBackend: (given) => {
          backendContext = given;
          return Promise.resolve(new MemoryStorageBackend());
        },
        extensions: [
          {
            name: 'echo',
            register: (_registrar, given) => {
              registerContext = given;
            },
          },
        ],
        respond: (message) => {
          if (message.type === 'ready') {
            ready.resolve();
          }
        },
      });
      hello(h);
      activate(h);
      await ready.promise;
      expect(backendContext?.signal.aborted).toBe(false);
      expect(registerContext?.signal.aborted).toBe(false);

      await stop.stop(h, () => undefined);
      await stop.settled(h);

      // The runtime close is the drain's and `backend.close()`'s: a signal
      // aborted here would reach whatever the hooks tied to it mid-drain.
      expect(backendContext?.signal.aborted).toBe(false);
      expect(registerContext?.signal.aborted).toBe(false);
      expect(types(h)).toContain('ready');
    },
  );

  test('stays unaborted when the start fails', async () => {
    let backendContext: StartupContext | undefined;
    const h = harness({
      createBackend: (given) => {
        backendContext = given;
        return Promise.resolve(new MemoryStorageBackend());
      },
      extensions: [refusingExtension()],
      abortTimeoutMs: BUDGET_MS,
    });
    hello(h);
    activate(h);

    const error = await startupFailure(h.done);

    expect(error.reason).toContain('extension refused');
    // Hooks run one at a time, so none is left running to stop.
    expect(backendContext?.signal.aborted).toBe(false);
  });
});
