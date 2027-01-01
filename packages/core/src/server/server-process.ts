import { createProcessChannel } from '../ipc/bun-child.ts';
import type { IpcChannel } from '../ipc/channel.ts';
import { preparedMessage } from '../ipc/outbound.ts';
import type {
  CancelMessage,
  IpcMessage,
  RequestMessage,
  ShutdownMessage,
} from '../ipc/protocol.ts';
import { parseIpcMessage } from '../ipc/protocol.ts';
import { createJsonLogger } from '../logging/json-logger.ts';
import { safeLogger } from '../logging/safe-logger.ts';
import type { Logger } from '../logging/types.ts';
import { requestLogFields } from '../shared/identity.ts';
import { messageOf } from '../shared/validation.ts';
import type { RequestRunner } from './request-runner.ts';
import type { ActivationDeps } from './server-activation.ts';
import { startAndServe } from './server-activation.ts';
import { ParentWatch } from './server-liveness.ts';
import type {
  ServerProcessOptions,
  ServerRuntimeOptions,
} from './server-process-options.ts';
import type { ChannelCloseStage, CloseTarget } from './server-shutdown.ts';
import {
  ABORT_TIMEOUT_MS,
  ServerShutdown,
  resourcesOf,
  runnerOf,
} from './server-shutdown.ts';
import type { ServerStartup, StartupAbortTrigger } from './server-startup.ts';
import { ServerStartupError } from './server-startup.ts';
import { WorkPermit } from './work-permit.ts';

export type { ServerProcessOptions };

/**
 * The link to Portal went away without `shutdown`. The process has no one left
 * to answer, so it stops; Portal is expected to restart it and replay.
 */
export class ServerChannelClosedError extends Error {
  readonly code = 'IPC_CHANNEL_CLOSED';
  readonly reason: string;

  constructor(reason: string) {
    super(`ipc channel closed before shutdown: ${reason}`);
    this.name = 'ServerChannelClosedError';
    this.reason = reason;
  }
}

/**
 * Where the two-phase activation has got to. Only `active` may run
 * requests; `shutting-down` is terminal for the rest of the process's life.
 */
type Phase =
  | 'awaiting-hello'
  | 'preparing'
  | 'starting'
  | 'active'
  | 'shutting-down';

/**
 * The Server side of the two-process split: it owns Extensions,
 * handler execution and the only storage writer.
 *
 * Startup is two-phase: `hello` is answered with `prepared` while no
 * storage exists, and only `activate` runs `ServerStartup` (backend, capability
 * self-check, Extensions) and then `ready`. A Portal that never activates never
 * makes this process a writer, which is what lets a replacement Server be
 * spawned before the old one released storage. `ready` is local: Portal must
 * wait for `granted` before sending requests, even without work triggers.
 *
 * A library function rather than an entry point, because the Extension and the
 * backend belong to the business and the framework ships neither:
 * the business entry file calls this with its own backend and its own
 * registrations.
 *
 * The returned promise is the exit signal, since a library must not call
 * `process.exit` and a caller needs something observable to map to an exit code:
 *
 * - resolves after an orderly `shutdown`: the bounded close flow has been
 *   attempted (`closed` was sent and the link is closed), reported as exit 0.
 *   Resolution does not guarantee the backend was closed or that the process
 *   has exited; a failure or timeout inside the close flow is only logged. A
 *   `shutdown` before activation resolves without ever opening storage;
 * - rejects with `ServerStartupError` when activation never reached `ready`, and
 *   with `ServerChannelClosedError` when the link died without `shutdown`: exit
 *   non-zero so the Portal restart policy sees a failure.
 *
 * Each outcome arrives within its budget even when `createBackend`, an
 * Extension's `register` or the backend close never returns: a `shutdown`
 * within its `timeoutMs`, a dead link, a lost parent or a failed start within
 * the fixed abort budget. A rejection, like a resolution, does not mean storage
 * was released: a backend still being created when the budget ran out is
 * closed once it arrives, and a close that overran keeps running.
 */
export function runServerProcess(options: ServerProcessOptions): Promise<void> {
  return new ServerProcess(options).run();
}

