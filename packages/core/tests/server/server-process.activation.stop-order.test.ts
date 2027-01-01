import { afterEach, describe, expect, test, vi } from 'bun:test';

import {
  withDeadline,
  advanceTimersByTime,
  rejectionOf,
} from '@fokink/mud-test-support';

import type { IpcChannel } from '../../src/ipc/channel.ts';
import type { ExtensionRegistrar } from '../../src/server/extension.ts';
import { ServerChannelClosedError } from '../../src/server/server-process.ts';
import type { StorageBackend } from '../../src/storage/types.ts';
import { flushMicrotasks } from '../support/ipc-executor.ts';
import {
  activate,
  activationHarness,
  hello,
  types,
} from '../support/server-process.activation.ts';
import {
  BUDGET_MS,
  SETTLE_WITHIN_MS,
  countedBackend,
  stalledExtension,
  stopAsTheStartReturns,
} from './server-process.activation.stop.fixture.ts';

/** What a stalled `register` that resumes would do: add one more handler. */
function registerLate(registrar: ExtensionRegistrar): void {
  registrar.register('late', (_ctx, payload) => Promise.resolve(payload), {
    access: 'public',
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
