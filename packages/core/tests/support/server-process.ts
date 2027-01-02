import { expect, vi } from 'bun:test';

import {
  isRecord,
  parseFrame,
  parseJsonLine,
  rejectionOf,
} from '@fokink/mud-test-support';

import type { IpcChannel } from '../../src/ipc/channel.ts';
import type {
  IpcMessage,
  RequestMessage,
  ResultMessage,
} from '../../src/ipc/protocol.ts';
import { parseIpcMessage } from '../../src/ipc/protocol.ts';
import { createJsonLogger } from '../../src/logging/json-logger.ts';
import type { LogLevel, Logger } from '../../src/logging/types.ts';
import type {
  DispatcherOptions,
  Handler,
} from '../../src/server/dispatcher.ts';
import type {
  Extension,
  ExtensionRegistrar,
} from '../../src/server/extension.ts';
import { ServerStartupError } from '../../src/server/server-startup.ts';
import type {
  StorageBackend,
  StorageTransaction,
} from '../../src/storage/types.ts';
import { createInMemoryChannelPair } from '../fixtures/in-memory-channel.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { heldHandler } from './dispatcher.ts';
import { runServerProcessWithTestOptions } from './run-server-process.ts';

export function requestMessage(
  overrides: Partial<RequestMessage> = {},
): RequestMessage {
  return {
    type: 'request',
    requestId: 'req-1',
    attemptId: 1,
    connectionId: 'c1',
    clientRequestId: 'client-1',
    method: 'echo',
    payload: 'hi',
    timeoutMs: 1000,
    replayCount: 0,
    ...overrides,
  };
}

/**
 * The server validates everything it sends, so a test that parses its outbound
 * messages also proves they stay within the protocol.
 */
export function received(messages: readonly unknown[]): IpcMessage[] {
  return messages.map((raw) => {
    const parsed = parseIpcMessage(raw);
    if (!parsed.ok) {
      throw new Error(`server sent an invalid message: ${parsed.reason}`);
    }
    return parsed.message;
  });
}

export function results(messages: readonly unknown[]): ResultMessage[] {
  return received(messages).filter(
    (message): message is ResultMessage => message.type === 'result',
  );
}

/**
 * The message types Portal received, in order. Used where the exact shape
 * matters, e.g. a failed startup that must have sent `prepared` and nothing
 * else: asserting only "no `ready`" would accept a stray `closed` or `result`.
 */
export function messageTypes(messages: readonly unknown[]): string[] {
  return received(messages).map((message) => message.type);
}

export function sendRaw(portal: IpcChannel, raw: unknown): void {
  portal.send(raw as IpcMessage);
}

export interface HarnessOptions {
  extensions?: readonly Extension[];
  backend?: StorageBackend;
  timeoutMs?: number;
  /** Per-request event cap forwarded to the Server's dispatcher. */
  maxEventsPerRequest?: number;
  /** Replaces the collecting logger: `logs()` then stays empty. */
  logger?: Logger;
  /** Observes every message Portal receives, for cross-array ordering checks. */
  onPortalMessage?: (raw: unknown) => void;
  /** Overrides the abort budget so a test need not wait the real 5s. */
  abortTimeoutMs?: number;
  /** Enables the parent-liveness poll; off by default (no real parent here). */
  parentCheckIntervalMs?: number;
  /** Lets a test pretend the process was reparented. */
  readParentPid?: () => number;
  /** Access policy forwarded to the Server's dispatcher. */
  authorize?: DispatcherOptions['authorize'];
  /** Delay the initial `hello` only in tests that inject pre-handshake input. */
  autoHello?: boolean;
}

interface Harness {
  portal: IpcChannel;
  /** Portal may deliver requests only after the matching grant acknowledgement. */
  ready: Promise<void>;
  /** Raw messages Portal received, in arrival order. */
  messages: unknown[];
  /** Parsed log lines, in emission order. */
  logs: () => Record<string, unknown>[];
  /** Settles when the server process finishes or fails. */
  done: Promise<void>;
  backend: StorageBackend;
  /** Closes the link and waits for the server to settle. */
  stop: () => Promise<void>;
}

