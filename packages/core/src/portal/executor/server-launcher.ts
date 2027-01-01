import { snapshotExit, UNOBSERVED_EXIT } from '../../ipc/spawn-port.ts';
import type { ServerExitStatus, SpawnedServer } from '../../ipc/spawn-port.ts';
import type { Logger } from '../../logging/types.ts';
import { EXIT_WAIT_TIMEOUT_MS } from '../../shared/budget.ts';
import { settleWithin } from '../../shared/timeout.ts';
import { messageOf } from '../../shared/validation.ts';
import type { ServerState } from './server-slot.ts';

/**
 * The process-lifecycle primitives the Portal side of the split
 * spends on one Server: wrapping a spawn in a `ServerState`, wiring its
 * message/close/exit handlers, and the bounded waits and quiet kills the start,
 * switch, crash and close paths share.
 *
 * Kept apart from the executor so the decisions stay there: nothing here reads
 * a status or a "current Server", nothing imports the executor, and every
 * caller-specific fact (the generation to stamp, the wait to spend, the logger)
 * arrives as an argument.
 */

/** What the owner of a process reacts to. */
export interface ServerHandlers {
  /** One raw message from the Server; parsing and dispatch are the caller's. */
  onMessage: (raw: unknown) => void;
  /** Actual exit confirmation is independent of loss-notification deduplication. */
  onExit: () => void;
  /**
   * A record, a channel close or a failed adapter revokes service. Only the
   * owner can decide what the loss means for the current switch.
   */
  onLost: (code: number | null, signal: string | null, reason: string) => void;
}

/**
 * One generation, two independent facts: loss revokes service synchronously;
 * only the normalized exit result can release storage. A generation without a
 * synchronous exit subscription must not even start the handshake.
 */
export class ServerLifecycle {
  private subscribed = false;
  private lossClaimed = false;
  private record?: ServerExitStatus;
  private result?: ServerExitStatus;
  readonly exitPromise: Promise<ServerExitStatus>;
  private readonly closedSignal = Promise.withResolvers<void>();
  /** Either a shutdown acknowledgement or loss wakes the switch, not the writer. */
  readonly closed = this.closedSignal.promise;
  private handlers?: ServerHandlers;

  constructor(private readonly spawned: SpawnedServer) {
    // Subscribe exactly once. A proxy's returned chain can lag the callback
    // indefinitely. Neither that chain nor the adapter's `.catch` is ours.
    this.exitPromise = new Promise<ServerExitStatus>((resolve) => {
      const finish = (status: ServerExitStatus) => {
        if (this.result) return;
        // Latch before reading possibly reentrant status getters.
        this.result = UNOBSERVED_EXIT;
        this.result = snapshotExit(status) ?? UNOBSERVED_EXIT;
        resolve(this.result);
        this.confirm();
      };
      const fail = () => finish(UNOBSERVED_EXIT);
      try {
        const source = spawned.exited;
        const chain: unknown = source.then(finish, fail);
        // A defective async `then` can reject instead of calling either
        // callback. Observe failure only; never await or adopt its value.
        if (chain !== source) void Promise.resolve(chain).catch(fail);
      } catch {
        fail();
      }
    });
  }

  get state() {
    if (this.result) return this.result.observed ? 'exited' : 'unknown';
    if (this.record) return this.record.observed ? 'exit-recorded' : 'unknown';
    if (!this.subscribed) return 'unknown';
    return this.lossClaimed ? 'closed' : 'running';
  }

  get running(): boolean {
    return this.state === 'running';
  }

  get exited(): boolean {
    return this.state === 'exited';
  }

  async waitForClosed(waitMs: number): Promise<void> {
    if (this.running) await settleWithin(this.closed, waitMs);
  }

  /** A recorded exit needs no defensive kill, but still holds the writer gate. */
  get needsKill(): boolean {
    return this.state !== 'exit-recorded' && this.state !== 'exited';
  }

  /** Claim loss once, before any kill, channel call or diagnostic can re-enter. */
  close(): boolean {
    if (this.lossClaimed) return false;
    this.lossClaimed = true;
    this.closedSignal.resolve();
    return true;
  }

  /**
   * Log data never flows into the writer gate or the slot. A broken adapter
   * (including a record it failed to publish) is a fault, not a live process.
   */
  exitLog(
    onFault: () => void,
  ): { exitCode: number | null; signal: string | null } | undefined {
    try {
      const info = this.spawned.lastExit();
      if (info === undefined) return undefined;
      const record = snapshotExit(info);
      if (record && (!record.observed || !this.running)) {
        return { exitCode: record.code, signal: record.signal };
      }
    } catch {
      // A throwing diagnostic must not escape or stand in for a missing record.
    }
    if (this.running) onFault();
    return undefined;
  }

