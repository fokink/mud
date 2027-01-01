/**
 * How a raced promise ended. `rejected` is a distinct outcome rather than a
 * boolean, because the callers disagree on what a rejection means: a shutdown
 * step that rejected is a logged failure, while a waiter that only ever
 * resolves treats a rejection as "no longer pending".
 */
export type SettleResult<T> = Settlement<T> | { status: 'timeout' };

type Settlement<T> =
  | { status: 'settled'; value: T }
  | { status: 'rejected'; error: unknown };

/**
 * Subscribe once. Even the promise returned by `then` can inherit the same
 * getter, so neither the deadline nor recovery may subscribe to that chain.
 */
function observe<T>(
  promise: Promise<T>,
  settle: (result: Settlement<T>) => void,
): void {
  try {
    void promise.then(
      (value) => settle({ status: 'settled', value }),
      (error: unknown) => settle({ status: 'rejected', error }),
    );
  } catch (error) {
    settle({ status: 'rejected', error });
  }
}

/**
 * The deadline ends only the wait. The original subscription still consumes a
 * late rejection and runs `onSettled` at raw settlement, never on timeout.
 */
export function settleWithin<T>(
  promise: Promise<T>,
  ms: number,
  onSettled?: () => void,
): Promise<SettleResult<T>> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ status: 'timeout' }), ms);
    observe(promise, (result) => {
      clearTimeout(timer);
      try {
        onSettled?.();
        resolve(result);
      } catch (error) {
        resolve({ status: 'rejected', error });
      }
    });
  });
}

export type BoundedSendResult = SettleResult<void>;

/** Only a timed-out serialized write needs a fence for its late settlement. */
type WriteResult =
  | Settlement<void>
  | { status: 'timeout'; settled: Promise<void> };

/**
 * The deadline state of the one write a serialized writer has in flight.
 * `resolve` ends the write turn's wait; `deadline` is what the armed timer
 * checks, so a timer inherited from an earlier write can tell "early fire" from
 * "this write's bound elapsed".
 */
interface Flight {
  readonly deadline: number;
  readonly resolve: (result: WriteResult) => void;
  onLateSettlement?: () => void;
}

/**
 * A lazily-armed single deadline for bounded writes, shared by every
 * write one serialized writer performs. It replaces a fresh `setTimeout` +
 * `Promise.race` per write: the timer is armed when the first bounded write of
 * a busy stretch needs it and stays armed across the writes that follow, whose
 * deadlines are all later (each write starts after the previous one, so its
 * `start + bound` is later too). The armed timer therefore always fires at or
 * before the in-flight write's deadline: if that deadline has arrived it issues
 * the timeout verdict, otherwise it re-arms for the remainder and keeps
 * waiting — a hung write still gets its verdict at exactly its own bound,
 * while writes that settle need no timer work at all.
 *
 * `wait` MUST have at most one caller at a time: the bound is per serialized
 * writer (a connection's single writer), whose drain turn awaits
 * each request's reply and each event frame to completion before starting the
 * next one. The writer disarms the timer when its drain ends, so an idle
 * writer leaves no timer behind that could hold the process open.
 */
export class WriteBound {
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The deadline `timer` is waiting on. */
  private armedFor: number | undefined;
  private flight: Flight | undefined;

  /**
   * Waits for `pending` to settle or for `ms` to elapse, whichever is first.
   * The send promise is consumed here either way, so a failure that lands after
   * the timeout — including one that arrives never — cannot surface as an
   * unhandled rejection.
   */
  wait(pending: Promise<void>, ms: number): Promise<WriteResult> {
    const deadline = performance.now() + ms;
    if (this.timer === undefined || deadline < this.armedFor!) {
      this.arm(deadline);
    }
    const { promise, resolve } = Promise.withResolvers<WriteResult>();
    const flight: Flight = { deadline, resolve };
    this.flight = flight;
    observe(pending, (result) => {
      if (this.flight === flight) {
        this.flight = undefined;
        flight.resolve(result);
      } else {
        flight.onLateSettlement?.();
      }
    });
    return promise;
  }

  /**
   * Ends the busy stretch: nothing is in flight between drain turns, so the
   * armed deadline guards nothing and would only hold the event loop open.
   */
  disarm(): void {
    if (this.timer === undefined) {
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    this.armedFor = undefined;
  }

  private onExpired(): void {
    this.timer = undefined;
    this.armedFor = undefined;
    const flight = this.flight;
    if (flight === undefined) {
      // The busy stretch ended without a verdict; the next write re-arms.
      return;
    }
    if (performance.now() < flight.deadline) {
      // Fired against a write that started after the armed deadline: wait the
      // remainder of its own bound instead of ending it early.
      this.arm(flight.deadline);
      return;
    }
    this.flight = undefined;
    // Install the fence before the caller resumes: the send may settle in
    // between the timer firing and the writer starting its recovery window.
    const settled = Promise.withResolvers<void>();
    flight.onLateSettlement = settled.resolve;
    flight.resolve({ status: 'timeout', settled: settled.promise });
  }

  private arm(deadline: number): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(
      () => this.onExpired(),
      Math.max(0, deadline - performance.now()),
    );
    this.armedFor = deadline;
  }
}

/**
 * Milliseconds since a `performance.now()` reading, rounded the way every
 * `durationMs` log field is. One helper so the two processes cannot report the
 * same measurement at different precisions.
 */
export function elapsedMs(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}

/**
 * Caps `overrideMs` by `ceilingMs`. Only a smaller usable value wins: the
 * ceiling is the promise already made — the dispatcher's configured timeout or
 * this executor's established portal deadline — so a caller-supplied override
 * may tighten it but never relax it.
 *
 * An unusable override (NaN, zero, negative, Infinity) is ignored rather than
 * propagated: `setTimeout(NaN)` fires on the next tick, so a bad override would
 * otherwise fail every request immediately.
 */
export function tightenTimeout(
  ceilingMs: number,
  overrideMs: number | undefined,
): number {
  if (
    overrideMs === undefined ||
    !Number.isFinite(overrideMs) ||
    overrideMs <= 0
  ) {
    return ceilingMs;
  }
  return Math.min(ceilingMs, overrideMs);
}

/**
 * Keep the shorter ceiling, including fractions of a millisecond. Only the
 * timer delay rounds up; the deadline and the IPC budget must not. The 1ms
 * fallback is for an invalid minimum, not a floor for valid budgets.
 */
export function effectiveTimeoutMs(
  portalTimeoutMs: number,
  declaredMaxDurationMs: number,
): number {
  const effective = Math.min(portalTimeoutMs, declaredMaxDurationMs);
  return Number.isFinite(effective) && effective > 0 ? effective : 1;
}
