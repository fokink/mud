import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { withDeadline } from '@fokink/mud-test-support';

/** Exercise the real coordinator, go barrier, generator and result parser. */
async function runLoad(
  scenario:
    | 'all'
    | 'one'
    | 'listener'
    | 'say'
    | 'missing'
    | 'v1'
    | 'no-commands',
) {
  const warmup = ['all', 'one', 'v1', 'no-commands'].includes(scenario);
  let first = true;
  const sockets = new Map<string, Bun.ServerWebSocket>();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, instance) {
      return instance.upgrade(request)
        ? undefined
        : new Response(null, { status: 400 });
    },
    websocket: {
      message(ws, message) {
        const request: {
          id: string;
          method: string;
          payload: { name: string; text: string };
        } = JSON.parse(String(message));
        if (request.method === 'game.login')
          sockets.set(request.payload.name, ws);
        if (request.method === 'game.look') {
          if (
            scenario === 'all' ||
            (scenario === 'one' && sockets.get('load-0-0') === ws)
          ) {
            ws.close();
            return;
          }
          if (scenario === 'listener') sockets.get('load-0-1')?.close();
        }
        if (request.method === 'game.say' && scenario !== 'missing') {
          const send = (from: string, text: string) =>
            sockets.get('load-1-0')?.send(
              JSON.stringify({
                kind: 'event',
                eventId: request.id,
                event: 'room.say',
                payload: { from, text },
              }),
            );
          const { text } = request.payload;
          if (scenario === 'v1') {
            send('load-0-0', text);
            if (first) send('load-0-0', '[v3] warmup');
            first = false;
          } else {
            send('load-0-0', `[v2] ${text}`);
            send('load-0-0', `[v3] ${text}`);
            send('other', text);
            send('load-0-0', text.replace('|test|', '|other|'));
          }
        }
        ws.send(
          JSON.stringify({
            id: request.id,
            ok: true,
            result: { room: { id: 'square' } },
          }),
        );
      },
    },
  });
  const say = scenario === 'say' || scenario === 'missing' || scenario === 'v1';
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      join(import.meta.dir, '../../../game/load/index.ts'),
    ],
    env: {
      ...process.env,
      LOAD_URL: `ws://127.0.0.1:${server.port}/`,
      LOAD_CLIENTS: '2',
      LOAD_SENDERS: warmup && !say ? '2' : '1',
      LOAD_GENERATORS: say ? '2' : '1',
      LOAD_RUN_TAG: 'test',
      LOAD_DURATION_SEC: '1',
      LOAD_WARMUP_SEC: warmup ? '1' : '0',
      LOAD_MODE: 'realistic',
      LOAD_MIX: say ? 'say:1' : 'look:1',
      LOAD_THINK_MS: warmup && scenario !== 'no-commands' ? '100' : '70000',
      LOAD_ROOM_SIZE: '10',
      LOAD_KEEP: '0',
      LOAD_SERVER_STATS: '1',
      LOAD_RESOURCE_JSONL: '',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const started = Date.now();
  try {
    const [code, out, err] = await withDeadline(
      Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]),
      10_000,
      'bounded measurement, drain and exit',
    );
    return { code, out, err, elapsed: Date.now() - started };
  } finally {
    if (child.exitCode === null) child.kill();
    await server.stop(true);
  }
}

test('warmup holds the window, excludes unparsed events, and invalidates disconnected or empty runs', async () => {
  const [all, one, empty, v1] = await Promise.all([
    runLoad('all'),
    runLoad('one'),
    runLoad('no-commands'),
    runLoad('v1'),
  ]);
  expect(v1.code).toBe(0);
  expect(v1.out).toContain('unparsed 0');
  expect(v1.out).toContain('deliveries/say 1.0');
  expect(v1.out).toContain('observed sequence gaps 0');
  expect(empty.out).toContain('alive 2/2');
  for (const result of [all, one, empty]) {
    expect(result.elapsed).toBeGreaterThanOrEqual(3000);
    expect(result.code).toBe(1);
    expect(result.err).toContain('invalid measurement');
    expect(result.out).not.toContain('summary:');
  }
  expect(all.out).toContain(
    'senders setup/warmup/measurement 0/2/0, alive 0/2',
  );
  expect(one.out).toContain(
    'senders setup/warmup/measurement 0/1/0, alive 1/2',
  );
}, 15_000);

test('idle listener closes are visible; a long think is cut off at the window and fixed rooms reconcile across generators', async () => {
  const [listener, say, missing] = await Promise.all([
    runLoad('listener'),
    runLoad('say'),
    runLoad('missing'),
  ]);
  expect(listener.code).toBe(1);
  expect(listener.out).toContain(
    'listeners setup/warmup/measurement 0/0/1, alive 0/1',
  );
  expect(listener.err).toContain('invalid measurement');
  expect(say.code).toBe(0);
  expect(say.out).toContain('sent 1  failed 0  received 1  deliveries/say 1.0');
  expect(say.out).toContain('observed sequence gaps 0');
  expect(say.out).toContain('unparsed 2');
  expect(missing.code).toBe(0);
  expect(missing.out).toContain('observed sequence gaps 1');
}, 15_000);
