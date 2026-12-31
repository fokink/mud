import type { IpcChannel } from '../ipc/channel.ts';
import type { Logger } from '../logging/types.ts';
import type { StorageBackend } from '../storage/types.ts';
import type { DispatcherOptions } from './dispatcher.ts';
import type { Extension, StartupContext } from './extension.ts';
import type { ParentWatchOptions } from './server-liveness.ts';
import type { WorkLimits } from './work.ts';

/** The production contract for `runServerProcess`; exported from the package. */
export interface ServerProcessOptions extends WorkLimits {
  /** Builds the storage backend. Called once per process start. */
  createBackend: (
    context: StartupContext,
  ) => Promise<StorageBackend> | StorageBackend;
  /**
   * Extensions in registration order. Each is checked against the backend
   * before its `register` runs.
   */
  extensions: readonly Extension[];
  /** Explicit opt-in for registered extensions with a startWork hook. */
  allowWork?: (extension: Extension) => boolean;
  /** Ceiling for both sources; effective = min(this, backend max, source budget). */
  timeoutMs: number;
  /**
   * Server-wide request attempts, including those still unwinding after a
   * timeout or cancellation. Defaults to 256. Must be a positive safe integer.
   * A full Server refuses new attempts with `FRAMEWORK_SERVER_BUSY`.
   */
  maxPendingRequests?: number;
  /**
   * `ctx.emit`, `ctx.emitToSession` and `ctx.emitToSessions` share one
   * per-request event budget. A nonempty broadcast counts as one event.
   * Defaults to 1024. Must be a safe integer of at least 1; an invalid value
   * refuses startup. The overflow is an ordinary handler error: caught, the
   * request can still succeed; uncaught, it fails with `INTERNAL_ERROR`.
   */
  maxEventsPerRequest?: number;
  /**
   * Optional access policy for every registered handler. Forwarded
   * unchanged to the dispatcher this process creates; returning false refuses
   * a request with `FORBIDDEN` before its transaction opens.
   */
  authorize?: DispatcherOptions['authorize'];
  logger?: Logger;
  /**
   * The IPC channel; defaults to the real process channel.
   *
   * At most one `runServerProcess` per OS process may use the real channel:
   * `createProcessChannel` is a process-level singleton and a second one throws.
   * Two Servers in one process would receive each other's requests and both
   * write to storage.
   */
  channel?: IpcChannel;
}

/** Internal injection points, intentionally absent from the package entry. */
export interface ServerRuntimeOptions
  extends ServerProcessOptions, ParentWatchOptions {
  /** Decorates the channel after its process-level fault handler is installed. */
  wrapChannel?: (channel: IpcChannel) => IpcChannel;
  /** Shared deadline for all cleanup steps after an abort or a failed start. */
  abortTimeoutMs?: number;
}
