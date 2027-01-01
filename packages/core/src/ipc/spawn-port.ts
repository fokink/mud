import type { IpcChannel } from './channel.ts';

/** A snapshot of the best-effort Portal stderr mirror's health. */
export interface StderrMirrorStatus {
  readonly state: 'active' | 'closing' | 'closed' | 'failed';
  readonly droppedChunks: number;
  readonly droppedBytes: number;
  readonly failure?: string;
}

/**
 * How a Server process ended. `observed` is false when the exit could not be
 * determined (a failed waitpid): `code` and `signal` are then `null` because
 * nothing was seen, not because the process exited without them. Callers must
 * treat an unobserved exit as "the process may still be alive".
 */
export interface ServerExitStatus {
  readonly code: number | null;
  readonly signal: string | null;
  readonly observed: boolean;
}

export const UNOBSERVED_EXIT: ServerExitStatus = Object.freeze({
  observed: false,
  code: null,
  signal: null,
});

/** Never keep adapter accessors or accept a truthy value as exit proof. */
export function snapshotExit(
  info: ServerExitStatus,
): ServerExitStatus | undefined {
  try {
    const { observed, code, signal } = info;
    if (
      typeof observed === 'boolean' &&
      (code === null || Number.isInteger(code)) &&
      (signal === null || typeof signal === 'string') &&
      (observed || (code === null && signal === null))
    ) {
      return Object.freeze({ observed, code, signal });
    }
  } catch {
    // Custom spawns may report an unreadable exit, including throwing getters.
  }
  return undefined;
}

/**
 * One Server process plus the channel that talks to it. A channel close does
 * not mean the process is gone: only `exited` resolving with `observed: true`
 * releases the writer barrier, and the two race, so a ServerState is the
 * identity used to make crash handling happen at most once per process.
 *
 * This is the port the executor depends on, not an implementation detail of it:
 * a spawn can come from `Bun.spawn`, `child_process`, a container or a remote
 * link, so the contract lives beside the channel it carries rather than inside
 * the consumer that happens to use it first.
 */
export interface SpawnedServer {
  channel: IpcChannel;
  /**
   * Resolves once the child process is gone, or once that cannot be observed.
   * A spawn that captures stderr resolves it only once its tail is final.
   */
  exited: Promise<ServerExitStatus>;
  /**
   * Exclusive Portal owner, not a multicast event. The first registration
   * synchronously replays any existing record and returns true. Reject all
   * later claims with false, even during replay or after `exited`. Wrappers
   * must forward this method untouched; observe `exited` for diagnostics.
   *
   * Notify the owner synchronously once, including for an unobservable exit,
   * before any other exit observer, exit-driven close, drain or settlement.
   * Independent disconnects may come first. A record revokes service, not the
   * writer gate. Portal rejects an unavailable owner slot before hello.
   */
  onExitRecorded(notify: (status: ServerExitStatus) => void): boolean;
  /**
   * Pure, non-throwing log snapshot. `undefined` means no record yet. Neither
   * the presence nor the absence of a diagnostic proves the process is safe
   * to reuse or replace. An unreadable or inconsistent adapter fails closed.
   */
  lastExit(): ServerExitStatus | undefined;
  /**
   * The captured stderr tail, and its only channel; absent when the spawn does
   * not capture. Every call returns a frozen snapshot of the lines so far. Once
   * `exited` has resolved it returns the final tail, drained from the pipe,
   * which no longer changes. A startup failure's real cause (a syntax error, a
   * missing module) otherwise exists only on the Portal's console.
   */
  stderrTail?: () => readonly string[];
  /** A frozen snapshot of Portal stderr mirror health and dropped output. */
  stderrMirrorStatus?: () => StderrMirrorStatus;
  /** Forcible termination, used when graceful shutdown stalls. */
  kill(): void;
}

/**
 * One-shot source for a custom spawn. Spread only `observation` into the
 * handle. Call record at process exit, then finish once stderr is final. A
 * second exit report cannot overwrite the first or end its drain early.
 */
export function createServerExit() {
  const exit = Promise.withResolvers<ServerExitStatus>();
  // Release the callback after notification, but never reopen its slot.
  let claimed = false;
  let owner: ((status: ServerExitStatus) => void) | undefined;
  let recorded: ServerExitStatus | undefined;

  function notify(status: ServerExitStatus): void {
    const listener = owner;
    if (!listener) return;
    owner = undefined;
    try {
      const result: unknown = listener(status);
      // A listener typed void can still be async. Never wait for it.
      if (result !== undefined)
        void Promise.resolve(result).catch(() => undefined);
    } catch {
      // A failed callback must not interrupt drain or leave `exited` pending.
    }
  }

  const observation: Pick<
    SpawnedServer,
    'exited' | 'lastExit' | 'onExitRecorded'
  > = {
    exited: exit.promise,
    lastExit: () => recorded,
    onExitRecorded(listener) {
      if (claimed) return false;
      claimed = true;
      owner = listener;
      if (recorded) notify(recorded);
      return true;
    },
  };
  return {
    observation,
    record(info: ServerExitStatus): boolean {
      if (recorded) return false;
      const status = snapshotExit(info) ?? UNOBSERVED_EXIT;
      // The caller's status getters may have published an earlier record.
      if (recorded) return false;
      // No external code may run between publishing the snapshot and entering
      // the sole owner. A pre-claimed handle can never pass Portal's handshake.
      recorded = status;
      notify(status);
      return true;
    },
    finish(): void {
      if (!recorded)
        throw new Error('cannot finish before recording server exit');
      exit.resolve(recorded);
    },
  };
}
