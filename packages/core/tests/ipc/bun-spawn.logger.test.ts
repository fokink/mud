import { describe, expect, test } from 'bun:test';
import { mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withDeadline } from '@fokink/mud-test-support';

import { spawnBunServer } from '../../src/ipc/bun-spawn.ts';
import type { LogFields, Logger } from '../../src/logging/types.ts';

const CHILD_EXIT_CODE = 4;

/**
 * The warning requires the parent to observe disconnect before exit. A child
 * timer cannot order those callbacks when the parent is descheduled. Arm the
 * watcher before disconnecting and release it only from the parent's onClose.
 */
function exitGate(exitCode: number) {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'ipc-exit-'));
  const release = join(directory.path, 'exit');
  let disposed = false;
  return {
    entry: `
      const { existsSync, watch } = require('node:fs');
      watch(${JSON.stringify(directory.path)}, () => {
        if (existsSync(${JSON.stringify(release)})) process.exit(${String(exitCode)});
      });
    `,
    release: () => {
      // A kill on timeout can notify onClose after the test has unwound.
      if (!disposed) writeFileSync(release, '');
    },
    [Symbol.dispose]() {
      disposed = true;
      directory.remove();
    },
  };
}

const DISCONNECT_REASON = 'ipc channel disconnected';

const EXIT_TIMEOUT_MS = 2000;

interface WarnCall {
  readonly fields: LogFields;
  readonly message: string;
}

function throwingLogger(warns: WarnCall[]): Logger {
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    error: () => undefined,
    setLevel: () => undefined,
    warn(fields, message) {
      warns.push({ fields, message });
      throw new Error('logger must not escape');
    },
    child() {
      return logger;
    },
  };
  return logger;
}

type SpawnOptions = Bun.Spawn.BaseOptions<'ignore', 'inherit', 'inherit'> & {
  cmd: string[];
};

describe('spawnBunServer', () => {
  test.each([
    ['no reply', 0, undefined],
    ['no reply', 2, undefined],
    ['malformed closed', 0, { type: 'closed' }],
    ['closed', 2, { type: 'closed', reason: 'shutdown' }],
  ] as const)(
    'warns on disconnect after shutdown with %s (exit %i)',
    async (_, exitCode, reply) => {
      using gate = exitGate(exitCode);
      const entry = `
        ${gate.entry}
        process.on('message', message => {
          if (message.type !== 'shutdown') return;
          const reply = ${JSON.stringify(reply)};
          if (reply) process.send(reply);
          process.disconnect();
        });
      `;
      const warns: WarnCall[] = [];
      const server = spawnBunServer({
        command: [process.execPath, '-e', entry],
        logger: throwingLogger(warns),
      });
      server.channel.onClose(gate.release);
      const replies: unknown[] = [];
      server.channel.onMessage((message) => {
        replies.push(message);
      });
      try {
        server.channel.send({ type: 'shutdown', timeoutMs: 1000 });
        const exit = await withDeadline(
          server.exited,
          EXIT_TIMEOUT_MS,
          'server.exited did not settle',
        );
        expect(exit).toEqual({ code: exitCode, signal: null, observed: true });
        expect(replies).toEqual(reply === undefined ? [] : [reply]);
        expect(warns).toHaveLength(1);
        expect(warns[0]?.fields).toMatchObject({
          code: 'IPC_SERVER_EXITED',
          exitCode,
          signal: null,
          reason: DISCONNECT_REASON,
        });
      } finally {
        server.kill();
      }
    },
  );

  test('a throwing logger cannot change the exit path', async () => {
    // `onExit` and the awaited `exited` promise observe the same event, and in
    // this runtime the awaited continuation records first. `IPC_SERVER_EXITED`
    // is logged from the callback, so the wrapper defers the promise
    // `spawnBunServer` awaits until that callback has run: the throw is then
    // raised where a real caller would see it escape the exit handler.
    // `Bun.spawn` is patched for this case only; the bounded exit wait keeps
    // the `finally` below reachable even when no exit event arrives.
    using gate = exitGate(CHILD_EXIT_CODE);
    const originalSpawn = Bun.spawn;
    const exitObserved = Promise.withResolvers<void>();
    let exitHandlerError: unknown;
    Bun.spawn = ((options: SpawnOptions) => {
      const subprocess = originalSpawn({
        ...options,
        onExit: (child, code, signal, error) => {
          try {
            void options.onExit?.(child, code, signal, error);
          } catch (thrown) {
            exitHandlerError = thrown;
          } finally {
            exitObserved.resolve();
          }
        },
      });
      return new Proxy(subprocess, {
        get(target, property) {
          if (property === 'exited') {
            return exitObserved.promise.then(() => target.exitCode);
          }
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }) as unknown as typeof Bun.spawn;

    const warns: WarnCall[] = [];
    try {
      using cleanup = new DisposableStack();
      const server = spawnBunServer({
        command: [
          process.execPath,
          '-e',
          `${gate.entry} process.disconnect();`,
        ],
        logger: throwingLogger(warns),
      });
      cleanup.defer(() => server.kill());
      const records: unknown[] = [];
      server.onExitRecorded((status) => {
        records.push(status);
        throw new Error('listener must not interrupt exit or stderr drain');
      });
      const closes: string[] = [];
      server.channel.onClose((reason) => {
        closes.push(reason);
        gate.release();
      });

      // `server.exited` is served by the patched spawn above. A lost exit event
      // would otherwise hang the case and skip the `finally` that restores
      // `Bun.spawn`; the deadline turns that hang into an ordinary test failure.
      const exit = await withDeadline(
        server.exited,
        EXIT_TIMEOUT_MS,
        'server.exited did not settle',
      );

      expect(exitHandlerError).toBeUndefined();
      expect(warns).toHaveLength(1);
      expect(warns[0]?.fields).toMatchObject({
        code: 'IPC_SERVER_EXITED',
        exitCode: CHILD_EXIT_CODE,
        signal: null,
        reason: DISCONNECT_REASON,
      });

      expect(exit).toEqual({
        code: CHILD_EXIT_CODE,
        signal: null,
        observed: true,
      });
      expect(server.lastExit()).toEqual(exit);
      expect(records).toEqual([exit]);
      expect(server.onExitRecorded((status) => records.push(status))).toBe(
        false,
      );
      expect(records).toEqual([exit]);
      expect(closes).toEqual([DISCONNECT_REASON]);

      // The failed log does not turn killing an already ended process into a
      // new failure mode.
      expect(() => {
        server.kill();
      }).not.toThrow();
    } finally {
      Bun.spawn = originalSpawn;
    }
  });
});
