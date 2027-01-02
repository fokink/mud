import { describe, expect, test, vi } from 'bun:test';

import {
  advanceTimersByTime,
  rejectionOf,
  silentLogger,
  withDeadline,
} from '@fokink/mud-test-support';

import { spawnBunServer } from '../../src/ipc/bun-spawn.ts';
import type { IpcMessage } from '../../src/ipc/protocol.ts';
import { IpcExecutor } from '../../src/portal/executor/ipc-executor.ts';
import {
  flushMicrotasks,
  readyMessage,
  successMessage,
} from '../support/ipc-executor.ts';

interface SpawnHooks {
  ipc(message: IpcMessage): void;
  onExit(child: unknown, code: null, signal: null, error: Error): void;
}

describe('Bun exit observation', () => {
  test('drains the final result and closed before closing IPC on immediate exit', async () => {
    // Race a small, already-written batch against exit, without a disconnect
    // handshake or a delay that would give the parent time to read first.
    const replies: IpcMessage[] = [
      successMessage('final', 1, 'done'),
      { type: 'closed', reason: 'shutdown' },
    ];
    const child = `
      process.once('message', () => {
        for (const reply of ${JSON.stringify(replies)}) process.send(reply);
        process.exit(0);
      });
    `;
    const server = spawnBunServer({ command: [process.execPath, '-e', child] });
    const events: unknown[] = [];
    try {
      server.channel.onMessage((message) => events.push(message));
      server.channel.onClose(() => events.push('close'));
      server.channel.send({ type: 'shutdown', timeoutMs: 1000 });
      const exit = await withDeadline(
        server.exited,
        2000,
        'child did not exit',
      );
      expect(exit).toEqual({ code: 0, signal: null, observed: true });
      expect(events).toEqual([...replies, 'close']);
    } finally {
      if (!server.lastExit()?.observed) {
        server.kill();
        // A failed waitpid settles this one-shot promise too. Bound the wait
        // without treating settlement as proof of exit or masking the assertion.
        await withDeadline(
          server.exited,
          2000,
          'child exit observation did not settle after kill',
        );
      }
    }
  });

  test.each(['callback', 'promise'])(
    'a failed waitpid retains the writer barrier (%s first)',
    async (first) => {
      const original = Bun.spawn;
      const wait = Promise.withResolvers<number>();
      const error = new Error('waitpid failed');
      const sent: string[] = [];
      let failWait: (() => void) | undefined;
      // Model both Bun exit sources on the same already-granted process. The
      // cast covers just the spawn overload and child fields under test; the
      // real process-global function is restored in finally.
      Bun.spawn = ((hooks: SpawnHooks) => {
        const child = {
          exited: wait.promise,
          exitCode: null,
          signalCode: null,
          kill() {},
          disconnect() {},
          send(message: IpcMessage) {
            sent.push(message.type);
            if (message.type === 'hello')
              hooks.ipc({ type: 'prepared', pid: 1 });
            if (message.type === 'activate') hooks.ipc(readyMessage(5000, 1));
            if (message.type === 'grant')
              hooks.ipc({ type: 'granted', generation: message.generation });
          },
        };
        failWait = () => hooks.onExit(child, null, null, error);
        return child;
      }) as unknown as typeof Bun.spawn;
      const executor = new IpcExecutor({
        timeoutMs: 1000,
        logger: silentLogger(),
        spawn: () =>
          spawnBunServer({ command: ['test'], logger: silentLogger() }),
      });
      try {
        vi.useFakeTimers();
        await executor.start(() => undefined);
        if (!failWait) throw new Error('not spawned');
        if (first === 'callback') failWait();
        wait.reject(error);
        await flushMicrotasks();
        if (first === 'promise') failWait();
        await advanceTimersByTime(1);
        expect(sent).toEqual(['hello', 'activate', 'grant']);
        expect(executor.health().state).toBe('blocked');
        await rejectionOf(executor.close());
      } finally {
        Bun.spawn = original;
        vi.useRealTimers();
      }
    },
  );
});

const entry = `
  import { runServerProcess } from ${JSON.stringify(new URL('../../src/server/server-process.ts', import.meta.url).href)};
  import { MemoryStorageBackend } from ${JSON.stringify(new URL('../fixtures/memory-backend.ts', import.meta.url).href)};
  import { createJsonLogger } from ${JSON.stringify(new URL('../../src/logging/json-logger.ts', import.meta.url).href)};
  await runServerProcess({
    createBackend: () => new MemoryStorageBackend(), extensions: [], timeoutMs: 1000,
    logger: createJsonLogger({ sink: () => {} }),
  });
  // Normal application cleanup after the Server has sent closed and disconnected.
  await new Promise(resolve => setTimeout(resolve, 30));
`;

test.each(['close', 'switchTo'])(
  '%s allows a disconnected Server entry to finish after closed',
  async (operation) => {
    const warnings: string[] = [];
    const logger = {
      ...silentLogger(),
      warn(_: unknown, message: string) {
        warnings.push(message);
      },
    };
    const spawn = () =>
      spawnBunServer({ command: [process.execPath, '-e', entry], logger });
    const old = spawn();
    const executor = new IpcExecutor({
      spawn: () => old,
      timeoutMs: 1000,
      startTimeoutMs: 2000,
      logger,
    });
    try {
      await executor.start(() => undefined);
      if (operation === 'switchTo') await executor.switchTo({ spawn });
    } finally {
      await executor.close();
    }
    expect(await old.exited).toEqual({ code: 0, signal: null, observed: true });
    expect(warnings).toEqual([]);
  },
);
