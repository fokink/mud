import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { withDeadline } from '@fokink/mud-test-support';

/** Only the first two events arrive, in reverse order, plus one duplicate.
 * The last accepted sends have no subsequent frame to expose their absence. */
test('switch probe recognises v1/v2, rejects unrelated frames and reconciles the tail by send phase', async () => {
  let receiver: Bun.ServerWebSocket | undefined;
  let sender = '';
  let first = '';
  let accepted = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, instance) {
      if (request.method === 'POST') {
        if ((await request.text()) !== JSON.stringify({ version: 'v2' }))
          return new Response(null, { status: 400 });
        return Response.json({ ok: true, durationMs: 53 });
      }
      return instance.upgrade(request)
        ? undefined
        : new Response(null, { status: 400 });
    },
    websocket: {
      message(ws, message) {
        const {
          id,
          method,
          payload,
        }: {
          id: string;
          method: string;
          payload: { name: string; text: string };
        } = JSON.parse(String(message));
        if (method === 'game.login' && payload.name.endsWith('-r'))
          receiver = ws;
        if (method === 'game.login' && payload.name.endsWith('-s'))
          sender = payload.name;
        if (method === 'game.say') {
          const send = (from: string, text: string) =>
            receiver?.send(
              JSON.stringify({
                kind: 'event',
                eventId: id,
                event: 'room.say',
                payload: { from, text },
              }),
            );
          if (accepted === 0) first = payload.text;
          if (accepted === 1) {
            send(sender, `[v2] ${payload.text}`);
            send(sender, first);
            send(sender, first);
            send('other', first);
            send(sender, '[v3] ' + first);
            send(sender, 'switchevent|unrelated|0');
          }
          accepted += 1;
        }
        ws.send(JSON.stringify({ id, ok: true, result: {} }));
      },
    },
  });
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      join(import.meta.dir, '../../../game/switch/index.ts'),
    ],
    env: {
      ...process.env,
      SWITCH_URL: `ws://127.0.0.1:${server.port}/`,
      SWITCH_CONTROL_URL: new URL('/switch', server.url).href,
      SWITCH_CLIENTS: '1',
      SWITCH_WARMUP_SEC: '1',
      SWITCH_DURATION_SEC: '2',
      SWITCH_INTERVAL_MS: '50',
      SWITCH_EVENTS: '1',
    },
    stdout: 'pipe',
    stderr: 'inherit',
  });
  try {
    const [code, out] = await withDeadline(
      Promise.all([child.exited, new Response(child.stdout).text()]),
      10000,
      'switch probe',
    );
    expect(code).toBe(0);
    expect(accepted).toBeGreaterThan(2);
    expect(out).toContain('summary: switch 53.0 ms');
    expect(out).toContain(
      'room.say event probe (whole run, including warmup and drain)',
    );
    expect(out).toContain(
      `accepted ${accepted}, failed 0; received 3, unparsed 3`,
    );
    expect(out).toContain(
      `observed sequence gaps ${accepted - 2} (by send phase: warmup`,
    );
    expect(out).toContain('duplicates 1');
  } finally {
    if (child.exitCode === null) child.kill();
    await server.stop(true);
  }
}, 15000);
