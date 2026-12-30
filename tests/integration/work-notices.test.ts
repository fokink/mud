import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WsTransport } from 'mud-framework-connector-ws';
import {
  ConnectionLayer,
  createJsonLogger,
  IpcExecutor,
  JsonCodec,
} from 'mud-framework-core';
import {
  openClient,
  parseFrame,
  parseJsonLine,
  tempDatabase,
  withDeadline,
} from 'mud-framework-test-support';
import {
  callOnSocket,
  holdHandshake,
  spawnWithCommand,
  waitForFile,
} from './support/two-process-harness.ts';

const url = process.env.MUD_TEST_POSTGRES_URL?.trim();
if ((process.env.CI === 'true' || process.env.CI === '1') && !url)
  throw new Error('MUD_TEST_POSTGRES_URL is required in CI');
const fixture = join(import.meta.dir, 'fixtures', 'work-notices-server.ts');
const deadline = 10000;

for (const database of ['SQLite', 'PostgreSQL'] as const) {
  const spawn = (trace: string) =>
    spawnWithCommand([process.execPath, 'run', fixture, database, trace]);
  describe.skipIf(database === 'PostgreSQL' && !url)(
    `${database} real work notices`,
    () => {
      test('preserves commit and binding on response encoding failure, drains only committed old work and grants after selection', async () => {
        const temp = tempDatabase({ prefix: 'mud-work-notices-' });
        const firstPath = temp.path;
        const secondPath = `${temp.path}.candidate`;
        const first = holdHandshake(spawn(firstPath), 'grant');
        const second = holdHandshake(spawn(secondPath), 'grant');
        const prepared = holdHandshake(second.spawn, 'activate');
        const logs: Record<string, unknown>[] = [];
        const logger = createJsonLogger({
          sink: (line) => logs.push(parseJsonLine(line, 'Portal')),
        });
        const executor = new IpcExecutor({
          spawn: first.spawn,
          timeoutMs: deadline,
          shutdownTimeoutMs: 3000,
          logger,
          maxPendingNotices: 1,
        });
        const transport = new WsTransport({ port: 0, logger });
        const codec = new JsonCodec();
        const layer = new ConnectionLayer({
          transport,
          executor,
          logger,
          codec: {
            decode: (raw) => codec.decode(raw),
            encode: (frame) => {
              if ('ok' in frame && frame.ok && frame.result === 'cannot-encode')
                throw new Error('test response encoding');
              return codec.encode(frame);
            },
          },
        });
        let socket: WebSocket | undefined;
        try {
          const starting = layer.start();
          void starting.catch(() => undefined);
          const grant = await withDeadline(
            first.release,
            deadline,
            'grant withheld',
          );
          expect(readFileSync(firstPath, 'utf8')).toBe('opening\nregistered\n');
          expect(layer.health().ready).toBe(false);
          grant();
          await starting;
          const pid = Number(
            /running (\d+)/.exec(readFileSync(firstPath, 'utf8'))?.[1],
          );
          if (!Number.isSafeInteger(pid) || pid < 1)
            throw new Error('missing active pid');
          socket = await openClient(`ws://127.0.0.1:${transport.port}/`, {
            timeoutMs: deadline,
          });
          const frames: Record<string, unknown>[] = [];
          const notice = Promise.withResolvers<void>();
          socket.addEventListener('message', (message: MessageEvent) => {
            const raw: unknown = message.data;
            if (typeof raw !== 'string' && !(raw instanceof Uint8Array)) return;
            const frame = parseFrame(raw);
            frames.push(frame);
            if (frame.event === 'drained') notice.resolve();
          });
          const reply = await callOnSocket(socket, {
            id: '1',
            method: 'login',
          });
          expect(reply).toMatchObject({
            id: '1',
            ok: false,
            error: { code: 'INTERNAL_ERROR' },
          });
          const probe = await callOnSocket(socket, {
            id: '2',
            method: 'probe',
          });
          expect(probe).toEqual({
            id: '2',
            ok: true,
            result: { session: 's', rows: [{ id: 1 }] },
          });
          expect(
            logs.filter((line) => line.code === 'EVENTS_DROPPED'),
          ).toMatchObject([{ count: 1, reason: 'response-encode-failed' }]);
          process.kill(pid, 'SIGUSR2');
          await waitForFile(
            `${firstPath}.held`,
            deadline,
            'old transaction held',
          );
          expect(frames).toEqual([reply, probe]);
          const switched = executor.switchTo({ spawn: prepared.spawn });
          void switched.catch(() => undefined);
          const activate = await withDeadline(
            prepared.release,
            deadline,
            'replacement prepared',
          );
          expect(existsSync(secondPath)).toBe(false);
          await withDeadline(notice.promise, deadline, 'draining notice');
          expect(frames).toEqual([
            reply,
            probe,
            {
              kind: 'event',
              event: 'drained',
              eventId: expect.stringMatching(/^work:.+#0$/),
              payload: [{ id: 1 }, { id: 4 }],
            },
          ]);
          expect(readFileSync(firstPath, 'utf8')).toContain(
            'WORK_FAILED WORK_CANCELLED\nheld\nstopping\nWORK_STOPPED\ndisposed\n',
          );
          activate();
          const allow = await withDeadline(
            second.release,
            deadline,
            'replacement grant',
          );
          expect(readFileSync(secondPath, 'utf8')).toBe(
            'opening\nregistered\n',
          );
          expect(executor.health().ready).toBe(false);
          allow();
          await switched;
          expect(readFileSync(secondPath, 'utf8')).toContain('running ');
          expect(socket.readyState).toBe(WebSocket.OPEN);
        } finally {
          socket?.close();
          await layer.stop();
          temp.remove();
        }
      }, 60000);
    },
  );
}
