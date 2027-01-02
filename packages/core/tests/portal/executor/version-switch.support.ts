import { expect } from 'bun:test';

import type { SpawnedServer } from '../../../src/ipc/spawn-port.ts';
import {
  flushMicrotasks,
  request,
  requestIds,
  successMessage,
} from '../../support/ipc-executor.ts';
import type { FakeServerProcess, Harness } from '../../support/ipc-executor.ts';
import { labelledServer } from '../../support/version-switch.ts';
import type { switchable } from '../../support/version-switch.ts';

export type SwitchHarness = ReturnType<typeof switchable>;
type MissingReply = { silentOnHello: true } | { readyOnActivate: false };

/** Start the switch synchronously; the caller controls when to wait or advance time. */
export function switchWithout(
  h: SwitchHarness,
  reply: 'prepared' | 'ready',
  spawn: (options: MissingReply) => SpawnedServer = (options) =>
    labelledServer(h, 'new', options),
): Promise<void> {
  const options: MissingReply =
    reply === 'prepared' ? { silentOnHello: true } : { readyOnActivate: false };
  return h.executor.switchTo({ spawn: () => spawn(options) });
}

export async function expectOldReply(h: Harness, old: FakeServerProcess) {
  const outcome = h.executor.execute(request({ requestId: 'after' }));
  old.send(successMessage('after', 1, 'still-old'));
  expect(await outcome).toEqual({ ok: true, result: 'still-old' });
}

export async function expectRestartedReply(
  h: Harness,
  restarted: FakeServerProcess,
  result: string,
) {
  const outcome = h.executor.execute(request({ requestId: 'after' }));
  await flushMicrotasks();
  expect(requestIds(restarted)).toContain('after');
  restarted.send(successMessage('after', 1, result));
  expect(await outcome).toEqual({ ok: true, result });
}