class ServerProcess {
  private readonly options: ServerRuntimeOptions;
  private readonly logger: Logger;
  private readonly channel: IpcChannel;
  private readonly completion = Promise.withResolvers<void>();
  /**
   * Resolves once the Server is ready, once a stop request has taken over the
   * start (the stop then settles `completion`), or when an orderly shutdown
   * ended the process before activation; rejects when startup failed.
   */
  private readonly activation = Promise.withResolvers<void>();
  private readonly shutdown: ServerShutdown;
  private readonly parentWatch: ParentWatch;
  private phase: Phase = 'awaiting-hello';
  /**
   * True once input that arrived before `ready` has been reported. A request or
   * a cancel before the barrier means the timing is broken, and logging every
   * one of them would scale the log volume with the request rate.
   * One flag for both: they are the same fault.
   */
  private preReadyInputLogged = false;
  private permit?: WorkPermit;
  /**
   * What a stop request must close: the start from `activate` on, then the
   * running Server. Stored because the parent-liveness poll fires outside the
   * message flow, where neither is a parameter.
   */
  private closeTarget: CloseTarget | undefined;
  /**
   * Set once no path may try to close the link again: Portal closed it, or
   * `closeChannel` made its one attempt, a throwing one included. A close is
   * never retried, so this does not prove the link is closed.
   */
  private channelClosed = false;
  /** A synchronous close cannot decide activation until the prepared send returns. */
  private sendingPrepared?: { closeReason?: string };

  constructor(options: ServerRuntimeOptions) {
    this.options = options;
    this.logger = safeLogger(
      options.logger ??
        createJsonLogger({ bindings: { component: 'server-process' } }),
    );
    const channel =
      options.channel ??
      createProcessChannel({
        logger: this.logger,
        onHandlerError: (reason) => this.onHandlerError(reason),
      });
    this.channel = options.wrapChannel?.(channel) ?? channel;
    this.shutdown = new ServerShutdown({
      logger: this.logger,
      readAbortBudgetMs: () => options.abortTimeoutMs ?? ABORT_TIMEOUT_MS,
      sendQuietly: (message, what) => this.sendQuietly(message, what),
      closeChannel: (reason, stage) => {
        this.closeChannel(reason, stage);
      },
      markShuttingDown: () => {
        this.enterShuttingDown();
      },
      complete: () => {
        this.completion.resolve();
      },
      rejectCompletion: (reason) => {
        this.completion.reject(new ServerChannelClosedError(reason));
      },
    });
    this.parentWatch = new ParentWatch(
      {
        parentCheckIntervalMs: options.parentCheckIntervalMs,
        readParentPid: options.readParentPid,
      },
      () => {
        this.onParentGone();
      },
    );
    // A startup failure throws out of `run` before it awaits the completion,
    // so a later rejection there must not surface as an unhandled rejection.
    void this.completion.promise.catch(() => undefined);
    void this.activation.promise.catch(() => undefined);
  }

  async run(): Promise<void> {
    try {
      await this.begin();
    } catch (error) {
      this.parentWatch.stop();
      // A subscription can throw after synchronously replaying activate and
      // even a stop. Only a taken-over start has a stop settling completion;
      // a failed activation also enters shutting-down, but never settles it.
      const target = this.closeTarget;
      if (target && 'startup' in target && target.startup.released) {
        // Keep the original deadline and let shutdown send closed before we
        // surface the subscription error, even when a disconnect rejects too.
        await this.completion.promise.catch(() => undefined);
      } else if (target !== undefined && this.phase !== 'shutting-down') {
        this.enterShuttingDown();
        await this.abort(target, messageOf(error), 'channel-closed');
      } else {
        this.phase = 'shutting-down';
        this.closeChannel('startup failed', 'startup');
      }
      throw error;
    }
    try {
      await this.completion.promise;
    } finally {
      // Also on the failure paths (a closed channel rejects): a live interval
      // would keep the process alive after the caller already got its answer.
      this.parentWatch.stop();
    }
  }

  /**
   * Waits for the handshake and then for activation.
   *
   * The parent baseline comes before the handlers: registering them replays
   * buffered messages, and a replayed `hello` answered at once starts the
   * activation inside that call, so a later baseline may already be the new
   * parent's. The watch runs from here rather than after `ready`: a prepared
   * Server holds no storage, but it can still be the process a `SIGKILL`ed
   * Portal left behind, and nothing else would ever tell it to stop. It is
   * unref'd, so it does not keep the process alive on its own.
   */
  private begin(): Promise<void> {
    this.parentWatch.start();
    // onMessage can replay the whole handshake. Observe a close even inside it.
    this.channel.onClose((reason) => {
      this.channelClosed = true;
      if (this.sendingPrepared) {
        this.sendingPrepared.closeReason = reason;
        return;
      }
      this.onChannelClose(reason);
    });
    this.channel.onMessage((raw) => {
      this.onMessage(raw);
    });
    return this.activation.promise;
  }

