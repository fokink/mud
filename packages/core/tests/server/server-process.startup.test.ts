import { describe, expect, test } from 'bun:test';

import { recordingLogger, rejectionOf, tick } from '@fokink/mud-test-support';

import { ServerChannelClosedError } from '../../src/server/server-process.ts';
import { ServerStartupError } from '../../src/server/server-startup.ts';
import type { StorageBackend } from '../../src/storage/types.ts';
import { createInMemoryChannelPair } from '../fixtures/in-memory-channel.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { runServerProcessWithTestOptions } from '../support/run-server-process.ts';
import {
  answerHandshake,
  echoRegistration,
  messageTypes,
  received,
  refusingExtension,
  startServer,
  startupFailure,
} from '../support/server-process.ts';

/** Keep the caller's actual hooks and getters intact through the process entry. */
function startupLink() {
  const [portal, channel] = createInMemoryChannelPair();
  const { logger, lines } = recordingLogger();
  const messages: unknown[] = [];
  portal.onMessage((raw) => {
    messages.push(raw);
    if (answerHandshake(portal, raw)) {
      portal.send({ type: 'shutdown', timeoutMs: 1000 });
    }
  });
  return {
    portal,
    options: { channel, logger, timeoutMs: 1000, parentCheckIntervalMs: 0 },
    messages,
    errors: () =>
      lines.filter((line) => line.level === 'error').map((line) => line.fields),
  };
}

