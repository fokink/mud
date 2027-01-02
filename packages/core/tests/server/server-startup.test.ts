import { describe, expect, test } from 'bun:test';

import { rejectionOf } from '@fokink/mud-test-support';

import type { IpcChannel } from '../../src/ipc/channel.ts';
import { createJsonLogger } from '../../src/logging/json-logger.ts';
import type { Extension } from '../../src/server/extension.ts';
import { requestOutcome } from '../../src/server/request-runner.ts';
import type { ServerProcessOptions } from '../../src/server/server-process.ts';
import {
  type StartupDeps,
  type StartupResult,
  ServerStartup,
  ServerStartupError,
} from '../../src/server/server-startup.ts';
import { createInMemoryChannelPair } from '../fixtures/in-memory-channel.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { callbackCompletion } from '../support/dispatcher.ts';
import {
  parseLine,
  received,
  requestMessage,
} from '../support/server-process.ts';

interface Harness {
  /** The Portal end: observes what startup sent. */
  portal: IpcChannel;
  /** The Server end handed to `ServerStartup`. */
  channel: IpcChannel;
  messages: unknown[];
  logs: () => Record<string, unknown>[];
  deps: (overrides?: Partial<ServerProcessOptions>) => StartupDeps;
}

function harness(extensions: readonly Extension[] = []): Harness {
  const [portal, channel] = createInMemoryChannelPair();
  const messages: unknown[] = [];
  portal.onMessage((raw) => {
    messages.push(raw);
  });
  const lines: string[] = [];
  const logger = createJsonLogger({
    sink: (line) => {
      lines.push(line);
    },
  });
  return {
    portal,
    channel,
    messages,
    logs: () => lines.map(parseLine),
    deps: (overrides = {}) => ({
      options: {
        createBackend: () => new MemoryStorageBackend(),
        extensions,
        timeoutMs: 1000,
        logger,
        channel,
        ...overrides,
      },
      logger,
      onFailure: () => undefined,
    }),
  };
}

function echoExtension(name = 'echo'): Extension {
  return {
    name,
    register: (registrar) => {
      registrar.register('echo', (_ctx, payload) => Promise.resolve(payload), {
        access: 'public',
      });
    },
  };
}

