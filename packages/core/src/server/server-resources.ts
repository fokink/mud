import { isPromise } from 'node:util/types';

import type { Logger } from '../logging/types.ts';
import { settleWithin, type SettleResult } from '../shared/timeout.ts';
import { messageOf } from '../shared/validation.ts';
import type { StorageBackend } from '../storage/types.ts';
import type { ServerExecution } from './execution.ts';
import type { StartupContext } from './extension.ts';

/** Timers may fire early, JavaScript may block past the deadline, and even
 * subtracting the origin can introduce a positive residue at a fractional end. */
class CloseBudget {
  constructor(
    private readonly start: number,
    readonly limit: number,
  ) {}

  remaining(now = performance.now()): number {
    const end = this.start + this.limit;
    if (now >= end) return 0;
    if (now === this.start) return this.limit;
    return Math.max(0, Math.min(end - now, this.limit - (now - this.start)));
  }

  async wait(
    pending: Promise<void>,
    ms = this.remaining(),
  ): Promise<SettleResult<void>> {
    if (ms === 0) {
      // Even a zero-delay timer would grant another event-loop turn.
      void pending.catch(() => undefined);
      return { status: 'timeout' };
    }
    const result = await settleWithin(pending, ms);
    const left = this.remaining();
    if (left === 0) return { status: 'timeout' };
    return result.status === 'timeout' ? this.wait(pending, left) : result;
  }
}

type ClosePhase = 'startup' | 'runtime';

interface Cleanup {
  readonly extension: string;
  readonly dispose: () => void | Promise<void>;
}

/** One owner from the first call to createBackend through retirement, including
 * a partially registered extension or storage that arrives after shutdown. */
export class ServerResources {
  private readonly stopping = new AbortController();
  private readonly cleanups: Cleanup[] = [];
  private execution?: ServerExecution;
  private backend?: StorageBackend;
  private creating?: Promise<StorageBackend>;
  private createdAt?: number;
  private creatingAtStop = false;
  private stopStartedAt?: number;
  private closing?: Promise<void>;

  constructor(private readonly logger: Logger) {}

  attach(execution: ServerExecution): void {
    this.execution = execution;
  }

  hook(extension: string, signal: AbortSignal) {
    let open = true;
    let completion: Promise<unknown> | undefined;
    const assertOpen = (method?: string) => {
      // A hook can have attached an earlier reaction to its own returned
      // promise. Settlement, not the order of the await continuations, ends it.
      if (
        !open ||
        signal.aborted ||
        this.stopStartedAt !== undefined ||
        (completion && Bun.peek.status(completion) !== 'pending')
      ) {
        const detail = method === undefined ? 'resource' : `method "${method}"`;
        throw new Error(
          `registration closed for extension "${extension}": ${detail}`,
        );
      }
    };
    const context: StartupContext = {
      signal,
      stopping: this.stopping.signal,
      onDispose: (dispose) => {
        assertOpen();
        if (typeof dispose !== 'function')
          throw new TypeError('onDispose requires a function');
        this.cleanups.push({ extension, dispose });
      },
    };
    return {
      context,
      assertOpen,
      track<T>(result: T): T {
        // Track the original promise, not a wrapper awaiting its `then`.
        // An opaque thenable grants no authority beyond synchronous return.
        if (isPromise(result)) completion = result;
        else open = false;
        return result;
      },
      revoke: () => {
        completion = undefined;
        open = false;
      },
    };
  }

  async open(
    create: (
      context: StartupContext,
    ) => StorageBackend | Promise<StorageBackend>,
    signal: AbortSignal,
  ): Promise<StorageBackend> {
    // Reading startup options can itself trigger a stop before the acquisition.
    if (signal.aborted || this.stopStartedAt !== undefined) {
      throw new Error('cannot open storage while the server is stopping');
    }
    // A hook may synchronously trigger shutdown. Publish the pending acquisition first.
    const pending = Promise.withResolvers<StorageBackend>();
    this.creating = pending.promise;
    const hook = this.hook('createBackend', signal);
    try {
      this.backend = await hook.track(create(hook.context));
      pending.resolve(this.backend);
    } catch (error) {
      pending.reject(error);
    } finally {
      hook.revoke();
      this.createdAt = performance.now();
    }
    return pending.promise;
  }

