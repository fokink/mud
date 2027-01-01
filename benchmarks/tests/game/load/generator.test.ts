import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { withDeadline } from '@fokink/mud-test-support';

interface RequestFrame {
  id: string;
  method: string;
  payload: { name: string; text: string };
}

/**
 * Each scenario owns its loopback port, coordinator and result directory, so
 * real measurement and drain windows can overlap without sharing state.
 */
async function runLoopback(
  env: Record<string, string>,
  handle: (context: {
    request: RequestFrame;
    ws: Bun.ServerWebSocket;
    sockets: Map<string, Bun.ServerWebSocket>;
    send: (recipient: string, from: string, text: string) => void;
    reply: (room?: string) => void;
  }) => void,
) {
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
        const request: RequestFrame = JSON.parse(String(message));
        if (request.method === 'game.login')
          sockets.set(request.payload.name, ws);
        handle({
          request,
          ws,
          sockets,
          send(recipient, from, text) {
            sockets.get(recipient)?.send(
              JSON.stringify({
                kind: 'event',
                eventId: request.id,
                event: 'room.say',
                payload: { from, text },
              }),
            );
          },
          reply(room = 'square') {
            ws.send(
              JSON.stringify({
                id: request.id,
                ok: true,
                result: { room: { id: room } },
              }),
            );
          },
        });
      },
    },
  });
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      join(import.meta.dir, '../../../game/load/index.ts'),
    ],
    env: {
      ...process.env,
      LOAD_URL: `ws://127.0.0.1:${server.port}/`,
      LOAD_CLIENTS: '2',
      LOAD_SENDERS: '1',
      LOAD_GENERATORS: '1',
      LOAD_RUN_TAG: 'test',
      LOAD_DURATION_SEC: '1',
      LOAD_WARMUP_SEC: '0',
      LOAD_MODE: 'realistic',
      LOAD_MIX: 'say:1',
      LOAD_THINK_MS: '70000',
      LOAD_ROOM_SIZE: '10',
      LOAD_KEEP: '0',
      LOAD_SERVER_STATS: '1',
      LOAD_RESOURCE_JSONL: '',
      REQUEST_TIMEOUT_MS: '5000',
      ...env,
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

function runLoad(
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
  const say = scenario === 'say' || scenario === 'missing' || scenario === 'v1';
  let first = true;
  return runLoopback(
    {
      LOAD_SENDERS: warmup && !say ? '2' : '1',
      LOAD_GENERATORS: say ? '2' : '1',
      LOAD_WARMUP_SEC: warmup ? '1' : '0',
      LOAD_MIX: say ? 'say:1' : 'look:1',
      LOAD_THINK_MS: warmup && scenario !== 'no-commands' ? '100' : '70000',
    },
    ({ request, ws, sockets, send, reply }) => {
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
        const { text } = request.payload;
        if (scenario === 'v1') {
          send('load-1-0', 'load-0-0', text);
          if (first) send('load-1-0', 'load-0-0', '[v3] warmup');
          first = false;
        } else {
          send('load-1-0', 'load-0-0', `[v2] ${text}`);
          send('load-1-0', 'load-0-0', `[v3] ${text}`);
          send('load-1-0', 'other', text);
          send('load-1-0', 'load-0-0', text.replace('|test|', '|other|'));
        }
      }
      reply();
    },
  );
}

