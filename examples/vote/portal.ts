import { fileURLToPath } from 'node:url';

import { WsTransport } from '@fokink/mud-connector-ws';
import { ConnectionLayer, IpcExecutor, spawnBunServer } from '@fokink/mud-core';
import type { SpawnedServer } from '@fokink/mud-core';

import { shutdownInOrder } from '../minimal/src/shutdown.ts';
import type { VoteVersion } from './vote.ts';

const SERVER_ENTRY = fileURLToPath(new URL('./server.ts', import.meta.url));
const INITIAL_VERSION: VoteVersion = 'v1';
const portalPort = Number(process.env.PORTAL_PORT ?? 0);
if (!Number.isInteger(portalPort) || portalPort < 0 || portalPort > 65535) {
  throw new Error('PORTAL_PORT must be an integer between 0 and 65535');
}
const databasePath = process.env.VOTE_DATABASE_PATH;
if (databasePath === undefined || databasePath.length === 0) {
  throw new Error('VOTE_DATABASE_PATH must name the SQLite database file');
}

function spawnServer(version: VoteVersion): () => SpawnedServer {
  return () =>
    spawnBunServer({
      command: [process.execPath, 'run', SERVER_ENTRY, version],
    });
}

const executor = new IpcExecutor({
  maxPendingNotices: 1,
  spawn: spawnServer(INITIAL_VERSION),
  timeoutMs: 5000,
  startTimeoutMs: 10_000,
});
const transport = new WsTransport({
  port: portalPort,
  hostname: '127.0.0.1',
});
const layer = new ConnectionLayer({ transport, executor });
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
      await executor.switchTo({ spawn: spawnServer(version) });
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
    const outcome = await shutdownInOrder([
      ['control', () => control.stop(true)],
      ['layer', () => layer.stop()],
    ]);
    for (const { target, error } of outcome.failures) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `vote portal: ${target} shutdown failed: ${message}\n`,
      );
    }
    process.exitCode = outcome.exitCode;
  } finally {
    lifetime.resolve();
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
