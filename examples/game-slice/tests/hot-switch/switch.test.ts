import { expect, spyOn, test } from 'bun:test';

import { emptyStats } from '../../hot-switch/clients.ts';
import { createRun } from '../../hot-switch/lifecycle.ts';
import * as support from '../../hot-switch/support.ts';
import { runSwitch } from '../../hot-switch/switch.ts';
import type { DrillClient, Run } from '../../hot-switch/types.ts';
import type { GameClient, GameEvent } from '../../src/client-lib.ts';

interface WindowCalls {
  readonly call?: () => Promise<unknown>;
  readonly nextEvent?: () => Promise<GameEvent>;
}

function drillClient(name: string, calls: WindowCalls): DrillClient {
  const unexpected = (): Promise<never> =>
    Promise.reject(new Error(`${name}: unexpected client call`));
  // The switch window uses only these two methods; no socket is needed.
  const client = {
    call: calls.call ?? unexpected,
    nextEvent: calls.nextEvent ?? unexpected,
  } as unknown as GameClient;
  return {
    index: 0,
    name,
    client,
    stats: emptyStats(),
    queue: new support.SerialQueue(),
    sessionId: `player:${name}`,
    room: 'smithy',
  };
}

function switchRun(): Run {
  return createRun('switch-test', 'unused', {
    url: 'ws://127.0.0.1:1/',
    controlUrl: 'http://127.0.0.1:1/switch',
    initialPid: process.pid,
    notePid: () => undefined,
    stop: () => Promise.reject(new Error('the switch never stops the Portal')),
    killNow: () => undefined,
  });
}

test('a switch request refused during the cross-probe delay is reported as an ordinary switch failure', async () => {
  using errors = spyOn(support, 'writeError').mockReturnValue(undefined);
  const run = switchRun();
  const anchor = drillClient('anchor', { call: () => Promise.resolve({}) });
  const observed: GameEvent = {
    eventId: 'e1',
    event: 'room.say',
    payload: { from: 'anchor', text: 'hs-cross-0' },
  };
  const watcher = drillClient('watcher', {
    nextEvent: () => Promise.resolve(observed),
  });
  // Refused at once, so the rejection lands inside the probe delay.
  const refused = spyOn(globalThis, 'fetch').mockRejectedValue(
    new Error('connection refused'),
  );
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  let toPid: number | undefined;
  try {
    toPid = await runSwitch(run, anchor, watcher, 'v1', 'v2', process.pid);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    refused.mockRestore();
  }

  expect(unhandled).toEqual([]);
  expect(toPid).toBeUndefined();
  expect(run.failures).toEqual(['switch 1 (v1 -> v2): connection refused']);
  expect(errors).toHaveBeenCalledWith(`FAIL ${run.failures[0]}`);
  expect(run.windows).toHaveLength(1);
  expect(run.activeSwitch).toBe(0);
});