test.concurrent('warmup holds the window, excludes unparsed events, and invalidates disconnected or empty runs', async () => {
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

test.concurrent('idle listener closes are visible; a long think is cut off at the window and fixed rooms reconcile across generators', async () => {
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

function runEpochReplay(duplicate: boolean) {
  const accepted: string[] = [];
  let moves = 0;
  return runLoopback(
    { LOAD_GENERATORS: '2', LOAD_MIX: 'move:1,say:1', LOAD_THINK_MS: '5' },
    ({ request, ws, send, reply }) => {
      // Only accept three says, a round trip, then one or two more says.
      // The random mix affects retries, never the accepted sequence.
      if (
        request.method === 'game.move' &&
        accepted.length === 3 &&
        moves < 2
      ) {
        moves += 1;
        reply(moves === 1 ? 'market' : 'square');
        return;
      }
      if (
        request.method === 'game.say' &&
        (accepted.length < 3 ||
          (moves === 2 && accepted.length < (duplicate ? 5 : 4)))
      ) {
        const { text } = request.payload;
        accepted.push(text);
        if (accepted.length === 4) {
          for (const index of duplicate ? [0, 1, 2, 3] : [0, 2, 3]) {
            send('load-1-0', 'load-0-0', accepted[index]);
          }
          // The last old-epoch frame arrives during the two-second drain,
          // after the one-second measurement window has closed.
          setTimeout(
            () => send('load-1-0', 'load-0-0', accepted[duplicate ? 0 : 1]),
            1100,
          );
        }
        reply();
        return;
      }
      if (request.method === 'game.say' || request.method === 'game.move') {
        ws.send(
          JSON.stringify({
            id: request.id,
            ok: false,
            error: { code: 'REJECTED', message: 'out of turn' },
          }),
        );
        return;
      }
      reply();
    },
  );
}

test.concurrent.each(['fill', 'duplicate'])(
  'fixed listener reconciles old epochs after a round trip (late %s)',
  async (scenario) => {
    const duplicate = scenario === 'duplicate';
    const { code, out } = await runEpochReplay(duplicate);
    expect(code).toBe(0);
    expect(out).toContain(`sent ${duplicate ? 5 : 4} `);
    expect(out).toContain(`received ${duplicate ? 5 : 4} `);
    expect(out).toContain('late-epoch 1');
    expect(out).toContain(
      duplicate
        ? 'observed sequence gaps 1, duplicates 1'
        : 'observed sequence gaps 0, duplicates 0',
    );
  },
  15_000,
);

test.concurrent('wrong-room arrivals do not cover a missing fixed-room delivery', async () => {
  const { code, out } = await runLoopback(
    { LOAD_CLIENTS: '3', LOAD_ROOM_SIZE: '2' },
    ({ request, send, reply }) => {
      if (request.method === 'game.say')
        send('load-0-2', 'load-0-0', request.payload.text);
      reply(request.method === 'game.move' ? 'market' : 'square');
    },
  );
  expect(code).toBe(0);
  expect(out).toContain('sent 1  failed 0  received 1');
  expect(out).toContain('receiver-moved 1');
  expect(out).toContain('observed sequence gaps 1');
}, 15_000);

test.concurrent.each(['load-9-9', 'load-0-2'])(
  'exclude non-sender %s even when from matches the token',
  async (from) => {
    const { code, out } = await runLoopback(
      { LOAD_CLIENTS: from === 'load-9-9' ? '2' : '3' },
      ({ request, send, reply }) => {
        if (request.method === 'game.say') {
          send(
            'load-0-1',
            from,
            request.payload.text.replace('load-0-0', from),
          );
        }
        reply();
      },
    );
    expect(code).toBe(0);
    expect(out).toContain(
      'sent 1  failed 0  received 0  deliveries/say 0.0  latency ms: no samples',
    );
    expect(out).toContain('unparsed 1');
    expect(out).toContain(
      `observed sequence gaps ${from === 'load-9-9' ? 1 : 2}`,
    );
  },
  15_000,
);

test.concurrent('accept senders in other partitions of an uneven global layout', async () => {
  const { code, out } = await runLoopback(
    { LOAD_CLIENTS: '5', LOAD_SENDERS: '3', LOAD_GENERATORS: '3' },
    ({ request, sockets, send, reply }) => {
      if (request.method === 'game.say') {
        const { text } = request.payload;
        const from = text.split('|')[2];
        for (const recipient of sockets.keys()) {
          if (recipient !== from) send(recipient, from, text);
        }
      }
      reply();
    },
  );
  expect(code).toBe(0);
  expect(out).toContain('sent 3  failed 0  received 12  deliveries/say 4.0');
  expect(out).toContain('observed sequence gaps 0, duplicates 0');
  expect(out).toContain('unparsed 0');
}, 15_000);

test.concurrent('every sender must issue a measured command regardless of generator count', async () => {
  const results = await Promise.all(
    ['1', '2'].map((generators) =>
      runLoopback(
        {
          LOAD_SENDERS: '2',
          LOAD_GENERATORS: generators,
          LOAD_MIX: 'look:1',
          LOAD_WARMUP_SEC: '1',
          LOAD_THINK_MS: '100',
        },
        ({ request, sockets, ws, reply }) => {
          if (
            request.method === 'game.look' &&
            sockets.get('load-0-0') === ws
          ) {
            setTimeout(() => reply(), 2150);
          } else {
            reply();
          }
        },
      ),
    ),
  );
  expect(results.map(({ code }) => code)).toEqual([1, 1]);
  expect(results[0].out).toContain('measured senders 1/2; valid false');
  expect(results[1].out).toContain('measured senders 0/1; valid false');
  expect(results[1].out).toContain('measured senders 1/1; valid true');
  for (const { out, err } of results) {
    expect(out).toContain('valid false');
    expect(out).not.toContain('summary:');
    expect(err).toContain('invalid measurement');
  }
}, 15_000);
