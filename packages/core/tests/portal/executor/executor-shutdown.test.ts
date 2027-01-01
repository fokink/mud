import { describe, expect, test, vi } from 'bun:test';

import type { IpcChannel } from '../../../src/ipc/channel.ts';
import type { IpcMessage } from '../../../src/ipc/protocol.ts';
import { createServerExit } from '../../../src/ipc/spawn-port.ts';
import type { ServerExitStatus } from '../../../src/ipc/spawn-port.ts';
import { createJsonLogger } from '../../../src/logging/json-logger.ts';
import type { ShutdownHost } from '../../../src/portal/executor/executor-shutdown.ts';
import { doClose } from '../../../src/portal/executor/executor-shutdown.ts';
import { buildServer } from '../../../src/portal/executor/server-launcher.ts';
import { ServerSlot } from '../../../src/portal/executor/server-slot.ts';
import type { ServerState } from '../../../src/portal/executor/server-slot.ts';
import type { SwitchOperation } from '../../../src/portal/executor/version-switch.ts';
import { flushMicrotasks } from '../../support/ipc-executor.ts';

const OBSERVED_EXIT: ServerExitStatus = {
  code: 0,
  signal: null,
  observed: true,
};

/** A channel that records the message types the Portal sent to one process. */
function recordingChannel(sent: IpcMessage[]): IpcChannel {
  return {
    send(message): void {
      sent.push(message);
    },
    onMessage: () => {},
    onClose: () => {},
    close: () => {},
  };
}

function serverState({
  channel = recordingChannel([]),
  pid = 1001,
  exit,
}: {
  channel?: IpcChannel;
  pid?: number;
  exit: ReturnType<typeof createServerExit>;
}): ServerState {
  const server = buildServer(
    { channel, kill: () => {}, ...exit.observation },
    1,
  );
  server.lifecycle.attach({
    onMessage() {},
    onLost() {
      server.lifecycle.close();
    },
    onExit() {},
  });
  server.handshakePhase = 'ready';
  server.ready = true;
  server.pid = pid;
  return server;
}

describe('executor shutdown', () => {
  test('shuts the current server down before confirming an abandoned replacement exit', async () => {
    // The step order in `doClose` is the contract, not an implementation detail:
    // the current Server is shut down, and only then is the abandoned
    // replacement's exit confirmed. Swapping the two makes `close()` wait on a
    // possibly lingering replacement before it even asked the current Server to
    // stop. The integration cases only assert the final kill/exit state, so they
    // stay green under that swap (the real orchestration never has a live current
    // Server next to an activated abandoned one). This pins the order at the
    // `doClose` seam, where both steps are observable.
    const order: string[] = [];
    const slot = new ServerSlot<SwitchOperation>();
    slot.beginStart();

    const currentExit = createServerExit();
    let current: ServerState;
    const currentSent: IpcMessage[] = [];
    const currentChannel: IpcChannel = {
      send(message): void {
        currentSent.push(message);
        if (message.type === 'shutdown') {
          order.push('current:shutdown');
          // Model a cooperative Server: it acknowledges and exits at once, so
          // `shutdownServer` does not spend its grace or its kill.
          current.lifecycle.close();
          currentExit.record(OBSERVED_EXIT);
          currentExit.finish();
        }
      },
      onMessage: () => {},
      onClose: () => {},
      close: () => {},
    };
    current = serverState({
      channel: currentChannel,
      exit: currentExit,
      pid: 1001,
    });
    slot.trackSpawning(current);

    const abandonedExit = createServerExit();
    const abandoned = serverState({
      exit: abandonedExit,
      pid: 2002,
    });
    slot.track(abandoned);
    void abandonedExit.observation.exited.then(() => {
      order.push('abandoned:exit');
      return undefined;
    });

    const host: ShutdownHost = {
      logger: createJsonLogger({ level: 'debug', sink: () => {} }),
      slot,
      shutdownTimeoutMs: 50,
      versionSwitch: { abortSwitchForClose: async () => {} },
      ledger: {
        failUndelivered: () => {},
        awaitPendingSettled: async () => {},
        failAllPending: () => {},
        pendingCount: () => 0,
      },
      restart: { clearRestartTimer: () => {}, clearStableClock: () => {} },
      recovery: { clear: () => {}, block: () => {} },
      waiters: {
        clearStartTimer: () => {},
        rejectStart: () => {},
      },
    };

    const closing = doClose(host);
    let observedBeforeExit: string[] = [];
    try {
      await flushMicrotasks();
      observedBeforeExit = [...order];
      expect(abandoned.lifecycle.exited).toBe(false);
      expect(slot.pendingExits).toEqual([abandoned]);
    } finally {
      // Unblock `confirmAbandonedExits` whichever order ran, so the close always
      // settles and the assertion below reports the real ordering.
      abandonedExit.record(OBSERVED_EXIT);
      abandonedExit.finish();
      await closing;
    }

    // The current Server was already told to stop while the abandoned
    // replacement was still unconfirmed: `shutdownServer` ran first.
    expect(observedBeforeExit).toEqual(['current:shutdown']);
    expect(currentSent).toContainEqual({ type: 'shutdown', timeoutMs: 50 });
    expect(order).toEqual(['current:shutdown', 'abandoned:exit']);
    expect(slot.status).toBe('closed');
    expect(abandoned.lifecycle.exited).toBe(true);
    expect(slot.pendingExits).toEqual([]);
  });

  test('caps the shutdown ack wait at the timer ceiling when arming', async () => {
    // The ack wait is derived (`shutdownTimeoutMs` plus the ack slack), not
    // declared: each input passes construction's ceiling check on its own, but
    // the sum can cross it, and Bun clamps the overflow to 1ms — the wait would
    // end at once and kill a Server that was still draining its graceful
    // shutdown. Observe the actual per-generation wait before confirming exit.
    const slot = new ServerSlot<SwitchOperation>();
    slot.beginStart();
    const exit = createServerExit();
    const current = serverState({ exit });
    slot.trackSpawning(current);
    using ack = vi
      .spyOn(current.lifecycle, 'waitForClosed')
      .mockImplementation(async () => {
        exit.record(OBSERVED_EXIT);
        exit.finish();
      });

    const host: ShutdownHost = {
      logger: createJsonLogger({ level: 'debug', sink: () => {} }),
      slot,
      shutdownTimeoutMs: 2 ** 31 - 1,
      versionSwitch: { abortSwitchForClose: async () => {} },
      ledger: {
        failUndelivered: () => {},
        awaitPendingSettled: async () => {},
        failAllPending: () => {},
        pendingCount: () => 0,
      },
      restart: { clearRestartTimer: () => {}, clearStableClock: () => {} },
      recovery: { clear: () => {}, block: () => {} },
      waiters: {
        clearStartTimer: () => {},
        rejectStart: () => {},
      },
    };

    await doClose(host);

    expect(ack.mock.calls).toEqual([[2 ** 31 - 1]]);
  });
});