  /**
   * The parent disappeared. Whatever was opened is closed under the abort
   * budget: the running Server is drained first, a start in flight is released.
   * Before activation nothing was opened, so the activation is failed and the
   * link closed.
   */
  private onParentGone(): void {
    if (this.phase === 'shutting-down') {
      return;
    }
    const reason = 'the parent process is gone';
    this.enterShuttingDown();
    this.logger.error(
      { code: 'IPC_PARENT_GONE', reason },
      'parent process gone; server stopping',
    );
    const target = this.closeTarget;
    if (target !== undefined) {
      void this.abort(target, reason, 'parent-gone');
      return;
    }
    // Before activation there is no storage to drain, but `run()` is
    // parked on `activation.promise`, so rejecting it is what makes the process
    // return instead of outliving the Portal that started it. Closing the link
    // is what lets the event loop empty; without it an orphan lingers.
    this.activation.reject(new ServerChannelClosedError(reason));
    this.closeChannel(reason, 'abort');
  }

  /**
   * Hands the close to the abort. A start it takes over ends here (see
   * `takeOver`). A running Server's activation stays with its `ready` send,
   * which is still on the stack when Portal reacts to `ready` at once: a send
   * that then fails must still end the run as a failed start.
   */
  private abort(
    target: CloseTarget,
    reason: string,
    trigger: StartupAbortTrigger,
  ): Promise<void> {
    if ('startup' in target) {
      this.takeOver(target.startup, trigger, reason);
    }
    return this.shutdown.abort(target, reason);
  }

  /**
   * Ends a start that a stop takes over, in the same turn: the hooks' signal
   * aborts before any other code runs, and the start, which checks `released`
   * between its steps, cannot take one more step, up to sending `ready`, before
   * the close flow resumes from its first `await`. Its activation ends too, so
   * `run()` waits for the completion the stop settles; the stop still bounds
   * the close begun here.
   */
  private takeOver(
    startup: ServerStartup,
    trigger: StartupAbortTrigger,
    reason: string,
  ): void {
    startup.release(trigger, reason);
    this.activation.resolve();
  }

  private onMessage(raw: unknown): void {
    const parsed = parseIpcMessage(raw);
    if (!parsed.ok) {
      // warn, not error: one unreadable message is a rejected input, and
      // dropping it must not take the process (or the rest of the batch) down.
      this.logger.warn(
        { code: 'INVALID_IPC_MESSAGE', reason: parsed.reason },
        'ipc message rejected',
      );
      return;
    }
    const message = parsed.message;
    switch (message.type) {
      case 'hello':
        this.onHello();
        return;
      case 'activate':
        this.onActivate();
        return;
      case 'grant':
      case 'credit':
      case 'revoke':
        try {
          if (
            (this.phase === 'active' || message.type === 'credit') &&
            this.permit?.accept(message)
          )
            return;
          this.logger.warn(
            {
              code: 'UNEXPECTED_IPC_MESSAGE',
              reason: `unexpected ${message.type} for generation ${message.generation}`,
            },
            'ipc message ignored',
          );
        } catch (error) {
          const reason = messageOf(error);
          this.logger.error(
            {
              code: 'WORK_GRANT_FAILED',
              reason,
              generation: message.generation,
            },
            'run permission failed',
          );
          this.onHandlerError(reason);
        }
        return;
      case 'request':
      case 'cancel':
        this.onInput(message);
        return;
      case 'shutdown':
        this.onShutdown(message);
        return;
      case 'notice':
      case 'granted':
      case 'prepared':
      case 'ready':
      case 'result':
      case 'closed':
        // Server-to-Portal types: a Portal that sends one is out of protocol.
        this.logger.warn(
          {
            code: 'UNEXPECTED_IPC_MESSAGE',
            reason: `server received "${message.type}"`,
          },
          'ipc message ignored',
        );
    }
  }

