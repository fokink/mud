import { expect, test } from 'bun:test';
import { createServerExit } from '../../src/ipc/spawn-port.ts';
import type { ServerExitStatus } from '../../src/ipc/spawn-port.ts';

const observed = { code: 4, signal: null, observed: true };
const unobserved = { code: null, signal: null, observed: false };

test('one exit owner publishes once and waits for drain', async () => {
  const exit = createServerExit();
  const { observation } = exit;
  const reports: ServerExitStatus[] = [];
  expect(() => exit.finish()).toThrow(/before recording/);
  expect(observation.lastExit()).toBeUndefined();
  let reentered: boolean | undefined;
  const owner = (status: ServerExitStatus) => {
    reports.push(status);
    reentered = observation.onExitRecorded(() => {});
  };
  expect(observation.onExitRecorded(owner)).toBe(true);
  expect(observation.onExitRecorded(owner)).toBe(false);
  expect(observation.onExitRecorded(() => reports.push(unobserved))).toBe(
    false,
  );
  let settled = false;
  void observation.exited.then(() => {
    settled = true;
    return undefined;
  });
  const status = { ...observed };
  expect(exit.record(status)).toBe(true);
  status.code = 0;
  expect(Object.isFrozen(observation.lastExit())).toBe(true);
  expect(observation.lastExit()).toEqual(observed);
  expect(exit.record(unobserved)).toBe(false);
  expect(reentered).toBe(false);
  expect(observation.onExitRecorded(owner)).toBe(false);
  expect(reports).toEqual([observed]);
  await Promise.resolve();
  expect(settled).toBe(false);
  exit.finish();
  expect(await observation.exited).toEqual(observed);
  expect(observation.onExitRecorded(owner)).toBe(false);
});

test('only the first owner can claim a pre-recorded exit, even during synchronous replay', async () => {
  const exit = createServerExit();
  exit.record(observed);
  const reports: ServerExitStatus[] = [];
  let reentered: boolean | undefined;
  expect(
    exit.observation.onExitRecorded((status) => {
      reports.push(status);
      reentered = exit.observation.onExitRecorded((late) => reports.push(late));
      throw new Error('owner failed');
    }),
  ).toBe(true);
  expect(reentered).toBe(false);
  expect(reports).toEqual([observed]);
  exit.finish();
  expect(await exit.observation.exited).toEqual(observed);
});

test('a rejected owner callback cannot interrupt exit settlement', async () => {
  const exit = createServerExit();
  const reports: ServerExitStatus[] = [];
  expect(
    exit.observation.onExitRecorded((status): unknown => {
      reports.push(status);
      return Promise.reject(new Error('async owner failed'));
    }),
  ).toBe(true);
  expect(exit.record(observed)).toBe(true);
  expect(reports).toEqual([observed]);
  exit.finish();
  expect(await exit.observation.exited).toEqual(observed);
});

test('a reentrant record cannot overwrite the published exit or lift the writer barrier', async () => {
  const exit = createServerExit();
  const reports: ServerExitStatus[] = [];
  exit.observation.onExitRecorded((status) => reports.push(status));
  const accepted = exit.record({
    ...observed,
    get code() {
      exit.record(unobserved);
      return 4;
    },
  });
  expect(accepted).toBe(false);
  expect(reports).toEqual([unobserved]);
  expect(exit.observation.lastExit()).toEqual(unobserved);
  exit.finish();
  expect(await exit.observation.exited).toEqual(unobserved);
});

test('an unreadable exit record revokes service without asserting an exit', async () => {
  const exit = createServerExit();
  const reports: ServerExitStatus[] = [];
  exit.observation.onExitRecorded((status) => reports.push(status));
  expect(
    exit.record({
      ...observed,
      get observed(): never {
        throw new Error('missing exit record');
      },
    }),
  ).toBe(true);
  expect(reports).toEqual([unobserved]);
  exit.finish();
  expect(await exit.observation.exited).toEqual(unobserved);
});
