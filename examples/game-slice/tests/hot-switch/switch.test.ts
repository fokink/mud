import { expect, spyOn, test, vi } from 'bun:test';

import { rejectionOf } from '@fokink/mud-test-support';

import { emptyStats, sayCommand } from '../../hot-switch/clients.ts';
import { CONTROL_TIMEOUT_MS } from '../../hot-switch/config.ts';
import { createRun } from '../../hot-switch/lifecycle.ts';
import { startLoops } from '../../hot-switch/loops.ts';
import * as support from '../../hot-switch/support.ts';
import { requestSwitch, runSwitch } from '../../hot-switch/switch.ts';
import type { DrillClient, Run } from '../../hot-switch/types.ts';
import { GameClientError } from '../../src/client-lib.ts';
import type { GameClient, GameEvent } from '../../src/client-lib.ts';

interface WindowCalls {
  readonly call?: (method: string) => Promise<unknown>;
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

test.each([
  ['anchor', 'game.look'],
  ['anchor', 'game.say'],
  ['fleet', 'game.look'],
  ['fleet', 'game.move'],
])(
  'counts an in-flight %s %s failure during shutdown without sending again',
  async (target, method) => {
    using errors = spyOn(support, 'writeError').mockReturnValue(undefined);
    const run = switchRun();
    const late: string[] = [];
    const clients = ['anchor', 'watcher', 'fleet'].map((name) =>
      drillClient(name, {
        call(command) {
          if (run.stopping) late.push(command);
          if (name === target && command === method) {
            run.stopping = true;
            return Promise.reject(
              new GameClientError('BAD_REQUEST', 'final command'),
            );
          }
          return Promise.resolve({ room: { id: 'square', you: name } });
        },
      }),
    );
    await Promise.all(startLoops(run, clients));
    expect(
      clients.find((client) => client.name === target)?.stats.failures,
    ).toBe(1);
    expect(run.failures).toEqual([
      expect.stringContaining('BAD_REQUEST: final command'),
    ]);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(late).toEqual([]);
  },
);

test('shutdown skips queued commands that have not reached the wire', async () => {
  const run = switchRun();
  const anchor = drillClient('anchor', {});
  const gate = Promise.withResolvers<void>();
  const busy = anchor.queue.run(() => gate.promise);
  const loops = startLoops(run, [anchor, drillClient('watcher', {})]);
  const queued = sayCommand(run, anchor, 'queued', 'id', 'queued');
  run.stopping = true;
  gate.resolve();
  await Promise.all([busy, ...loops]);
  expect(await queued).toBe(false);
  expect(anchor.stats.attempts).toBe(0);
  expect(run.anchorSendTimes.size).toBe(0);
  expect(run.failures).toEqual([]);
});

test('a successful final say still counts towards expected observations', async () => {
  const run = switchRun();
  const anchor = drillClient('anchor', {
    call() {
      run.stopping = true;
      return Promise.resolve({ said: true });
    },
  });
  await sayCommand(run, anchor, 'last', 'id', 'last');
  expect([...run.anchorExpected]).toEqual(['last']);
});

test('control deadline aborts fetch even after headers while reading a stalled body', async () => {
  const body = Promise.withResolvers<string>();
  const reading = Promise.withResolvers<void>();
  const response = new Response();
  using text = spyOn(response, 'text').mockImplementation(() => {
    reading.resolve();
    return body.promise;
  });
  using fetch = spyOn(globalThis, 'fetch').mockResolvedValue(response);
  vi.useFakeTimers();
  try {
    const failure = rejectionOf(requestSwitch(switchRun(), 'v2'));
    await reading.promise;
    vi.advanceTimersByTime(CONTROL_TIMEOUT_MS);
    body.resolve('invalid fallback');
    expect((await failure).message).toContain(
      `timed out after ${CONTROL_TIMEOUT_MS}ms`,
    );
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(text).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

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
