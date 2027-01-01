/**
 * Shutdown order for the minimal Portal, kept separate from `portal.ts` so the
 * failure path is testable without binding ports.
 *
 * A rejected `layer.stop()` must not skip `health.stop(true)`: the HTTP
 * listener would keep the event loop alive after SIGTERM. Both stops are
 * therefore always attempted, and failures are reported in stop order so a
 * later health error cannot mask the layer error.
 */

export interface ShutdownSteps {
  readonly stopLayer: () => Promise<void>;
  readonly stopHealth: () => Promise<void>;
}

export type ShutdownTarget = 'layer' | 'health' | 'control';

export interface ShutdownFailure {
  readonly target: ShutdownTarget;
  readonly error: unknown;
}

export interface ShutdownOutcome {
  /** 0 only when both stops succeeded. */
  readonly exitCode: 0 | 1;
  /** Failed stops in stop order. */
  readonly failures: readonly ShutdownFailure[];
}

export function shutdownPortal(steps: ShutdownSteps): Promise<ShutdownOutcome> {
  return shutdownInOrder([
    ['layer', steps.stopLayer],
    ['health', steps.stopHealth],
  ]);
}

/** The vote Portal stops its control endpoint before the layer instead. */
export async function shutdownInOrder(
  steps: readonly [ShutdownTarget, () => Promise<void>][],
): Promise<ShutdownOutcome> {
  const failures: ShutdownFailure[] = [];
  for (const [target, stop] of steps) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each Portal defines its shutdown order
      await stop();
    } catch (error) {
      failures.push({ target, error });
    }
  }
  return {
    exitCode: failures.length === 0 ? 0 : 1,
    failures,
  };
}
