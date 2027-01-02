import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';

import { parseJsonLine, advanceTimersByTime } from '@fokink/mud-test-support';

import { IpcChannelClosedError } from '../../../src/ipc/channel.ts';
import { parseIpcMessage } from '../../../src/ipc/protocol.ts';
import { createServerExit } from '../../../src/ipc/spawn-port.ts';
import type {
  ServerExitStatus,
  SpawnedServer,
} from '../../../src/ipc/spawn-port.ts';
import { createJsonLogger } from '../../../src/logging/json-logger.ts';
import { IpcExecutor } from '../../../src/portal/executor/ipc-executor.ts';
import { createInMemoryChannelPair } from '../../fixtures/in-memory-channel.ts';
import {
  flushUntil,
  readyMessage,
  request,
} from '../../support/ipc-executor.ts';

describe('IpcExecutor handler fault recovery with in-memory channels', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test.each(['portal', 'server'] as const)(
    '%s fault keeps the writer barrier and spends the replay allowance',
    async (side) => {
      const lines: string[] = [];
      const logger = createJsonLogger({
        level: 'debug',
        sink: (line) => lines.push(line),
      });
      const servers: SpawnedServer[] = [];
      const received: number[][] = [];
      let kills = 0;
      const firstExit = createServerExit();
      const exits: (typeof firstExit)[] = [];
      const executor = new IpcExecutor({
        timeoutMs: 2000,
        startTimeoutMs: 1000,
        shutdownTimeoutMs: 20,
        maxReplays: 1,
        logger,
        spawn: () => {
          const generation = servers.length;
          const [portal, server] = createInMemoryChannelPair({ logger });
          const exit = generation === 0 ? firstExit : createServerExit();
          exits.push(exit);
          const finish = (status: ServerExitStatus): void => {
            if (exit.record(status)) exit.finish();
          };
          const attempts: number[] = [];
          received.push(attempts);
          const handle: SpawnedServer = {
            channel: portal,
            ...exit.observation,
            kill: () => {
              kills += 1;
            },
          };
          if (generation === 0 && side === 'portal') {
            const register = portal.onMessage.bind(portal);
            portal.onMessage = (handler) =>
              register((raw) => {
                const parsed = parseIpcMessage(raw);
                if (parsed.ok && parsed.message.type === 'result') {
                  throw new Error('portal handler broke');
                }
                handler(raw);
              });
          }
          server.onMessage((raw) => {
            const parsed = parseIpcMessage(raw);
            if (!parsed.ok) return;
            const message = parsed.message;
            switch (message.type) {
              case 'hello':
                server.send({ type: 'prepared', pid: 100 + generation });
                return;
              case 'activate':
                server.send(readyMessage(2000, 100 + generation));
                return;
              case 'grant':
                server.send({
                  type: 'granted',
                  generation: message.generation,
                });
                return;
              case 'request':
                attempts.push(message.replayCount);
                if (generation === 0 && side === 'server') {
                  throw new Error('server handler broke');
                }
                server.send({
                  type: 'result',
                  requestId: message.requestId,
                  attemptId: message.attemptId,
                  ok: true,
                  result: 'recovered',
                });
                return;
              case 'shutdown':
                server.send({ type: 'closed', reason: 'shutdown' });
                finish({ code: 0, signal: null, observed: true });
                server.close();
                break;
              case 'notice':
              case 'credit':
              case 'granted':
              case 'revoke':
              case 'cancel':
              case 'closed':
              case 'prepared':
              case 'ready':
              case 'result':
                break;
            }
          });
          servers.push(handle);
          return handle;
        },
      });

      try {
        await executor.start(() => undefined);
        const outcome = executor.execute(request());
        await flushUntil(() => kills === 1);
        expect(servers).toHaveLength(1);
        expect(() => servers[0]?.channel.send({ type: 'hello' })).toThrow(
          IpcChannelClosedError,
        );
        // Give an immediate restart timer a chance to fire while the old
        // writer's exit is still unconfirmed. A kill alone cannot release it.
        await advanceTimersByTime(1);
        expect(servers).toHaveLength(1);
        if (firstExit.record({ code: 1, signal: null, observed: true }))
          firstExit.finish();

        await advanceTimersByTime(1);
        expect(await outcome).toEqual({ ok: true, result: 'recovered' });
        expect(servers).toHaveLength(2);
        expect(received).toEqual([[0], [1]]);
        const logs = lines.map((line) =>
          parseJsonLine(line, 'memory fault log'),
        );
        expect(
          logs.filter((line) => line.code === 'IPC_HANDLER_FAILED'),
        ).toEqual([
          expect.objectContaining({
            level: 'error',
            side,
            reason: `${side} handler broke`,
          }),
        ]);
        expect(
          logs.filter((line) => line.msg === 'server process lost'),
        ).toHaveLength(1);
      } finally {
        // An early restart must not leave close() waiting on a fake exit.
        for (const exit of exits) {
          if (exit.record({ code: 1, signal: null, observed: true }))
            exit.finish();
        }
        await executor.close();
      }
    },
  );
});
