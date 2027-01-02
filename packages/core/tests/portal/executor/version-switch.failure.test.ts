import { describe, expect, vi, test } from 'bun:test';

import { advanceTimersByTime, rejectionOf } from '@fokink/mud-test-support';

import {
  isServerSwitchError,
  ServerSwitchError,
} from '../../../src/portal/executor/switch-failure.ts';
import type { SwitchFailureDetails } from '../../../src/portal/executor/switch-failure.ts';
import { EXIT_WAIT_TIMEOUT_MS } from '../../../src/shared/budget.ts';
import {
  flushMicrotasks,
  flushUntil,
  readyMessage,
  serverAt,
  started,
} from '../../support/ipc-executor.ts';
import type { Harness } from '../../support/ipc-executor.ts';
import {
  labelledServer,
  messagesTo,
  SWITCH_LOST,
  switchable,
} from '../../support/version-switch.ts';
import {
  expectOldReply,
  expectRestartedReply,
  switchWithout,
} from './version-switch.support.ts';
import type { SwitchHarness } from './version-switch.support.ts';

function switchToStuckReplacement(h: SwitchHarness): Promise<void> {
  return switchWithout(h, 'prepared', (options) =>
    labelledServer(h, 'new', { ...options, killExits: false }),
  );
}

function expectUnconfirmedReplacement(h: Harness) {
  const replacement = serverAt(h, 1);
  expect(messagesTo(replacement)).toEqual(['hello']);
  expect(replacement.killCount).toBeGreaterThanOrEqual(1);
  expect(replacement.handle.lastExit()).toBeUndefined();
  return replacement;
}

