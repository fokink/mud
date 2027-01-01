import { afterEach, describe, expect, spyOn, test, vi } from 'bun:test';

import {
  withDeadline,
  advanceTimersByTime,
  rejectionOf,
} from '@fokink/mud-test-support';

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
import {
  BUDGET_MS,
  SETTLE_WITHIN_MS,
  countedBackend,
  stalledExtension,
  stopAsTheStartReturns,
} from './server-process.activation.stop.fixture.ts';

describe('stop requests while the start is running', () => {
  afterEach(() => vi.useRealTimers());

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
});