export const TEST_GRANT = { type: 'grant', generation: 1, credits: 1 } as const;

/** One Server per pair, including when no extension starts autonomous work. */
export function answerHandshake(portal: IpcChannel, raw: unknown): boolean {
  const parsed = parseIpcMessage(raw);
  if (!parsed.ok) throw new Error(parsed.reason);
  const { message } = parsed;
  if (message.type === 'prepared') portal.send({ type: 'activate' });
  if (message.type === 'ready') portal.send(TEST_GRANT);
  return isGranted(message);
}

export function isGranted(message: IpcMessage | undefined): boolean {
  return (
    message?.type === 'granted' && message.generation === TEST_GRANT.generation
  );
}

export function startServer(options: HarnessOptions = {}): Harness {
  const [portal, serverChannel] = createInMemoryChannelPair();
  const ready = Promise.withResolvers<void>();
  const messages: unknown[] = [];
  portal.onMessage((raw) => {
    messages.push(raw);
    options.onPortalMessage?.(raw);
    if (answerHandshake(portal, raw)) ready.resolve();
  });
  const lines: string[] = [];
  const logger =
    options.logger ??
    createJsonLogger({
      sink: (line) => {
        lines.push(line);
      },
    });
  const backend = options.backend ?? new MemoryStorageBackend();
  const done = runServerProcessWithTestOptions({
    createBackend: () => backend,
    extensions: options.extensions ?? [],
    timeoutMs: options.timeoutMs ?? 1000,
    maxEventsPerRequest: options.maxEventsPerRequest,
    authorize: options.authorize,
    logger,
    channel: serverChannel,
    abortTimeoutMs: options.abortTimeoutMs,
    // The in-memory channel has no real parent to watch, and a background timer
    // would keep the test process alive.
    parentCheckIntervalMs: options.parentCheckIntervalMs ?? 0,
    readParentPid: options.readParentPid,
  });
  if (options.autoHello !== false) {
    portal.send({ type: 'hello' });
  }
  return {
    portal,
    ready: ready.promise,
    messages,
    logs: () => lines.map(parseLine),
    done,
    backend,
    async stop(): Promise<void> {
      portal.close('test finished');
      await done.catch(() => undefined);
    },
  };
}

/** A public handler in a same-named Extension, including its log attribution. */
export function publicMethod(name: string, handler: Handler): Extension {
  return {
    name,
    register(registrar) {
      registrar.register(name, handler, { access: 'public' });
    },
  };
}

export function refusingExtension(): Extension {
  return {
    name: 'refusing',
    register: () => {
      throw new Error('extension refused');
    },
  };
}

/** The same gate holds both handler and backend close past a shutdown budget. */
export function startStuckServer(
  options: Pick<HarnessOptions, 'timeoutMs' | 'abortTimeoutMs'>,
) {
  const release = Promise.withResolvers<void>();
  const inner = new MemoryStorageBackend();
  let storageClosed = false;
  const harness = startServer({
    ...options,
    backend: {
      capabilities: () => inner.capabilities(),
      transaction: (fn) => inner.transaction(fn),
      async close() {
        await release.promise;
        await inner.close();
        storageClosed = true;
      },
    },
    extensions: [
      publicMethod('stuck', async () => {
        await release.promise;
        return 'late';
      }),
    ],
  });
  return { harness, release, isStorageClosed: () => storageClosed };
}