  private onHello(): void {
    if (this.phase !== 'awaiting-hello') {
      // Every launch opens a new channel, so the handshake arrives exactly
      // once per process. A second hello is out of protocol; ignoring it keeps
      // a duplicate from reopening the prepare state or resending a barrier.
      this.logger.warn(
        {
          code: 'UNEXPECTED_IPC_MESSAGE',
          reason: `server received "hello" while ${this.phase}`,
        },
        'ipc message ignored',
      );
      return;
    }
    // Enter the phase before sending: Portal may synchronously answer with activate.
    this.phase = 'preparing';
    this.logger.info(
      { pid: process.pid },
      'server prepared; waiting for activation',
    );
    // A log sink can synchronously close the link before the barrier.
    if (this.phase !== 'preparing') return;
    // Portal can close during delivery, or the logger can close while reporting
    // a failed send. Only a successful send leaves the close to fail activation.
    this.sendingPrepared = {};
    try {
      this.sendBarrier(preparedMessage(process.pid), 'prepared');
    } catch (error) {
      this.phase = 'shutting-down';
      this.activation.reject(error);
    } finally {
      const { closeReason } = this.sendingPrepared;
      this.sendingPrepared = undefined;
      if (closeReason !== undefined) this.onChannelClose(closeReason);
    }
  }

  private onActivate(): void {
    if (this.phase === 'preparing') {
      this.logger.info(
        { pid: process.pid },
        'activation received; starting server',
      );
      // Never let beginStarting overwrite a stop that took over in the log.
      if (this.phase !== 'preparing') return;
      void startAndServe(this.activationDeps()).catch((error: unknown) => {
        this.activation.reject(error);
      });
      return;
    }
    if (this.phase === 'starting') {
      // Storage is already opening; a second activate would start it twice.
      this.logger.debug({}, 'duplicate activation ignored');
      return;
    }
    this.logger.warn(
      {
        code: 'ACTIVATE_IGNORED',
        reason: `activate arrived while ${this.phase}`,
      },
      'ipc message ignored',
    );
  }

  /** The request runner; present once the start attached the running Server. */
  private get runner(): RequestRunner | undefined {
    const target = this.closeTarget;
    return target === undefined ? undefined : runnerOf(target);
  }

  private onInput(message: RequestMessage | CancelMessage): void {
    // An attached runner still owns duplicates, refusals and cancels during shutdown.
    const runner = this.runner;
    if (runner !== undefined) {
      if (message.type === 'request') {
        runner.accept(message);
      } else {
        runner.cancel(message);
      }
      return;
    }
    if (this.preReadyInputLogged) {
      return;
    }
    this.preReadyInputLogged = true;
    if (message.type === 'request') {
      this.logger.warn(
        {
          ...requestLogFields(message),
          code: 'REQUEST_BEFORE_READY',
          phase: this.phase,
          reason: 'no handler can run before the server is ready',
        },
        'request ignored before ready',
      );
      return;
    }
    this.logger.warn(
      {
        requestId: message.requestId,
        cancelCode: message.code,
        code: 'CANCEL_BEFORE_READY',
        phase: this.phase,
        reason: 'no request can be in flight before the server is ready',
      },
      'cancel ignored before ready',
    );
  }

  private onShutdown(message: ShutdownMessage): void {
    if (this.phase === 'shutting-down') {
      // Also reached during an abort or a failed start's cleanup, so the
      // reason must not claim an earlier shutdown.
      this.logger.warn(
        {
          code: 'SHUTDOWN_IN_PROGRESS',
          reason: 'the server is already stopping',
        },
        'shutdown ignored while stopping',
      );
      return;
    }
    const target = this.closeTarget;
    if (target !== undefined) {
      // Only a start is taken over here; a running Server's activation stays
      // with its `ready` send (see `abort`).
      if ('startup' in target) {
        this.enterShuttingDown();
        this.logger.info(
          { pid: process.pid },
          'shutdown requested during activation; stopping the start',
        );
        this.takeOver(
          target.startup,
          'shutdown',
          'shutdown requested during activation',
        );
      }
      this.shutdown.begin(target, message);
      return;
    }
    // Before activation there is no storage to drain or close, so an
    // orderly close is just the announcement and the link.
    this.phase = 'shutting-down';
    this.logger.info(
      { pid: process.pid, activated: false },
      'server shut down before activation; no storage was opened',
    );
    this.sendQuietly({ type: 'closed', reason: 'shutdown' }, 'closed');
    this.closeChannel('shutdown complete', 'shutdown');
    this.completion.resolve();
    this.activation.resolve();
  }