async function closeWithStuckReplacement(h: Harness) {
  try {
    for (const server of h.servers) server.crash();
    await h.executor.close();
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
}

/** The structured failure of a rejection, failing the test if it carries none. */
async function failureDetails(
  switching: Promise<void>,
): Promise<SwitchFailureDetails> {
  const error = await rejectionOf(switching);
  if (!isServerSwitchError(error)) {
    throw new Error(`expected a ServerSwitchError, got: ${error.message}`);
  }
  return error.details;
}

describe('switchTo failure details', () => {
  test('reports the failure before the old server was touched as still serving', async () => {
    vi.useFakeTimers();
    const h = switchable();
    try {
      const old = await started(h);
      const switching = switchWithout(h, 'prepared', (options) =>
        h.makeServer({ ...options, closeChannelOnExit: true }),
      );
      const failure = failureDetails(switching);
      await advanceTimersByTime(500);
      const details = await failure;

      expect(details.stage).toBe('preparing');
      expect(details.previousServing).toBe(true);
      expect(details.rolledBack).toBe(false);
      expect(details.promoted).toBe(false);
      expect(details.pendingExits).toBe(1);

      expect(old.killCount).toBe(0);
      await expectOldReply(h, old);
      await h.executor.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test('counts an unactivated replacement with an unconfirmed exit when recovery becomes blocked', async () => {
    vi.useFakeTimers();
    const h = switchable();
    try {
      const old = await started(h);
      const switching = switchToStuckReplacement(h);
      old.crash();
      const details = await failureDetails(switching);
      const replacement = expectUnconfirmedReplacement(h);

      vi.advanceTimersByTime(EXIT_WAIT_TIMEOUT_MS + 1);
      await flushMicrotasks();
      expect(h.executor.health()).toEqual({ state: 'blocked', ready: false });
      expect(h.servers).toHaveLength(2);
      expect(details).toMatchObject({
        stage: 'preparing',
        previousServing: false,
        rolledBack: true,
        pendingExits: 1,
      });
      expect(h.logs().find((line) => line.msg === SWITCH_LOST)).toMatchObject({
        pendingExits: 1,
      });

      replacement.crash();
      await advanceTimersByTime(1);
      expect(h.servers).toHaveLength(3);
      expect(details.pendingExits).toBe(1);
    } finally {
      await closeWithStuckReplacement(h);
    }
  });

  test('counts the whole slot after prepared timeout while another live server refuses a retry', async () => {
    vi.useFakeTimers();
    const h = switchable({ startTimeoutMs: 40 });
    try {
      const old = await started(h);
      const switching = switchToStuckReplacement(h);
      const failed = failureDetails(switching);
      await flushMicrotasks();
      vi.advanceTimersByTime(41);
      const details = await failed;
      const replacement = expectUnconfirmedReplacement(h);

      expect(messagesTo(old)).toEqual(['hello', 'activate', 'grant']);
      expect(h.executor.health()).toEqual({ state: 'ready', ready: true });
      const retry = await rejectionOf(
        h.executor.switchTo({ spawn: () => labelledServer(h, 'retry') }),
      );
      expect(retry.message).toMatch(/another live server/);
      expect(isServerSwitchError(retry)).toBe(false);
      expect(h.servers).toHaveLength(2);
      expect(details).toMatchObject({
        stage: 'preparing',
        previousServing: true,
        rolledBack: false,
        pendingExits: 2,
      });

      replacement.crash();
      await flushMicrotasks();
      await h.executor.switchTo({ spawn: () => labelledServer(h, 'retry') });
      expect(h.executor.health()).toEqual({ state: 'ready', ready: true });
      expect(h.servers).toHaveLength(3);
    } finally {
      await closeWithStuckReplacement(h);
    }
  });

  test('reports the failure after the old server retired as rolled back', async () => {
    vi.useFakeTimers();
    const h = switchable({ startTimeoutMs: 40, restartBackoffMs: 1 });
    try {
      await started(h);
      const switching = switchWithout(h, 'ready', (options) =>
        h.makeServer({ ...options, closeChannelOnExit: true }),
      );
      const failure = failureDetails(switching);
      await advanceTimersByTime(40);
      const details = await failure;

      expect(details.stage).toBe('activating');
      expect(details.previousServing).toBe(false);
      expect(details.rolledBack).toBe(true);
      expect(details.promoted).toBe(false);
      expect(details.pendingExits).toBe(0);

      await advanceTimersByTime(1);
      await flushUntil(() => h.servers.length === 3);
      const restarted = serverAt(h, 2);
      restarted.send(readyMessage());
      await expectRestartedReply(h, restarted, 'rolled-back');
      await h.executor.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test('reports the switch as neither serving nor rolled back when close() aborts it', async () => {
    // `close()` owns the cleanup, so a caller must not read the rejection as
    // "retry now": neither the old Server nor a rollback is available.
    const h = switchable({ startTimeoutMs: 5000, shutdownTimeoutMs: 30 });
    await started(h);

    const switching = switchWithout(h, 'prepared');
    const closing = h.executor.close();
    const details = await failureDetails(switching);
    await closing;

    expect(details.rolledBack).toBe(false);
    expect(details.previousServing).toBe(false);
    expect(details.closeAborted).toBe(true);
  });

  test('reports a preparation timeout on the structured switch error', async () => {
    vi.useFakeTimers();
    const h = switchable();
    try {
      await started(h);
      const failure = rejectionOf(switchWithout(h, 'prepared'));
      await advanceTimersByTime(500);
      const error = await failure;

      expect(error).toBeInstanceOf(ServerSwitchError);
      expect(error.message).toMatch(/did not prepare/);
      await h.executor.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test('documents pendingExits as a settlement snapshot of the whole executor slot', async () => {
    const source = await Bun.file(
      new URL(
        '../../../src/portal/executor/switch-failure.ts',
        import.meta.url,
      ),
    ).text();
    const match =
      /\/\*\*((?:[^*]|\*(?!\/))*)\*\/\s*readonly pendingExits: number;/.exec(
        source,
      );
    const comment = match?.[1]
      ?.replaceAll(/\s*\*\s*/g, ' ')
      .replaceAll(/\s+/g, ' ')
      .trim();

    expect(comment).toContain(
      'All processes tracked by the executor slot whose exits are unconfirmed',
    );
    expect(comment).toContain(
      'including the serving Server and replacements that never received `activate`',
    );
    expect(comment).toContain('at settlement');
  });

  test('guards a structured failure by shape as well as class', () => {
    const error = new ServerSwitchError('failed', {
      stage: 'preparing',
      previousServing: true,
      rolledBack: false,
      promoted: false,
      closeAborted: false,
      pendingExits: 0,
    });
    const lookalike = Object.assign(new Error('failed'), {
      name: 'ServerSwitchError',
      details: error.details,
    });

    expect(isServerSwitchError(error)).toBe(true);
    expect(isServerSwitchError(lookalike)).toBe(true);
    expect(isServerSwitchError(new Error('failed'))).toBe(false);
    expect(isServerSwitchError('failed')).toBe(false);
  });
});
