import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { JsonCodec } from 'mud-framework-core';

test('the minimal client waits for the login response across events and unknown frames', async () => {
  const codec = new JsonCodec();
  const methods: string[] = [];
  const session = { player: 'demo', sessionId: 'player:demo:1' };
  let connections = 0;
  let loggedOut = false;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, listener) {
      return listener.upgrade(request)
        ? undefined
        : new Response('upgrade required', { status: 400 });
    },
    websocket: {
      open() {
        connections += 1;
      },
      message(socket, raw) {
        const { id, method } = codec.decode(raw);
        methods.push(method);
        if (method === 'player.login') {
          socket.send('{"kind":"event","eventId":"e:0","event":"news"}');
          socket.send('{"kind":"future"}');
          // A future kind must not claim the login, even with a matching id and ok.
          socket.send(
            JSON.stringify({
              kind: 'future',
              id,
              ok: true,
              result: { sessionId: 'wrong' },
            }),
          );
          socket.send(JSON.stringify({ kind: null, id, ok: true }));
          socket.send('not JSON');
          socket.send(new Uint8Array([1, 2]));
          socket.send('{}');
          socket.send(JSON.stringify({ id, ok: false }));
        }
        if (loggedOut) {
          socket.send(
            codec.encode({
              id,
              ok: false,
              error: { code: 'AUTH_REQUIRED', message: 'login required' },
            }),
          );
        } else if (method === 'player.logout') {
          loggedOut = true;
          socket.send(codec.encode({ id, ok: true, result: { loggedOut } }));
        } else {
          socket.send(codec.encode({ id, ok: true, result: session }));
        }
      },
    },
  });
  try {
    const client = Bun.spawn({
      cmd: [
        process.execPath,
        'run',
        join(import.meta.dir, '../../examples/minimal/src/client.ts'),
      ],
      env: { PORTAL_PORT: String(server.port), PLAYER_NAME: 'demo' },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 10_000,
      killSignal: 'SIGKILL',
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      client.exited,
      new Response(client.stdout).text(),
      new Response(client.stderr).text(),
    ]);
    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
    expect(connections).toBe(1);
    expect(methods).toEqual([
      'player.login',
      'player.whoami',
      'player.logout',
      'player.whoami',
    ]);
    expect(stdout).toContain(`client: login -> ${JSON.stringify(session)}`);
    expect(stdout).toContain('client: whoami after logout -> AUTH_REQUIRED');
    expect(stdout).toContain('client: sequence completed');
  } finally {
    await server.stop(true);
  }
}, 15_000);