/** Observe actual replies, diagnostics and transaction settlement under fake timers. */
export function startRequestServer(
  options: Omit<HarnessOptions, 'logger'>,
  level: LogLevel = 'info',
) {
  const resultWaits = new Map<number, PromiseWithResolvers<void>>();
  let resultCount = 0;
  const entries: Record<string, unknown>[] = [];
  const logWaits = new Set<{
    field: 'code' | 'msg';
    value: string;
    remaining: number;
    resolve: () => void;
  }>();
  const transactions: Promise<void>[] = [];
  const backend = options.backend ?? new MemoryStorageBackend();
  const transaction = backend.transaction.bind(backend);
  backend.transaction = <T>(run: (tx: StorageTransaction) => Promise<T>) => {
    const pending = transaction(run);
    transactions.push(
      pending.then(
        () => undefined,
        () => undefined,
      ),
    );
    return pending;
  };
  const harness = startServer({
    ...options,
    backend,
    logger: createJsonLogger({
      level,
      sink: (line) => {
        const entry = parseFrame(line);
        entries.push(entry);
        for (const wait of logWaits) {
          if (entry[wait.field] !== wait.value) continue;
          wait.remaining -= 1;
          if (wait.remaining === 0) {
            logWaits.delete(wait);
            wait.resolve();
          }
        }
      },
    }),
    onPortalMessage: (raw) => {
      options.onPortalMessage?.(raw);
      if (isRecord(raw) && raw.type === 'result') {
        resultCount += 1;
        resultWaits.get(resultCount)?.resolve();
        resultWaits.delete(resultCount);
      }
    },
  });
  return {
    ...harness,
    logs: () => [...entries],
    logged(field: 'code' | 'msg', value: string, count = 1): Promise<void> {
      const remaining =
        count - entries.filter((entry) => entry[field] === value).length;
      return remaining <= 0
        ? Promise.resolve()
        : new Promise((resolve) =>
            logWaits.add({ field, value, remaining, resolve }),
          );
    },
    received(count = 1): Promise<void> {
      if (resultCount >= count) return Promise.resolve();
      const wait = resultWaits.get(count) ?? Promise.withResolvers<void>();
      resultWaits.set(count, wait);
      return wait.promise;
    },
    transactionsSettled: () => Promise.all(transactions),
  };
}

/** The caller owns the fake clock and chooses the wire budget independently. */
export async function expectServerTimeout(
  request: RequestMessage,
  level?: LogLevel,
) {
  const backend = new MemoryStorageBackend();
  const held = heldHandler('late');
  const harness = startRequestServer(
    {
      backend,
      timeoutMs: 10,
      extensions: [publicMethod(request.method, held.handler)],
    },
    level,
  );
  try {
    await harness.ready;
    harness.portal.send(request);
    await held.entered;
    vi.advanceTimersByTime(10);
    await harness.received();
    expect(results(harness.messages)).toMatchObject([
      { ok: false, error: { code: 'FRAMEWORK_TIMEOUT' } },
    ]);
  } finally {
    // A timeout settles the request, not the handler or its transaction.
    held.release();
    await harness.transactionsSettled();
    await harness.stop();
  }
  return backend.stats();
}

export function parseLine(line: string): Record<string, unknown> {
  return parseJsonLine(line, 'log line');
}

/** Reads a numeric log field, failing loudly when it is missing or not a number. */
export function numberField(
  line: Record<string, unknown> | undefined,
  field: string,
): number {
  const value = line?.[field];
  if (typeof value !== 'number') {
    throw new Error(`log field "${field}" is not a number: ${String(value)}`);
  }
  return value;
}

/** The names of a log line's own fields, without the logger's `level`, `time` and `msg`. */
export function fieldsOf(line: Record<string, unknown> | undefined): string[] {
  return Object.keys(line ?? {})
    .filter((key) => key !== 'level' && key !== 'time' && key !== 'msg')
    .toSorted();
}

export function echoRegistration(registrar: ExtensionRegistrar): void {
  registrar.register('echo', (_ctx, payload) => Promise.resolve(payload), {
    access: 'public',
  });
}

/** Narrows the rejection without an unchecked cast, so a wrong type fails loudly. */
export async function startupFailure(
  promise: Promise<unknown>,
): Promise<ServerStartupError> {
  const error = await rejectionOf(promise);
  if (!(error instanceof ServerStartupError)) {
    throw new Error(`expected ServerStartupError, got ${error.name}`);
  }
  return error;
}

/** Degradation lines only, so unrelated warns do not change the counts. */
export function degradationWarnings(
  logs: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  return logs.filter((line) => line.msg === 'storage capability degraded');
}