  /**
   * The link closed without `shutdown`. Whatever was opened is closed under
   * the abort budget; before activation nothing was, so failing the activation
   * cannot leave a second writer behind.
   */
  private onChannelClose(reason: string): void {
    if (this.phase === 'shutting-down') {
      // Shutdown, an abort or a failed start already owns the outcome.
      return;
    }
    this.enterShuttingDown();
    const target = this.closeTarget;
    this.logger.error(
      { code: 'IPC_CHANNEL_CLOSED', reason },
      this.runner === undefined
        ? 'ipc channel closed before ready; server stopping'
        : 'ipc channel closed; server stopping',
    );
    if (target !== undefined) {
      void this.abort(target, reason, 'channel-closed');
      return;
    }
    this.activation.reject(new ServerChannelClosedError(reason));
  }

  private onHandlerError(reason: string): void {
    if (this.phase === 'shutting-down') {
      return;
    }
    this.enterShuttingDown();
    const failure = `message handler failed: ${reason}`;
    const target = this.closeTarget;
    if (target !== undefined) {
      void this.abort(target, failure, 'channel-closed');
      return;
    }
    this.closeChannel(failure, 'abort');
    this.activation.reject(new ServerChannelClosedError(failure));
  }

  private enterShuttingDown(): void {
    this.phase = 'shutting-down';
    const target = this.closeTarget;
    if (target) resourcesOf(target).markStopping();
  }

  /**
   * Closes the link once, on whichever path ends the process; a link Portal
   * already closed is not closed again, so a failure is reported only for a
   * close that was needed. The injected channel is outside code, so a close
   * that throws is logged instead of escaping into a message handler or the
   * parent-watch timer.
   */
  private closeChannel(closeReason: string, stage: ChannelCloseStage): void {
    if (this.channelClosed) {
      return;
    }
    this.channelClosed = true;
    try {
      this.channel.close(closeReason);
    } catch (error) {
      this.logger.error(
        { code: 'IPC_CLOSE_FAILED', stage, reason: messageOf(error) },
        'ipc channel could not be closed',
      );
    }
  }

  private activationDeps(): ActivationDeps {
    return {
      options: this.options,
      logger: this.logger,
      shutdown: this.shutdown,
      activation: this.activation,
      beginStarting: (startup) => {
        this.phase = 'starting';
        this.closeTarget = { startup };
      },
      activate: () => {
        this.phase = 'active';
      },
      enterShuttingDown: () => {
        this.enterShuttingDown();
      },
      isActive: () => this.phase === 'active',
      attach: (runtime, runner) => {
        this.closeTarget = { runtime, runner };
        this.permit = new WorkPermit(
          runtime.execution,
          runtime.triggers,
          this.logger,
          (message) => this.sendQuietly(message, message.type),
        );
      },
      sendBarrier: (message, what) => {
        this.sendBarrier(message, what);
      },
      sendQuietly: (message, what) => this.sendQuietly(message, what),
    };
  }

  private sendQuietly(message: IpcMessage, what: string): boolean {
    try {
      this.channel.send(message);
      return true;
    } catch (error) {
      // The link is gone. Portal's replay buffer still holds whatever it never
      // acknowledged, so there is nothing to retry from here.
      this.logger.error(
        { code: 'IPC_SEND_FAILED', reason: messageOf(error) },
        `${what} could not be sent`,
      );
      return false;
    }
  }

  /**
   * Sends a readiness barrier, where a failed send is a startup failure rather
   * than a logged annoyance. Without the barrier Portal never learns this
   * process is usable: it would wait out its start timeout and kill a Server
   * that is holding storage in the `active` phase. The caller decides what to
   * close and rejects the activation with this error.
   */
  private sendBarrier(message: IpcMessage, what: string): void {
    try {
      this.channel.send(message);
    } catch (error) {
      const failure = new ServerStartupError(
        `${what} could not be sent: ${messageOf(error)}`,
      );
      this.logger.error(
        { code: failure.code, reason: failure.reason },
        'server process failed to start',
      );
      throw failure;
    }
  }
}