  private report(info: ServerExitStatus): void {
    this.handlers?.onLost(
      info.code,
      info.signal,
      info.observed
        ? 'server process exited'
        : 'server exit could not be observed',
    );
  }

  private confirm(): void {
    if (!this.result || !this.handlers) return;
    // A broken source can settle without a synchronous record. Hand off the
    // loss in this very callback; do not introduce another continuation gap.
    if (!this.record) this.report(this.result);
    if (this.result.observed) this.handlers.onExit();
  }

  attach(handlers: ServerHandlers): void {
    this.handlers = handlers;
    if (this.result) {
      this.confirm();
      return;
    }
    // The record precedes even a synchronous channel close and can precede
    // stderr drain by an arbitrary amount. Never infer it from promise timing.
    try {
      const registered: unknown = this.spawned.onExitRecorded((status) => {
        if (this.record || this.result) return;
        this.record = UNOBSERVED_EXIT;
        this.record = snapshotExit(status) ?? UNOBSERVED_EXIT;
        this.report(this.record);
      });
      // A prior claimant can re-enter before us. Never handshake without
      // exclusive ownership, even if the adapter has no exit to report yet.
      this.subscribed = registered === true;
      if (typeof registered !== 'boolean') {
        // Consume a broken async registration without waiting for it.
        void Promise.resolve(registered).catch(() => undefined);
      }
    } catch {
      // The subscription itself is an external call, including its getter.
    }
    if (!this.subscribed)
      handlers.onLost(null, null, 'server exit subscription unavailable');
  }
}

/** Each spawn is adapted once, before either handshake starts. */
export function buildServer(
  spawned: SpawnedServer,
  generation: number,
): ServerState {
  const lifecycle = new ServerLifecycle(spawned);
  return {
    generation,
    lifecycle,
    channel: spawned.channel,
    kill: () => {
      spawned.kill();
    },
    stderrTail: () => spawned.stderrTail?.(),
    handshakePhase: 'before-hello',
    ready: false,
    pid: undefined,
    retiring: false,
    declaredMaxDurationMs: undefined,
    shutdownSent: false,
  };
}

/** Install both loss paths before the handshake, including for staged processes. */
export function attachServer(
  server: ServerState,
  handlers: ServerHandlers,
): void {
  server.lifecycle.attach(handlers);
  server.channel.onMessage(handlers.onMessage);
  server.channel.onClose((reason) => handlers.onLost(null, null, reason));
}

/** Only a positive exit result releases the writer; timeout retains the reference. */
export async function waitForExit(
  server: ServerState,
  logger: Logger,
): Promise<boolean> {
  if (server.lifecycle.exited) return true;
  const outcome = await settleWithin(
    server.lifecycle.exitPromise,
    EXIT_WAIT_TIMEOUT_MS,
  );
  if (outcome.status === 'settled' && outcome.value.observed) return true;
  logger.warn(
    { pid: server.pid, timeoutMs: EXIT_WAIT_TIMEOUT_MS },
    'server process did not exit within the wait; it may still be running',
  );
  return false;
}

/**
 * Confirms a process is gone with one bounded wait → kill → wait. True only
 * when an exit was observed; false leaves the caller holding the reference,
 * because neither a sent kill nor a closed channel proves storage was released.
 * `messages` are the caller's own log texts, so each path keeps the
 * line it always had. `stuck` is optional: when omitted, the caller reports the
 * unconfirmed exit structurally (e.g. through a retained process list) instead
 * of a second warn.
 */
export async function ensureExited(
  server: ServerState,
  logger: Logger,
  messages: { kill: string; stuck?: string },
): Promise<boolean> {
  if (await waitForExit(server, logger)) {
    return true;
  }
  logger.warn(
    { pid: server.pid, timeoutMs: EXIT_WAIT_TIMEOUT_MS },
    messages.kill,
  );
  killQuietly(server, logger);
  if (await waitForExit(server, logger)) {
    return true;
  }
  if (messages.stuck !== undefined) {
    logger.warn(
      { pid: server.pid, timeoutMs: EXIT_WAIT_TIMEOUT_MS },
      messages.stuck,
    );
  }
  return false;
}

export function killQuietly(server: ServerState, logger: Logger): void {
  try {
    server.kill();
  } catch (error) {
    logger.warn(
      { pid: server.pid, reason: messageOf(error) },
      'server could not be killed',
    );
  }
}

export function closeChannelQuietly(
  server: ServerState,
  reason: string,
  logger: Logger,
): void {
  try {
    server.channel.close(reason);
  } catch (error) {
    logger.debug({ reason: messageOf(error) }, 'ipc channel close failed');
  }
}
