import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';

import { advanceTimersByTime, rejectionOf } from 'mud-framework-test-support';

import type { IpcChannel } from '../../../src/ipc/channel.ts';
import { IpcChannelClosedError } from '../../../src/ipc/channel.ts';
import { isServerSwitchError } from '../../../src/portal/executor/switch-failure.ts';
import {
  STDERR_DRAIN_GRACE_MS,
  SWITCH_STDERR_GRACE_MS,
} from '../../../src/shared/budget.ts';
import {
  flushMicrotasks,
  flushUntil,
  preparedMessage,
  readyMessage,
  request,
  requestIds,
  serverAt,
  started,
  successMessage,
} from '../../support/ipc-executor.ts';
import {
  failFirstDeliveryAfterActivate,
  labelledServer,
  messagesTo,
  NEW_PID,
  SWITCH_FAILED,
  SWITCH_LOST,
  SWITCH_ROLLBACK,
  switchable,
} from '../../support/version-switch.ts';

describe('IpcExecutor switchTo', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('keeps the old server serving and rejects when the replacement spawn throws', async () => {
    const h = switchable();
    const old = await started(h);

    const error = await rejectionOf(
      h.executor.switchTo({
        spawn: () => {
          throw new Error('no such binary');
        },
      }),
    );
    expect(error.message).toMatch(/spawn failed/);
    expect(old.killCount).toBe(0);

    // The old process was never told to stop and still answers.
    expect(messagesTo(old)).toEqual(['hello', 'activate', 'grant']);
    const outcome = h.executor.execute(request({ requestId: 'after' }));
    expect(requestIds(old)).toEqual(['after']);
    old.send(successMessage('after', 1, 'still-old'));
    expect(await outcome).toEqual({ ok: true, result: 'still-old' });

    expect(
      h
        .logs()
        .some((line) => line.msg === SWITCH_FAILED && line.level === 'warn'),
    ).toBe(true);
    await h.executor.close();
  });

  test('cleans up the replacement and keeps the old server when prepared never arrives', async () => {
    const h = switchable({ startTimeoutMs: 40 });
    const old = await started(h);

    const failure = rejectionOf(
      h.executor.switchTo({
        spawn: () => labelledServer(h, 'new', { silentOnHello: true }),
      }),
    );
    await flushUntil(() => h.timeline.includes('new:recv:hello'));
    await advanceTimersByTime(40);
    const error = await failure;
    expect(error.message).toMatch(/did not prepare/);

    const replacement = serverAt(h, 1);
    expect(replacement.killCount).toBeGreaterThanOrEqual(1);
    // The old process still holds the storage and was never asked to stop.
    expect(messagesTo(old)).toEqual(['hello', 'activate', 'grant']);
    expect(old.killCount).toBe(0);

    const outcome = h.executor.execute(request({ requestId: 'after' }));
    old.send(successMessage('after', 1, 'still-old'));
    expect(await outcome).toEqual({ ok: true, result: 'still-old' });
    await h.executor.close();
  });

  test('rolls back to the previous spawn when ready never arrives after activate', async () => {
    const h = switchable({ startTimeoutMs: 40 });
    await started(h);

    const failure = rejectionOf(
      h.executor.switchTo({
        // Prepares but never answers `activate` with `ready`.
        spawn: () => labelledServer(h, 'new', { readyOnActivate: false }),
      }),
    );
    await flushUntil(() => h.timeline.includes('new:recv:activate'));
    await advanceTimersByTime(40);
    const error = await failure;
    expect(error.message).toMatch(/did not become ready/);

    // The old process is retired; the framework restarts the previous version
    // through the crash path rather than leaving no Server at all.
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(3);
    const replacement = serverAt(h, 2);
    replacement.send(readyMessage());

    const outcome = h.executor.execute(request({ requestId: 'after' }));
    await flushMicrotasks();
    expect(requestIds(replacement)).toEqual(['after']);
    replacement.send(successMessage('after', 1, 'rolled-back'));
    expect(await outcome).toEqual({ ok: true, result: 'rolled-back' });

    expect(
      h
        .logs()
        .some((line) => line.msg === SWITCH_ROLLBACK && line.level === 'warn'),
    ).toBe(true);
    await h.executor.close();
  });

  test('does not restart the previous version until the activated replacement is gone', async () => {
    // The replacement received `activate` (so it may have opened storage) but
    // never answered `ready`. The restart must wait for its exit, or two
    // processes would briefly write to the same storage.
    const h = switchable({ startTimeoutMs: 40, killExits: false });
    await started(h);

    const failure = rejectionOf(
      h.executor.switchTo({
        spawn: () => labelledServer(h, 'new', { readyOnActivate: false }),
      }),
    );
    await flushUntil(() => h.timeline.includes('new:recv:activate'));
    await advanceTimersByTime(40);
    const error = await failure;
    expect(error.message).toMatch(/did not become ready/);

    // Abandoning it issued a kill, but its exit has not been observed yet.
    const activated = serverAt(h, 1);
    expect(activated.killCount).toBeGreaterThanOrEqual(1);
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(2);

    // Only once the process is gone may the previous version restart.
    activated.crash(0);
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(3);
    serverAt(h, 2).send(readyMessage());
    await flushMicrotasks();
    await h.executor.close();
  });

  test('retains a replacement when activate is delivered before send throws', async () => {
    const h = switchable({ killExits: false });
    await started(h);
    const failure = rejectionOf(
      h.executor.switchTo({
        spawn: () => {
          const handle = labelledServer(h, 'new');
          const channel: IpcChannel = {
            send(message): void {
              handle.channel.send(message);
              if (message.type === 'activate') {
                throw new IpcChannelClosedError('activate delivery uncertain');
              }
            },
            onMessage: (handler) => {
              handle.channel.onMessage(handler);
            },
            onClose: (handler) => {
              handle.channel.onClose(handler);
            },
            close: (reason) => {
              handle.channel.close(reason);
            },
          };
          return { ...handle, channel };
        },
      }),
    );
    await flushUntil(() => h.timeline.includes('new:recv:activate'));
    await advanceTimersByTime(SWITCH_STDERR_GRACE_MS);
    const error = await failure;

    expect(error.message).toMatch(/activate failed/);
    expect(h.logs().find((line) => line.msg === SWITCH_ROLLBACK)).toMatchObject(
      { pendingExits: 1 },
    );
    expect(h.servers).toHaveLength(2);
    serverAt(h, 1).crash();
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(3);
    serverAt(h, 2).send(readyMessage());
    await h.executor.close();
  });

  test('rollback retains an activated replacement after its exit wait times out', async () => {
    const h = switchable({ startTimeoutMs: 40, killExits: false });
    await started(h);
    const switching = h.executor.switchTo({
      spawn: () => labelledServer(h, 'new', { readyOnActivate: false }),
    });
    await flushUntil(() => h.timeline.includes('new:recv:activate'));
    vi.advanceTimersByTime(41);
    await flushMicrotasks();
    expect((await rejectionOf(switching)).message).toMatch(
      /did not become ready/,
    );
    const replacement = serverAt(h, 1);

    vi.advanceTimersByTime(2001);
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(2);

    let closed = false;
    const closing = h.executor.close().then(() => {
      closed = true;
      return undefined;
    });
    await flushMicrotasks();
    expect(closed).toBe(false);
    replacement.crash();
    await flushMicrotasks();
    await closing;
    vi.advanceTimersByTime(5000);
    await flushMicrotasks();
    expect(h.servers).toHaveLength(2);
  });

  test('does not restart until the lost previous process has exited', async () => {
    // The old process lost its link but survived the kill: it may
    // still hold storage, so the rollback restart must wait for its exit like
    // the crash path does, instead of launching a second writer beside it.
    const h = switchable({
      startTimeoutMs: 5000,
      restartBackoffMs: 5,
      killExits: false,
    });
    const old = await started(h);

    const switching = h.executor.switchTo({
      spawn: () =>
        labelledServer(h, 'new', { silentOnHello: true, killExits: true }),
    });
    // A dead link without an exit event: the old process is unreachable and a
    // kill cannot be confirmed, so it must be treated as possibly alive.
    old.closeChannel();

    const error = await rejectionOf(switching);
    expect(error.message).toMatch(/previous server lost/);
    expect(
      h
        .logs()
        .some((line) => line.msg === SWITCH_LOST && line.level === 'warn'),
    ).toBe(true);

    // The kill was issued but its exit was not observed: nothing may launch yet.
    expect(old.killCount).toBeGreaterThanOrEqual(1);
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(2);

    // Only once the old process is confirmed gone may the rollback spawn.
    old.crash(1);
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(3);
    serverAt(h, 2).send(readyMessage());
    await flushMicrotasks();
    await h.executor.close();
  });

  test('settles requests accepted during a failed switch without waiting for the deadline', async () => {
    const h = switchable({ startTimeoutMs: 40 });
    const old = await started(h);

    const buffered = h.executor.execute(request({ requestId: 'buffered' }));
    const failure = rejectionOf(
      h.executor.switchTo({
        spawn: () => labelledServer(h, 'new', { silentOnHello: true }),
      }),
    );
    await flushUntil(() => h.timeline.includes('new:recv:hello'));
    await advanceTimersByTime(40);
    const error = await failure;
    expect(error.message).toMatch(/did not prepare/);

    // The old server is still current; the buffered request reaches it.
    await flushMicrotasks();
    expect(requestIds(old)).toContain('buffered');
    old.send(successMessage('buffered', 1, 'old-after-failure'));
    expect(await buffered).toEqual({ ok: true, result: 'old-after-failure' });
    await h.executor.close();
  });

  test('rolls back when the replacement dies before it prepares', async () => {
    const h = switchable({ startTimeoutMs: 500 });
    const old = await started(h);

    const failure = rejectionOf(
      h.executor.switchTo({
        spawn: () => {
          const handle = labelledServer(h, 'new', { silentOnHello: true });
          const spawned = h.servers.at(-1);
          // Crash the replacement after `hello` is sent, before `prepared`.
          setTimeout(() => {
            spawned?.crash(1);
          }, 0);
          return handle;
        },
      }),
    );
    await advanceTimersByTime(1);
    const error = await failure;
    expect(error.message).toMatch(/replacement/);

    // The old process was never asked to stop and still serves.
    expect(messagesTo(old)).toEqual(['hello', 'activate', 'grant']);
    const outcome = h.executor.execute(request({ requestId: 'after' }));
    old.send(successMessage('after', 1, 'still-old'));
    expect(await outcome).toEqual({ ok: true, result: 'still-old' });
    await h.executor.close();
  });

  test('keeps the old server serving when the replacement exits after prepared', async () => {
    const h = switchable();
    const old = await started(h);

    const switching = h.executor.switchTo({
      spawn: () =>
        h.makeServer({
          label: 'new',
          silentOnHello: true,
          closeChannelOnExit: true,
        }),
    });
    // Same turn: `prepared` resolves the barrier, then the process exits
    // before the switch resumes, so retirement has not started yet.
    const replacement = serverAt(h, 1);
    replacement.send(preparedMessage(NEW_PID));
    replacement.crash(1);

    const error = await rejectionOf(switching);
    expect(messagesTo(old)).toEqual(['hello', 'activate', 'grant']);
    expect(old.killCount).toBe(0);
    if (!isServerSwitchError(error)) {
      throw new Error(`expected a ServerSwitchError, got: ${error.message}`);
    }
    expect(error.details).toMatchObject({
      stage: 'preparing',
      previousServing: true,
      rolledBack: false,
    });
    expect(error.message).toMatch(/replacement server lost/);

    const outcome = h.executor.execute(request({ requestId: 'after' }));
    old.send(successMessage('after', 1, 'still-old'));
    expect(await outcome).toEqual({ ok: true, result: 'still-old' });
    await h.executor.close();
  });

  // The real spawn closes the channel before `exited` settles, so `activate`
  // would throw; with the channel still open it would reach the dead process.
  test.each([
    { channel: 'closed by the exit', closeChannelOnExit: true },
    { channel: 'left open by the exit', closeChannelOnExit: false },
  ] as const)(
    'rolls back without activating a replacement that exits during retirement (channel $channel)',
    async ({ closeChannelOnExit }) => {
      // The old process acknowledges `shutdown` and lingers, which holds the
      // switch in retirement while the replacement exits.
      const h = switchable({ exitOnShutdown: false, restartBackoffMs: 5 });
      const old = await started(h);

      const switching = h.executor.switchTo({
        spawn: () =>
          h.makeServer({
            label: 'new',
            pid: NEW_PID,
            readyOnActivate: true,
            closeChannelOnExit,
          }),
      });
      await flushUntil(() => h.timeline.includes('old:closed'));
      const replacement = serverAt(h, 1);
      replacement.crash(1);
      // The loss has to be recorded while retirement still waits on the old exit.
      await flushMicrotasks();
      old.crash(0);

      const error = await rejectionOf(switching);
      expect(messagesTo(replacement)).toEqual(['hello']);
      if (!isServerSwitchError(error)) {
        throw new Error(`expected a ServerSwitchError, got: ${error.message}`);
      }
      expect(error.details).toMatchObject({
        stage: 'retiring',
        previousServing: false,
        rolledBack: true,
        promoted: false,
      });
      expect(error.message).toMatch(/replacement server lost/);

      await advanceTimersByTime(1);
      expect(h.servers).toHaveLength(3);
      await h.executor.close();
    },
  );

  test('carries the replacement stderr tail into the rejection', async () => {
    // A Server that dies before the handshake is the case the tail exists for:
    // the real cause (a syntax error, a missing module) is on the child's
    // stderr, and a caller must be able to read it from the rejection instead
    // of from the Portal's console.
    const h = switchable({ startTimeoutMs: 500 });
    const old = await started(h);

    const failure = rejectionOf(
      h.executor.switchTo({
        spawn: () => {
          const handle = labelledServer(h, 'new', {
            silentOnHello: true,
            stderrTail: ['error: Unexpected ;', '    at bad.ts:1:19'],
          });
          const spawned = h.servers.at(-1);
          setTimeout(() => {
            spawned?.crash(1);
          }, 0);
          return handle;
        },
      }),
    );
    await advanceTimersByTime(1);
    const error = await failure;

    expect(error.message).toMatch(/replacement server (lost|exited before)/);
    expect(error.message).toContain('error: Unexpected ;');
    expect(error.message).toContain('at bad.ts:1:19');

    // Diagnostics must not change the failure semantics: the old process still
    // serves, exactly as without a tail.
    expect(messagesTo(old)).toEqual(['hello', 'activate', 'grant']);
    expect(old.killCount).toBe(0);
    await h.executor.close();
  });

  test('freezes its own copy of the tail a custom spawn hands out', async () => {
    // `switchTo({spawn})` is an extension point: nothing stops its accessor
    // from handing out an array it keeps changing.
    const h = switchable({ startTimeoutMs: 500 });
    await started(h);
    const lines = ['error: first line'];

    const failure = rejectionOf(
      h.executor.switchTo({
        spawn: () => {
          const handle = labelledServer(h, 'new', { silentOnHello: true });
          const spawned = h.servers.at(-1);
          setTimeout(() => {
            spawned?.crash(1);
          }, 0);
          return { ...handle, stderrTail: () => lines };
        },
      }),
    );
    await advanceTimersByTime(1);
    const error = await failure;
    lines.push('error: late line');

    if (!isServerSwitchError(error)) {
      throw new Error(`expected a ServerSwitchError, got: ${error.message}`);
    }
    expect(error.details.stderrTail).toEqual(['error: first line']);
    expect(Object.isFrozen(error.details.stderrTail)).toBe(true);
    await h.executor.close();
  });

  test('waits for the exit promise before snapshotting the stderr tail', async () => {
    // A descendant holding the pipe makes the drain run out its grace, and the
    // disconnect that wakes the switch can come before the exit report that
    // starts the drain: the line the drain completes must still reach the
    // rejection, the diagnostic it exists to carry.
    const h = switchable({ startTimeoutMs: 500 });
    await started(h);
    const lines = ['error: first line'];
    const switching = rejectionOf(
      h.executor.switchTo({
        spawn: () =>
          h.makeServer({
            label: 'new',
            silentOnHello: true,
            // A real kill is reported later; recording it at once would start
            // the drain at the disconnect.
            killExits: false,
            stderrTail: lines,
            stderrDrainMs: STDERR_DRAIN_GRACE_MS,
          }),
      }),
    );
    const replacement = serverAt(h, 1);
    replacement.closeChannel();
    await flushMicrotasks();
    vi.advanceTimersByTime(1);
    replacement.crash(1);
    // Up to the drain's last millisecond: a switch that stopped waiting has
    // read the tail by now.
    vi.advanceTimersByTime(STDERR_DRAIN_GRACE_MS - 1);
    await flushMicrotasks();
    lines.push('error: last line');
    vi.advanceTimersByTime(1);
    const error = await switching;

    if (!isServerSwitchError(error)) {
      throw new Error(`expected a ServerSwitchError, got: ${error.message}`);
    }
    expect(error.details.stderrTail).toEqual([
      'error: first line',
      'error: last line',
    ]);
    await h.executor.close();
  });

  test('carries the tail captured so far for a replacement killed before its exit is reported', async () => {
    // A replacement abandoned at the prepare timeout is still running and a
    // real kill is reported later, so the rejection is built before any exit
    // is recorded.
    const h = switchable({ startTimeoutMs: 40 });
    await started(h);

    const failure = rejectionOf(
      h.executor.switchTo({
        spawn: () =>
          h.makeServer({
            label: 'new',
            silentOnHello: true,
            killExits: false,
            stderrTail: ['error: still loading'],
          }),
      }),
    );
    await flushUntil(() => h.timeline.includes('new:recv:hello'));
    await advanceTimersByTime(40);
    const error = await failure;
    const replacement = serverAt(h, 1);

    if (!isServerSwitchError(error)) {
      throw new Error(`expected a ServerSwitchError, got: ${error.message}`);
    }
    expect({
      kills: replacement.killCount,
      lastExit: replacement.handle.lastExit(),
      tail: error.details.stderrTail,
    }).toStrictEqual({
      kills: 1,
      lastExit: undefined,
      tail: ['error: still loading'],
    });
    // The kill lands, so `close()` can confirm the exit.
    replacement.crash(1);
    await h.executor.close();
  });

  test('rolls back to the previous version when the old server dies mid-switch', async () => {
    const h = switchable({ startTimeoutMs: 5000, restartBackoffMs: 5 });
    const old = await started(h);

    const switching = h.executor.switchTo({
      spawn: () => labelledServer(h, 'new', { silentOnHello: true }),
    });
    // The old process dies before the switch retires it. There is no previous
    // Server left, so the switch fails and the crash path restarts.
    old.crash(1);

    const error = await rejectionOf(switching);
    expect(error.message).toMatch(/previous server lost/);
    expect(
      h
        .logs()
        .some((line) => line.msg === SWITCH_LOST && line.level === 'warn'),
    ).toBe(true);

    // The replacement that never prepared is cleaned up.
    expect(serverAt(h, 1).killCount).toBeGreaterThanOrEqual(1);

    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(3);
    const restarted = serverAt(h, 2);
    restarted.send(readyMessage());
    await flushMicrotasks();
    const outcome = h.executor.execute(request({ requestId: 'after' }));
    await flushMicrotasks();
    expect(requestIds(restarted)).toContain('after');
    restarted.send(successMessage('after', 1, 'restarted'));
    expect(await outcome).toEqual({ ok: true, result: 'restarted' });
    await h.executor.close();
  });

  test('does not promote a replacement that exited right after ready', async () => {
    // `ready` resolves the barrier, but the process dies before the promotion
    // continuation runs. Promoting it would report success with no live Server
    // behind it; the switch must fail and roll back instead.
    const h = switchable({ startTimeoutMs: 5000, restartBackoffMs: 5 });
    await started(h);

    const switching = h.executor.switchTo({
      spawn: () => labelledServer(h, 'new', { readyOnActivate: false }),
    });
    await flushUntil(() => h.timeline.includes('new:recv:activate'));
    const replacement = serverAt(h, 1);

    // Same tick: the barrier resolves, then the process is gone. Without the
    // promote guard the switch would report success and leave `ready` with no
    // Server behind it, so the assertion that matters is that it rejects.
    replacement.send(readyMessage());
    replacement.crash(1);

    const error = await rejectionOf(switching);
    expect(error.message).toMatch(/replacement/);

    // No Server was left behind: the rollback restarts the previous version.
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(3);
    const restarted = serverAt(h, 2);
    restarted.send(readyMessage());
    await flushMicrotasks();
    const outcome = h.executor.execute(request({ requestId: 'after' }));
    await flushMicrotasks();
    expect(requestIds(restarted)).toContain('after');
    restarted.send(successMessage('after', 1, 'rolled-back'));
    expect(await outcome).toEqual({ ok: true, result: 'rolled-back' });
    await h.executor.close();
  });

  test('fails the switch and restarts when the first flush kills the promoted server', async () => {
    // Promotion happens before `flush()`. A delivery that fails there means the
    // process is already gone, so the switch must not report success: it has to
    // reject and let the crash path restart, instead of leaving `ready` with no
    // Server and no restart timer behind it.
    const h = switchable({ restartBackoffMs: 5 });
    const old = await started(h);

    // Unacknowledged work is what makes the promotion's `flush()` send: the
    // delivery to the just-promoted process is the failing one.
    const buffered = h.executor.execute(request({ requestId: 'in-flight' }));
    await flushMicrotasks();
    expect(requestIds(old)).toEqual(['in-flight']);

    let spawned = 0;
    const switching = h.executor.switchTo({
      spawn: () => {
        spawned += 1;
        const handle = labelledServer(h, spawned === 1 ? 'new' : 'restarted');
        if (spawned !== 1) {
          return handle;
        }
        // The link dies exactly when the promoted process is first sent work.
        return failFirstDeliveryAfterActivate(handle);
      },
    });

    const error = await rejectionOf(switching);
    expect(error.message).toMatch(/lost/);
    expect(
      h.logs().some((line) => line.msg === 'server switch completed'),
    ).toBe(false);

    // The crash path owns recovery: a new process replaces the dead one and
    // serves requests again, so the executor is never left ready-without-server.
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(3);
    const restarted = serverAt(h, 2);
    restarted.send(readyMessage());
    await flushMicrotasks();
    const outcome = h.executor.execute(request({ requestId: 'after' }));
    await flushMicrotasks();
    // The in-flight request is replayed to the new generation, so it
    // precedes the fresh one.
    expect(requestIds(restarted)).toEqual(['in-flight', 'after']);
    restarted.send(successMessage('in-flight', 1, 'replayed'));
    restarted.send(successMessage('after', 2, 'recovered'));
    expect(await buffered).toEqual({ ok: true, result: 'replayed' });
    expect(await outcome).toEqual({ ok: true, result: 'recovered' });
    await h.executor.close();
  });
});
