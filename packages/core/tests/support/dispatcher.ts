import { deferred, parseJsonLine, sleep } from '@fokink/mud-test-support';

export { deferred };

import { createJsonLogger } from '../../src/logging/json-logger.ts';
import type { LogLevel, Logger } from '../../src/logging/types.ts';
import { Dispatcher } from '../../src/server/dispatcher.ts';
import type {
  StorageBackend,
  StorageCapabilities,
  StorageTransaction,
} from '../../src/storage/types.ts';

class CallbackPromise<T> extends Promise<T> {}

/** Each can have a reaction queued before the framework observes the return. */
export function callbackCompletion<T = void>(
  kind: 'native' | 'subclass' | 'thenable',
): PromiseWithResolvers<T> {
  if (kind === 'subclass') return CallbackPromise.withResolvers<T>();
  const completion = Promise.withResolvers<T>();
  if (kind === 'native') return completion;
  // A forwarding proxy is awaitable but has no native Promise state of its own.
  return {
    ...completion,
    promise: new Proxy(completion.promise, {
      get(target, key): unknown {
        return key === 'then'
          ? target.then.bind(target)
          : Reflect.get(target, key);
      },
    }),
  };
}

export function registerSessionBinding(
  dispatcher: Dispatcher,
  method: string,
  sessionId: string,
): void {
  dispatcher.register(
    method,
    async (ctx) => {
      ctx.bindSession(sessionId);
      return null;
    },
    { access: 'public', mayChangeSession: true },
  );
}

/** A fresh gate per test. The handler stays blocked even if its request ends. */
export function heldHandler(result: string | null) {
  const entered = deferred<void>();
  const gate = deferred<void>();
  return {
    entered: entered.promise,
    release: gate.resolve,
    handler: async () => {
      entered.resolve();
      await gate.promise;
      return result;
    },
  };
}

/** The abandoned handler attempts its write only after the caller releases it. */
export function registerLateWrite(dispatcher: Dispatcher) {
  const entered = deferred<void>();
  const release = deferred<void>();
  const writeResult = deferred<string>();
  dispatcher.register(
    'slow',
    async (ctx) => {
      entered.resolve();
      await release.promise;
      try {
        await ctx.storage.execute('INSERT 1');
        writeResult.resolve('write was accepted');
      } catch (error) {
        writeResult.resolve(
          error instanceof Error ? error.message : String(error),
        );
      }
      return 'late result';
    },
    { access: 'public' },
  );
  return {
    entered: entered.promise,
    release: release.resolve,
    writeResult: writeResult.promise,
  };
}

export function fakeCapabilities(): StorageCapabilities {
  return {
    transactions: 'full',
    concurrency: 'pooled',
    snapshotRead: true,
    uniqueConstraint: false,
    maxTransactionDurationMs: Number.POSITIVE_INFINITY,
  };
}

export function noOpTransaction(): StorageTransaction {
  return {
    read: () => Promise.resolve([]),
    query: () => Promise.resolve([]),
    write: () => Promise.resolve([]),
    execute: () => Promise.resolve(),
  };
}

/** Parsed log lines, in emission order. */
export function parseLines(
  lines: readonly string[],
): Record<string, unknown>[] {
  return lines.map((line) => parseJsonLine(line, 'log line'));
}

/** Dispatcher whose logs at `level` and above go to `lines` instead of stdout. */
export function quietDispatcher(
  options: ConstructorParameters<typeof Dispatcher>[0],
  lines: string[] = [],
  level: LogLevel = 'info',
): { dispatcher: Dispatcher; lines: string[] } {
  const logger: Logger = createJsonLogger({
    level,
    sink: (line) => {
      lines.push(line);
    },
  });
  return {
    dispatcher: new Dispatcher({ ...options, logger }),
    lines,
  };
}

/**
 * Runs `callback` `hops + 1` microtasks from now, never yielding to the timer
 * queue, so a test can land a call between two steps of a dispatch that awaits
 * no timer.
 */
export function afterMicrotasks(hops: number, callback: () => void): void {
  queueMicrotask(
    hops <= 0
      ? callback
      : () => {
          afterMicrotasks(hops - 1, callback);
        },
  );
}

/**
 * A backend that counts transaction openings. `MemoryStorageBackend.stats()`
 * cannot distinguish "never opened" from "opened and still running", which is
 * exactly the distinction an access refusal has to prove.
 */
export class CountingBackend implements StorageBackend {
  transactions = 0;

  capabilities(): StorageCapabilities {
    return fakeCapabilities();
  }

  async transaction<T>(fn: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    this.transactions += 1;
    const tx = noOpTransaction();
    return fn(tx);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * A backend whose COMMIT lands a macrotask after the handler returns, like a
 * real database flushing its log. `MemoryStorageBackend` commits in the same
 * turn, which hides the window where a cancel arrives too late to roll back.
 */
export class SlowCommitBackend implements StorageBackend {
  private committed = 0;
  private rolledBack = 0;

  capabilities(): StorageCapabilities {
    return fakeCapabilities();
  }

  async transaction<T>(fn: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    const tx = noOpTransaction();
    let result: T;
    try {
      result = await fn(tx);
    } catch (error) {
      this.rolledBack += 1;
      throw error;
    }
    await sleep(0);
    this.committed += 1;
    return result;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  stats(): { committed: number; rolledBack: number } {
    return { committed: this.committed, rolledBack: this.rolledBack };
  }
}

/**
 * A backend that runs `beforeSettle` once the transaction callback settled,
 * before it counts the COMMIT or the ROLLBACK, so a test can place the
 * settlement at an exact instant on its own clock. A hook that moves the clock
 * past the deadline models a COMMIT that holds the event loop: the deadline
 * passes while the timer cannot fire. It never blocks, so the outcome does not
 * depend on machine speed. With `commitError` the COMMIT fails after the hook
 * and counts as a rollback.
 */
export class HookedCommitBackend implements StorageBackend {
  private committed = 0;
  private rolledBack = 0;

  constructor(
    private readonly beforeSettle: () => void,
    private readonly commitError?: Error,
  ) {}

  capabilities(): StorageCapabilities {
    return fakeCapabilities();
  }

  async transaction<T>(fn: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    const tx = noOpTransaction();
    let result: T;
    try {
      result = await fn(tx);
    } catch (error) {
      this.beforeSettle();
      this.rolledBack += 1;
      throw error;
    }
    this.beforeSettle();
    if (this.commitError !== undefined) {
      this.rolledBack += 1;
      throw this.commitError;
    }
    this.committed += 1;
    return result;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  stats(): { committed: number; rolledBack: number } {
    return { committed: this.committed, rolledBack: this.rolledBack };
  }
}