  markStopping(): number {
    if (this.stopStartedAt !== undefined) return this.stopStartedAt;
    this.execution?.stop();
    this.stopStartedAt = performance.now();
    this.creatingAtStop =
      this.creating !== undefined && this.createdAt === undefined;
    return this.stopStartedAt;
  }

  close(limitMs: number, phase: ClosePhase = 'startup'): Promise<void> {
    if (this.closing) return this.closing;
    const closing = Promise.withResolvers<void>();
    this.closing = closing.promise;
    const budget = new CloseBudget(this.markStopping(), limitMs);
    this.stopping.abort();
    void this.release(budget, phase).then(closing.resolve, closing.reject);
    return closing.promise;
  }

  private async release(budget: CloseBudget, phase: ClosePhase): Promise<void> {
    const { execution } = this;
    if (execution) {
      const drain = await budget.wait(execution.drain());
      if (drain.status === 'timeout') {
        this.logger.error(
          {
            code: 'SHUTDOWN_DRAIN_TIMEOUT',
            timeoutMs: budget.limit,
            ...execution.pending,
          },
          'shutdown drain exceeded its budget; closing anyway',
        );
      }
    }
    for (const cleanup of this.cleanups.toReversed()) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- reverse acquisition order, with one shared deadline
      await this.dispose(cleanup, budget);
    }
    this.cleanups.length = 0;
    if (!this.backend && !this.creatingAtStop) return;
    // Start the close even at zero budget. Synchronous close work also costs time.
    const closing = this.closeBackend();
    const timeoutMs = budget.remaining();
    const outcome = await budget.wait(closing, timeoutMs);
    if (outcome.status === 'rejected') {
      this.logger.error(
        { code: 'STORAGE_CLOSE_FAILED', reason: messageOf(outcome.error) },
        'storage backend could not be closed',
      );
    } else if (outcome.status === 'timeout') {
      if (
        this.creatingAtStop &&
        (this.createdAt === undefined || budget.remaining(this.createdAt) === 0)
      ) {
        this.logger.error(
          { code: 'STORAGE_CREATE_TIMEOUT', timeoutMs },
          'storage backend still being created when the close budget ran out; continuing',
        );
        void closing.catch((error: unknown) => {
          this.logger.error(
            { code: 'STORAGE_LATE_CLOSE_FAILED', reason: messageOf(error) },
            'storage backend created after the close budget could not be closed',
          );
        });
      } else if (this.backend) {
        // Startup can have attached execution before the runner is installed.
        this.logger.error(
          {
            code: 'STORAGE_CLOSE_TIMEOUT',
            timeoutMs,
            ...(phase === 'runtime' && execution?.pending),
          },
          'storage backend close exceeded its budget; continuing',
        );
      }
    }
  }

  private async dispose(
    { extension, dispose }: Cleanup,
    budget: CloseBudget,
  ): Promise<void> {
    const timeoutMs = budget.remaining();
    try {
      const result = dispose();
      if (result === undefined && budget.remaining() > 0) return;
      const outcome = await budget.wait(Promise.resolve(result));
      if (outcome.status === 'rejected') throw outcome.error;
      if (outcome.status === 'timeout') {
        this.logger.error(
          { code: 'EXTENSION_DISPOSE_TIMEOUT', extension, timeoutMs },
          'extension cleanup exceeded its budget; continuing',
        );
      }
    } catch (error) {
      this.logger.error(
        {
          code: 'EXTENSION_DISPOSE_FAILED',
          extension,
          reason: messageOf(error),
        },
        'extension cleanup failed; continuing',
      );
    }
  }

  private async closeBackend(): Promise<void> {
    const backend =
      this.backend ?? (await this.creating?.catch(() => undefined));
    await backend?.close();
  }
}
