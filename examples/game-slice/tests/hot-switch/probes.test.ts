import {
  afterEach,
  beforeEach,
  describe,
  expect,
  vi,
  spyOn,
  test,
} from 'bun:test';

import { emptyStats } from '../../hot-switch/clients.ts';
import { createRun } from '../../hot-switch/lifecycle.ts';
import type { RunningPortal } from '../../hot-switch/portal.ts';
import {
  drainCrossProbe,
  probeVersion,
  settleCrossProbe,
  startCrossSwitchProbe,
} from '../../hot-switch/probes.ts';
import * as support from '../../hot-switch/support.ts';
import type { DrillClient, Run } from '../../hot-switch/types.ts';
import { GameClientError } from '../../src/client-lib.ts';
import type { GameClient, GameEvent } from '../../src/client-lib.ts';

/** Shorter than the say, as `PROBE_TIMEOUT_MS` is against `REQUEST_TIMEOUT_MS`. */
const EVENT_WAIT_MS = 5;
const SAY_TIMEOUT_MS = 30;
/** How long a switch request keeps the cross probe unawaited. */
const SWITCH_MS = 30;

interface ProbeCalls {
  readonly call?: () => Promise<unknown>;
  readonly nextEvent?: () => Promise<GameEvent>;
}

function rejectAfter(ms: number, error: Error): Promise<never> {
  return new Promise((_resolve, reject) => {
    setTimeout(() => {
      reject(error);
    }, ms);
  });
}

function eventWaitTimesOut(): Promise<never> {
  return rejectAfter(
    EVENT_WAIT_MS,
    new GameClientError('CLIENT_TIMEOUT', 'no matching event'),
  );
}

function drillClient(
  name: string,
  calls: ProbeCalls,
  queue = new support.SerialQueue(),
): DrillClient {
  const unexpected = (): Promise<never> =>
    Promise.reject(new Error(`${name}: unexpected client call`));
  // The probes use only these two methods; the socket behind them is not needed.
  const client = {
    call: calls.call ?? unexpected,
    nextEvent: calls.nextEvent ?? unexpected,
  } as unknown as GameClient;
  return {
    index: 0,
    name,
    client,
    stats: emptyStats(),
    queue,
    sessionId: `player:${name}`,
    room: 'smithy',
  };
}

function probeRun(): Run {
  const portal: RunningPortal = {
    url: 'ws://127.0.0.1:1/',
    controlUrl: 'http://127.0.0.1:1/switch',
    initialPid: process.pid,
    notePid: () => undefined,
    stop: () => Promise.reject(new Error('the probes never stop the Portal')),
    killNow: () => undefined,
  };
  return createRun('probe-test', 'unused', portal);
}

async function expectProbeFailure(
  message: string,
  task: (run: Run, watcher: DrillClient) => Promise<void>,
): Promise<void> {
  const run = probeRun();
  const watcher = drillClient('watcher', { nextEvent: eventWaitTimesOut });
  using errors = spyOn(support, 'writeError').mockReturnValue(undefined);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    await task(run, watcher);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  expect(unhandled).toEqual([]);
  expect(run.failures.join('\n')).toContain(message);
  expect(errors.mock.calls).toEqual(
    run.failures.map((failure) => [`FAIL ${failure}`]),
  );
}

describe('hot-switch probes', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('a version probe returns the say text its watcher observed', async () => {
    const run = probeRun();
    const anchor = drillClient('anchor', {
      call: () => Promise.resolve({ said: true }),
    });
    const said: GameEvent = {
      eventId: 'e1',
      event: 'room.say',
      payload: { from: 'anchor', text: 'hs-version-0' },
    };
    const watcher = drillClient('watcher', {
      nextEvent: () => Promise.resolve(said),
    });

    expect(
      await probeVersion(run, anchor, watcher, 'v1', 'version probe'),
    ).toBe('hs-version-0');
    expect(run.failures).toEqual([]);
  });

  test('a version probe whose event wait times out before its say does leaves no unhandled rejection', async () => {
    const saying = Promise.withResolvers<void>();
    const retrying = Promise.withResolvers<void>();
    let calls = 0;
    const anchor = drillClient('anchor', {
      call: () => {
        const outcome = rejectAfter(
          SAY_TIMEOUT_MS,
          new GameClientError('CLIENT_TIMEOUT', 'game.say timed out'),
        );
        calls += 1;
        (calls === 1 ? saying : retrying).resolve();
        return outcome;
      },
    });

    await expectProbeFailure(
      'say "hs-version-0" failed',
      async (run, watcher) => {
        const probing = probeVersion(
          run,
          anchor,
          watcher,
          'v1',
          'version probe',
        );
        await saying.promise;
        vi.advanceTimersByTime(SAY_TIMEOUT_MS);
        await retrying.promise;
        vi.advanceTimersByTime(SAY_TIMEOUT_MS);
        expect(await probing).toBe('');
      },
    );
  });

  test('a cross probe whose event wait times out during the switch records the miss', async () => {
    const anchor = drillClient('anchor', {
      call: () => Promise.resolve({ said: true }),
    });

    await expectProbeFailure(
      'switch 1: no room.say for the cross-switch probe',
      async (run, watcher) => {
        const cross = startCrossSwitchProbe(run, anchor, watcher);
        vi.advanceTimersByTime(SWITCH_MS);
        await settleCrossProbe(run, cross, 'switch 1', 0, Infinity, 'v2');
      },
    );
  });

  test('a cross probe whose say throws during the switch records the failure', async () => {
    // A broken queue makes the say itself reject instead of resolving false.
    const queue = {
      run: () => Promise.reject(new Error('say machinery failed')),
      idle: () => Promise.resolve(),
    } as unknown as support.SerialQueue;
    const anchor = drillClient('anchor', {}, queue);

    await expectProbeFailure('say machinery failed', async (run, watcher) => {
      const cross = startCrossSwitchProbe(run, anchor, watcher);
      vi.advanceTimersByTime(SWITCH_MS);
      await drainCrossProbe(cross);
    });
  });
});