describe('runServerProcess startup', () => {
  test.each(['createBackend', 'register'] as const)(
    'reaches ready with the original receivers without inspecting %s.name',
    async (hook) => {
      const h = startupLink();
      const receivers: unknown[] = [];
      function register(this: unknown) {
        receivers.push(this);
      }
      function createBackend(this: unknown) {
        receivers.push(this);
        return new MemoryStorageBackend();
      }
      const extension = { name: 'echo', register };
      const options = { ...h.options, extensions: [extension], createBackend };
      const callback = hook === 'createBackend' ? createBackend : register;
      Object.defineProperty(callback, 'name', {
        get() {
          throw new Error('hook name unavailable');
        },
      });

      const done = runServerProcessWithTestOptions(options);
      h.portal.send({ type: 'hello' });
      await done;
      expect(receivers[0]).toBe(options);
      expect(receivers[1]).toBe(extension);
      expect(messageTypes(h.messages)).toContain('ready');
      expect(h.errors()).toEqual([]);
    },
  );

  test.each(['disconnect', 'shutdown'] as const)(
    'a createBackend getter failure wins over a subsequent same-turn %s',
    async (stop) => {
      const h = startupLink();
      const done = runServerProcessWithTestOptions({
        ...h.options,
        extensions: [],
        get createBackend(): never {
          throw new Error('factory unavailable');
        },
      });
      h.portal.send({ type: 'hello' });
      const reason =
        'storage backend could not be created: factory unavailable';
      expect(h.errors()).toEqual([{ code: 'SERVER_STARTUP_FAILED', reason }]);
      if (stop === 'disconnect') h.portal.close('portal gone');
      else h.portal.send({ type: 'shutdown', timeoutMs: 1000 });

      expect((await startupFailure(done)).reason).toBe(reason);
      expect(h.errors()).toHaveLength(1);
      expect(messageTypes(h.messages)).toEqual(['prepared']);
    },
  );

  test('a disconnect in the createBackend getter prevents calling the factory', async () => {
    const h = startupLink();
    let created = false;
    const done = runServerProcessWithTestOptions({
      ...h.options,
      extensions: [],
      get createBackend() {
        h.portal.close('portal gone');
        return () => {
          created = true;
          return new MemoryStorageBackend();
        };
      },
    });
    h.portal.send({ type: 'hello' });

    expect(await rejectionOf(done)).toBeInstanceOf(ServerChannelClosedError);
    expect(h.errors()).toEqual([
      { code: 'IPC_CHANNEL_CLOSED', reason: 'portal gone' },
    ]);
    expect(created).toBe(false);
    expect(messageTypes(h.messages)).toEqual(['prepared']);
  });

  test('reads extensions once even when every extension is skipped', async () => {
    const h = startupLink();
    const backend = new MemoryStorageBackend({
      capabilities: { transactions: 'none' },
    });
    let reads = 0;
    const done = runServerProcessWithTestOptions({
      ...h.options,
      createBackend: () => backend,
      get extensions() {
        if (++reads > 1) throw new Error('extensions read twice');
        return [
          {
            name: 'needs-full',
            requires: { transactions: 'full' as const },
            register: echoRegistration,
          },
        ];
      },
    });
    h.portal.send({ type: 'hello' });
    await done;
    expect(reads).toBe(1);
    expect(messageTypes(h.messages)).toEqual([
      'prepared',
      'ready',
      'granted',
      'closed',
    ]);
    expect(h.errors()).toEqual([]);
    expect(() => backend.capabilities()).toThrow(/closed/);
  });

  test('a throwing extensions getter reports one startup failure and closes storage', async () => {
    const h = startupLink();
    const backend = new MemoryStorageBackend();
    const done = runServerProcessWithTestOptions({
      ...h.options,
      createBackend: () => backend,
      get extensions(): never {
        throw new Error('extensions unavailable');
      },
    });
    h.portal.send({ type: 'hello' });
    expect((await startupFailure(done)).reason).toBe('extensions unavailable');
    expect(h.errors()).toEqual([
      { code: 'SERVER_STARTUP_FAILED', reason: 'extensions unavailable' },
    ]);
    expect(messageTypes(h.messages)).toEqual(['prepared']);
    expect(() => backend.capabilities()).toThrow(/closed/);
  });

  test('sends ready with the backend declaration', async () => {
    const backend = new MemoryStorageBackend({
      capabilities: {
        transactions: 'limited',
        concurrency: 'single',
        snapshotRead: false,
        uniqueConstraint: true,
        maxTransactionDurationMs: 250,
      },
    });
    const harness = startServer({
      backend,
      extensions: [{ name: 'echo', register: echoRegistration }],
    });
    await tick();

    const ready = received(harness.messages).filter(
      (message) => message.type === 'ready',
    );
    expect(ready).toHaveLength(1);
    expect(ready[0]).toEqual({
      type: 'ready',
      pid: process.pid,
      capabilities: backend.capabilities(),
    });
    await harness.stop();
  });

  test('sends ready only after register returned', async () => {
    let readiesDuringRegister: number | undefined;
    const harness = startServer({
      extensions: [
        {
          name: 'echo',
          register: (dispatcher) => {
            dispatcher.register(
              'echo',
              (_ctx, payload) => Promise.resolve(payload),
              { access: 'public' },
            );
            readiesDuringRegister = received(harness.messages).filter(
              (message) => message.type === 'ready',
            ).length;
          },
        },
      ],
    });
    await tick();

    expect(readiesDuringRegister).toBe(0);
    expect(messageTypes(harness.messages)).toEqual([
      'prepared',
      'ready',
      'granted',
    ]);
    await harness.stop();
  });

  test('fails without ready when maxTransactionDurationMs is NaN', async () => {
    const backend = new MemoryStorageBackend({
      capabilities: { maxTransactionDurationMs: Number.NaN },
    });
    const harness = startServer({
      backend,
      extensions: [{ name: 'echo', register: echoRegistration }],
    });

    const error = await startupFailure(harness.done);

    expect(error.reason).toContain('maxTransactionDurationMs');
    expect(messageTypes(harness.messages)).toEqual(['prepared']);
    const failures = harness
      .logs()
      .filter((line) => line.code === 'SERVER_STARTUP_FAILED');
    expect(failures).toHaveLength(1);
  });

  test('fails without ready when register throws', async () => {
    const harness = startServer({
      extensions: [refusingExtension()],
    });

    const error = await startupFailure(harness.done);

    expect(error.reason).toContain('extension refused');
    expect(messageTypes(harness.messages)).toEqual(['prepared']);
  });

  test('preserves the startup failure and closes storage when diagnostic fields throw', async () => {
    const original = Object.defineProperty(
      new ServerStartupError('extension refused'),
      'reason',
      {
        get() {
          throw new Error('diagnostic unavailable');
        },
      },
    );
    const backend = new MemoryStorageBackend();
    const harness = startServer({
      backend,
      extensions: [
        {
          name: 'refusing',
          register: () => {
            throw original;
          },
        },
      ],
    });

    const error = await rejectionOf(harness.done);

    expect(() => backend.capabilities()).toThrow('storage backend is closed');
    expect(error).toBe(original);
    expect(messageTypes(harness.messages)).toEqual(['prepared']);
  });

  test('closes an opened backend when a startup throw rejects instanceof inspection', async () => {
    const original = new Proxy(new Error('startup refused'), {
      getPrototypeOf() {
        throw new Error('prototype unavailable');
      },
    });
    const inner = new MemoryStorageBackend();
    const backend: StorageBackend = {
      capabilities: () => {
        throw original;
      },
      transaction: (fn) => inner.transaction(fn),
      close: () => inner.close(),
    };
    const harness = startServer({ backend });

    const error = await rejectionOf(harness.done);

    expect(() => inner.capabilities()).toThrow('storage backend is closed');
    expect(error).toMatchObject({
      code: 'SERVER_STARTUP_FAILED',
      reason: 'Unknown error',
    });
    expect(messageTypes(harness.messages)).toEqual(['prepared']);
  });

  test.each([
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['non-number', '2'],
  ] as const)(
    'fails without ready when maxEventsPerRequest is %s',
    async (_name, value) => {
      const harness = startServer({
        extensions: [{ name: 'echo', register: echoRegistration }],
        maxEventsPerRequest: value as number,
      });

      const error = await startupFailure(harness.done);

      expect(error.reason).toContain('maxEventsPerRequest');
      expect(messageTypes(harness.messages)).toEqual(['prepared']);
    },
  );
});