describe('ServerStartup', () => {
  test('returns the runtime and sends nothing', async () => {
    const backend = new MemoryStorageBackend({
      capabilities: { concurrency: 'pooled' },
    });
    const test1 = harness([echoExtension()]);
    const result: StartupResult = await new ServerStartup(
      test1.deps({ createBackend: () => backend }),
    ).run();

    // The readiness barrier belongs to the caller: sending it here would cross
    // it before a request handler exists, and Portal is entitled to deliver the
    // instant it sees `ready`.
    expect(received(test1.messages)).toEqual([]);
    expect(result.runtime.capabilities).toEqual(backend.capabilities());
    expect(result.skippedExtensions).toBe(0);
    expect(() =>
      result.runtime.dispatcher.register('late', async () => null),
    ).toThrow(/closed.*late/);
    // The extension registered against the returned dispatcher.
    const outcome = await requestOutcome(result.runtime.dispatcher, {
      attemptId: 1,
      requestId: 'req-1',
      connectionId: 'c1',
      clientRequestId: 'client-1',
      method: 'echo',
      payload: 'hi',
      timeoutMs: 1000,
    });
    expect(outcome).toEqual({ ok: true, result: 'hi' });

    await result.runtime.resources.close(1000);
  });

  test('tags an Extension handler with the Extension name in context and logs', async () => {
    const test1 = harness([
      {
        name: 'banking',
        register: (registrar) => {
          registrar.register(
            'deposit',
            async (ctx) => {
              ctx.logger.info({ detail: 'seen' }, 'handler ran');
              return ctx.extension;
            },
            { access: 'public' },
          );
        },
      },
    ]);

    const { runtime } = await new ServerStartup(test1.deps()).run();
    const outcome = await requestOutcome(runtime.dispatcher, {
      attemptId: 1,
      requestId: 'req-1',
      connectionId: 'c1',
      clientRequestId: 'client-1',
      method: 'deposit',
      payload: null,
      timeoutMs: 1000,
    });

    expect(outcome).toEqual({ ok: true, result: 'banking' });
    const handlerLines = test1
      .logs()
      .filter((line) => line.msg === 'handler ran');
    expect(handlerLines).toHaveLength(1);
    expect(handlerLines[0]).toMatchObject({
      extension: 'banking',
      requestId: 'req-1',
      connectionId: 'c1',
      clientRequestId: 'client-1',
    });

    await runtime.resources.close(1000);
  });

  test('leaves inbound handlers unattached so messages stay buffered', async () => {
    // The readiness barrier and the handler are the caller's, in that order. A
    // handler installed here would deliver requests before the caller can say
    // the process is active.
    const test1 = harness([echoExtension()]);
    const { runtime } = await new ServerStartup(test1.deps()).run();

    try {
      const request = requestMessage();
      test1.portal.send(request);
      await Promise.resolve();
      expect(received(test1.messages)).toEqual([]);

      // A handler that silently consumed the request would also send nothing.
      const replayed: unknown[] = [];
      test1.channel.onMessage((message) => replayed.push(message));
      expect(replayed).toEqual([request]);
    } finally {
      test1.portal.close();
      await runtime.resources.close(1000);
    }
  });

  test('throws ServerStartupError, sends no ready and closes the backend when the self-check fails', async () => {
    const backend = new MemoryStorageBackend({
      capabilities: { maxTransactionDurationMs: Number.NaN },
    });
    const test1 = harness([echoExtension()]);
    const startup = new ServerStartup(
      test1.deps({ createBackend: () => backend }),
    );

    const error = await rejectionOf(startup.run());

    if (!(error instanceof ServerStartupError)) {
      throw new Error(`expected ServerStartupError, got ${error.name}`);
    }
    expect(error.reason).toContain('maxTransactionDurationMs');
    expect(received(test1.messages)).toEqual([]);
    // The owner closes under the same deadline as all other resources.
    await startup.resources.close(1000);
    expect(() => backend.capabilities()).toThrow(/closed/);
    expect(
      test1.logs().filter((line) => line.code === 'SERVER_STARTUP_FAILED'),
    ).toHaveLength(1);
  });

  test.each(['subclass', 'thenable'] as const)(
    'createBackend returning a pending %s cannot add a disposer after settlement',
    async (kind) => {
      const created = callbackCompletion<MemoryStorageBackend>(kind);
      const entered = Promise.withResolvers<() => void>();
      let disposed = 0;
      const startup = new ServerStartup(
        harness().deps({
          createBackend({ onDispose }) {
            entered.resolve(() =>
              onDispose(() => {
                disposed += 1;
              }),
            );
            return created.promise;
          },
        }),
      );
      const ready = startup.run();
      const register = await entered.promise;
      if (kind === 'subclass') register();
      else expect(register).toThrow(/closed.*createBackend.*resource/);
      created.resolve(new MemoryStorageBackend());
      try {
        expect(register).toThrow(/closed.*createBackend.*resource/);
        await ready;
      } finally {
        await startup.resources.close(1000);
      }
      expect(disposed).toBe(kind === 'subclass' ? 1 : 0);
    },
  );

  test.each(['timeoutMs', 'createBackend'] as const)(
    'a stop while reading %s cannot open storage after cleanup',
    async (option) => {
      const h = harness();
      let created = false;
      const deps = h.deps({
        createBackend: () => {
          created = true;
          return new MemoryStorageBackend();
        },
      });
      const startup = new ServerStartup(deps);
      const value = deps.options[option];
      Object.defineProperty(deps.options, option, {
        get() {
          startup.release('shutdown', 'stopped while reading options');
          void startup.resources.close(1000);
          return value;
        },
      });
      expect((await rejectionOf(startup.run())).message).toContain('released');
      await startup.resources.close(1000);
      expect(created).toBe(false);
      expect(h.logs()).toEqual([]);
    },
  );

  test('throws ServerStartupError when the backend cannot be created', async () => {
    const test1 = harness();

    const error = await rejectionOf(
      new ServerStartup(
        test1.deps({
          createBackend: () => {
            throw new Error('disk unavailable');
          },
        }),
      ).run(),
    );

    expect(error).toBeInstanceOf(ServerStartupError);
    expect(error.message).toContain('disk unavailable');
    expect(received(test1.messages)).toEqual([]);
  });

  test.each([
    ['zero', 0],
    ['fractional', 1.5],
    ['non-number', '2'],
  ] as const)(
    'refuses an invalid maxEventsPerRequest (%s) before creating the backend',
    async (_name, value) => {
      const test1 = harness();
      let created = 0;

      const error = await rejectionOf(
        new ServerStartup(
          test1.deps({
            createBackend: () => {
              created += 1;
              return new MemoryStorageBackend();
            },
            maxEventsPerRequest: value as number,
          }),
        ).run(),
      );

      if (!(error instanceof ServerStartupError)) {
        throw new Error(`expected ServerStartupError, got ${error.name}`);
      }
      expect(error.reason).toContain('maxEventsPerRequest');
      expect(created).toBe(0);
      expect(received(test1.messages)).toEqual([]);
      expect(
        test1.logs().filter((line) => line.code === 'SERVER_STARTUP_FAILED'),
      ).toHaveLength(1);
    },
  );

  test.each([
    'maxPendingRequests',
    'maxPendingWork',
    'maxEventsPerWork',
    'maxEventTargetsPerWork',
    'maxEventBytesPerWork',
  ] as const)('refuses invalid %s before backend creation', async (option) => {
    const h = harness();
    let created = 0;
    for (const value of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.MAX_SAFE_INTEGER + 1,
      null,
      '1',
    ]) {
      const startup = new ServerStartup(
        h.deps({
          [option]: value,
          createBackend: () => {
            created += 1;
            return new MemoryStorageBackend();
          },
        }),
      );
      const error = await rejectionOf(startup.run());
      expect(error).toBeInstanceOf(ServerStartupError);
      expect(error.message).toContain(option);
    }
    expect(created).toBe(0);
  });

  test('creates the backend once when maxEventsPerRequest is valid', async () => {
    const test1 = harness();
    let created = 0;

    const { runtime } = await new ServerStartup(
      test1.deps({
        createBackend: () => {
          created += 1;
          return new MemoryStorageBackend();
        },
        maxEventsPerRequest: 2,
      }),
    ).run();

    expect(created).toBe(1);
    await runtime.resources.close(1000);
  });
});
