// Only for tests that hold the candidate handshake. Keep the Portal wiring
// and switch endpoint in sync with examples/vote/portal.ts.
import { join } from 'node:path';

import { WsTransport } from 'mud-framework-connector-ws';
import {
  ConnectionLayer,
  createJsonLogger,
  IpcExecutor,
  spawnBunServer,
} from 'mud-framework-core';
import type { SpawnedServer } from 'mud-framework-core';

import type { VoteVersion } from '../../../examples/vote/vote.ts';

const SERVER_ENTRY = join(
  import.meta.dir,
  '..',
  '..',
  '..',
  'examples',
  'vote',
  'server.ts',
);
const INITIAL_VERSION: VoteVersion = 'v1';
const portalPort = Number(process.env.PORTAL_PORT ?? 0);
const databasePath = process.env.VOTE_DATABASE_PATH;
const holdCandidate = process.env.VOTE_HOLD_CANDIDATE;

if (
  !Number.isInteger(portalPort) ||
  portalPort < 0 ||
  portalPort > 65535 ||
  databasePath === undefined ||
  databasePath.length === 0
) {
  throw new Error('invalid vote Portal test environment');
}

function spawnServer(version: VoteVersion, spawnNumber: number): SpawnedServer {
  const server = spawnBunServer({
    command: [process.execPath, 'run', SERVER_ENTRY, version],
  });
  if (
    spawnNumber !== 2 ||
    (holdCandidate !== 'hello' && holdCandidate !== 'prepared')
  ) {
    return server;
  }

  if (holdCandidate === 'hello') {
    const send = server.channel.send.bind(server.channel);
    server.channel.send = (message) => {
      if (message.type === 'hello') {
        logger.info({}, 'test vote candidate hello held');
        return;
      }
      send(message);
    };
    return server;
  }

  const onMessage = server.channel.onMessage.bind(server.channel);
  server.channel.onMessage = (handler) => {
    onMessage((message) => {
      if (
        typeof message === 'object' &&
        message !== null &&
        !Array.isArray(message) &&
        (message as { type?: unknown }).type === 'prepared'
      ) {
        logger.info({}, 'test vote candidate prepared held');
        return;
      }
      handler(message);
    });
  };
  return server;
}

const logger = createJsonLogger();
let spawnCount = 0;
const executor = new IpcExecutor({
  maxPendingNotices: 1,
  spawn: () => {
    spawnCount += 1;
    return spawnServer(INITIAL_VERSION, spawnCount);
  },
  timeoutMs: 5000,
  startTimeoutMs: 10_000,
  logger,
});
const transport = new WsTransport({
  port: portalPort,
  hostname: '127.0.0.1',
});
const layer = new ConnectionLayer({ transport, executor, logger });
const lifetime = Promise.withResolvers<void>();
let stopping = false;
let switching = false;
const control = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    if (new URL(request.url).pathname !== '/switch') {
      return new Response('not found', { status: 404 });
    }
    if (request.method !== 'POST') {
      return new Response('method not allowed', {
        status: 405,
        headers: { allow: 'POST' },
      });
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json(
        { ok: false, error: 'body must be JSON' },
        { status: 400 },
      );
    }
    const version =
      typeof body === 'object' && body !== null && !Array.isArray(body)
        ? (body as { version?: unknown }).version
        : undefined;
    if (version !== 'v1' && version !== 'v2') {
      return Response.json(
        { ok: false, error: 'body must be {"version":"v1"|"v2"}' },
        { status: 400 },
      );
    }
    if (switching) {
      return Response.json(
        { ok: false, error: 'a switch is already running' },
        { status: 409 },
      );
    }
    switching = true;
    try {
      await executor.switchTo({
        spawn: () => {
          spawnCount += 1;
          return spawnServer(version, spawnCount);
        },
      });
      return Response.json({ ok: true, version });
    } catch {
      return Response.json(
        { ok: false, error: 'switch failed' },
        { status: 500 },
      );
    } finally {
      switching = false;
    }
  },
});

async function stop(signal: NodeJS.Signals): Promise<void> {
  if (stopping) return;
  stopping = true;
  process.stdout.write(`vote portal: shutting down (${signal})\n`);
  try {
    await control.stop(true);
  } finally {
    try {
      await layer.stop();
    } finally {
      lifetime.resolve();
    }
  }
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void stop(signal));
}

try {
  await layer.start();
  const port = transport.port;
  if (port === undefined || control.port === undefined) {
    throw new Error('vote Portal did not bind its ports');
  }
  process.stdout.write(`vote portal: listening on ws://127.0.0.1:${port}/\n`);
  process.stdout.write(
    `vote portal: control on http://127.0.0.1:${control.port}/switch\n`,
  );
} catch (error) {
  await control.stop(true).catch(() => undefined);
  await layer.stop().catch(() => undefined);
  throw error;
}

await lifetime.promise;
