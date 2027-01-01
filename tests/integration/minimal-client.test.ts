import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { ConnectionLayer, JsonCodec } from '@fokink/mud-core';
import { recordingLogger } from '@fokink/mud-test-support';

import { openPlayersBackend } from '../../examples/minimal/src/backend.ts';
import { playersExtension } from '../../examples/minimal/src/server.ts';
import { ServerStartup } from '../../packages/core/src/server/server-startup.ts';
import { FakeTransport } from '../../packages/core/tests/fixtures/fake-transport.ts';
import { localExecutor } from '../../packages/core/tests/fixtures/local-executor.ts';
import { lastFrame } from '../../packages/core/tests/support/layer-harness.ts';

const CLIENT = join(import.meta.dir, '../../examples/minimal/src/client.ts');

async function runClient(port: number | undefined, timeout = 10_000) {
  if (port === undefined) throw new Error('test server did not bind a port');
  const client = Bun.spawn({
    cmd: [process.execPath, 'run', CLIENT],
    env: { PORTAL_PORT: String(port), PLAYER_NAME: 'demo' },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout,
    killSignal: 'SIGKILL',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    client.exited,
    new Response(client.stdout).text(),
    new Response(client.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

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
    const { exitCode, stdout, stderr } = await runClient(server.port);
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

test.each(['close', 'null player', 'wrong player'])(
  'minimal client rejects %s without waiting for the request timeout',
  async (fault) => {
    const codec = new JsonCodec();
    const methods: string[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request, listener) {
        return listener.upgrade(request)
          ? undefined
          : new Response('upgrade required', { status: 400 });
      },
      websocket: {
        message(socket, raw) {
          const { id, method } = codec.decode(raw);
          methods.push(method);
          if (fault === 'close') {
            socket.close(1000, 'done');
            return;
          }
          const player =
            method === 'player.login'
              ? 'demo'
              : fault === 'null player'
                ? null
                : 'someone else';
          socket.send(
            codec.encode({
              id,
              ok: true,
              result: { sessionId: 'player:demo', player },
            }),
          );
        },
      },
    });
    try {
      const { exitCode, stderr } = await runClient(server.port, 2000);
      expect(exitCode).toBe(1);
      expect(methods).toEqual(
        fault === 'close'
          ? ['player.login']
          : ['player.login', 'player.whoami'],
      );
      expect(stderr).toContain(
        fault === 'close' ? 'connection closed' : 'player',
      );
      expect(stderr).not.toContain('timed out');
    } finally {
      await server.stop(true);
    }
  },
);

test('minimal client times out a handshake with no response', async () => {
  const response = Promise.withResolvers<Response>();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => response.promise,
  });
  try {
    const { exitCode, stderr } = await runClient(server.port, 8000);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('within 5000ms');
  } finally {
    response.resolve(new Response('done'));
    await server.stop(true);
  }
}, 10_000);

test('minimal client rejects an empty normalized player name before login', async () => {
  const codec = new JsonCodec();
  const methods: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, listener) {
      return listener.upgrade(request)
        ? undefined
        : new Response('upgrade required', { status: 400 });
    },
    websocket: {
      message(_socket, raw) {
        methods.push(codec.decode(raw).method);
      },
    },
  });
  try {
    const client = Bun.spawn({
      cmd: [process.execPath, 'run', CLIENT],
      env: { PORTAL_PORT: String(server.port), PLAYER_NAME: '   ' },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 2000,
      killSignal: 'SIGKILL',
    });
    const [exitCode, stderr] = await Promise.all([
      client.exited,
      new Response(client.stderr).text(),
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('PLAYER_NAME must be a non-empty string');
    expect(methods).toEqual([]);
  } finally {
    await server.stop(true);
  }
});

test('minimal login ignores a legacy row whose Session id collides with the new name', async () => {
  await using resources = new AsyncDisposableStack();
  const { logger } = recordingLogger();
  const startup = new ServerStartup({
    logger,
    onFailure: () => undefined,
    options: {
      createBackend: async () => {
        const backend = await openPlayersBackend(':memory:');
        await backend.transaction((tx) =>
          tx.execute(
            'INSERT INTO players (name, session_id, logged_in_at) VALUES (?, ?, ?)',
            ['legacy', 'player:alice:uuid', new Date().toISOString()],
          ),
        );
        return backend;
      },
      extensions: [playersExtension()],
      timeoutMs: 5000,
    },
  });
  resources.defer(() => startup.resources.close(5000));
  const { runtime } = await startup.run();
  const transport = new FakeTransport();
  const layer = new ConnectionLayer({
    logger,
    transport,
    executor: localExecutor(runtime.dispatcher),
  });
  await layer.start();
  resources.defer(() => layer.stop());
  transport.connect('new');
  const loginId = 'new:login';
  await transport.receive(
    'new',
    JSON.stringify({
      id: loginId,
      method: 'player.login',
      payload: { name: 'alice:uuid' },
    }),
  );
  expect(lastFrame(transport, 'new')).toMatchObject({
    id: loginId,
    ok: true,
    result: { player: 'alice:uuid', sessionId: 'player:alice:uuid' },
  });
  const whoamiId = 'new:whoami';
  await transport.receive(
    'new',
    JSON.stringify({ id: whoamiId, method: 'player.whoami' }),
  );
  expect(lastFrame(transport, 'new')).toMatchObject({
    id: whoamiId,
    ok: true,
    result: { player: 'alice:uuid', sessionId: 'player:alice:uuid' },
  });
});

test('same-name minimal login takes over the route instead of leaving a null player', async () => {
  await using resources = new AsyncDisposableStack();
  const { logger } = recordingLogger();
  const startup = new ServerStartup({
    logger,
    onFailure: () => undefined,
    options: {
      createBackend: () => openPlayersBackend(':memory:'),
      extensions: [playersExtension()],
      timeoutMs: 5000,
    },
  });
  resources.defer(() => startup.resources.close(5000));
  const { runtime } = await startup.run();
  const transport = new FakeTransport();
  const layer = new ConnectionLayer({
    logger,
    transport,
    executor: localExecutor(runtime.dispatcher),
  });
  await layer.start();
  resources.defer(() => layer.stop());
  const call = async (connection: string, method: string) => {
    const id = `${connection}:${method}`;
    await transport.receive(
      connection,
      JSON.stringify({ id, method, payload: { name: 'demo' } }),
    );
    const frame = lastFrame(transport, connection);
    expect(frame.id).toBe(id);
    return frame;
  };
  const result = { player: 'demo', sessionId: 'player:demo' };
  transport.connect('a');
  transport.connect('b');
  const loginA = await call('a', 'player.login');
  const loginB = await call('b', 'player.login');
  expect(await call('a', 'player.whoami')).toMatchObject({
    ok: false,
    error: { code: 'AUTH_REQUIRED' },
  });
  expect(await call('b', 'player.whoami')).toMatchObject({ ok: true, result });
  expect(loginA).toMatchObject({ ok: true, result });
  expect(loginB).toMatchObject({ ok: true, result });
});
