import { randomUUID } from 'node:crypto';

import { AUTH_REQUIRED } from '@fokink/mud-core';

import { readPort } from './ports.ts';

const REQUEST_TIMEOUT_MS = 5000;
const PLAYER_NAME = process.env.PLAYER_NAME ?? 'demo';

interface OkResponse {
  readonly id: string;
  readonly ok: true;
  readonly result: unknown;
}

interface FailureResponse {
  readonly id: string;
  readonly ok: false;
  readonly error: { readonly code: string; readonly message: string };
}

type WireResponse = OkResponse | FailureResponse;

interface PendingRequest {
  readonly resolve: (response: WireResponse) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function write(line: string): void {
  process.stdout.write(`${line}\n`);
}

function writeError(line: string): void {
  process.stderr.write(`${line}\n`);
}

function show(value: unknown): string {
  return JSON.stringify(value) ?? String(value);
}

function parseResponse(raw: unknown): WireResponse | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  // Responses have no `kind`. This demo ignores all events and future kinds.
  if (
    !isRecord(parsed) ||
    Object.hasOwn(parsed, 'kind') ||
    typeof parsed.id !== 'string' ||
    typeof parsed.ok !== 'boolean'
  ) {
    return undefined;
  }
  if (parsed.ok) {
    return { id: parsed.id, ok: true, result: parsed.result };
  }
  const error = parsed.error;
  if (
    !isRecord(error) ||
    typeof error.code !== 'string' ||
    typeof error.message !== 'string'
  ) {
    return undefined;
  }
  return {
    id: parsed.id,
    ok: false,
    error: { code: error.code, message: error.message },
  };
}

function readResultString(result: unknown, field: string): string {
  const value = isRecord(result) ? result[field] : undefined;
  if (typeof value !== 'string') {
    throw new Error(`expected a string result.${field}, got ${show(result)}`);
  }
  return value;
}

function requireOk(response: WireResponse, method: string): OkResponse {
  if (!response.ok) {
    throw new Error(
      `${method} failed: ${response.error.code}: ${response.error.message}`,
    );
  }
  return response;
}

async function main(): Promise<void> {
  const playerName = PLAYER_NAME.trim();
  if (playerName.length === 0) {
    throw new Error('PLAYER_NAME must be a non-empty string');
  }
  const port = readPort('PORTAL_PORT');
  const url = `ws://127.0.0.1:${port}/`;
  const socket = new WebSocket(url);
  const pending = new Map<string, PendingRequest>();

  const rejectPending = (error: Error): void => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  };

  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const fail = (error: Error): void => {
    opened.reject(error);
    rejectPending(error);
  };
  socket.addEventListener('open', () => opened.resolve(), { once: true });
  socket.addEventListener(
    'close',
    () => {
      fail(new Error('WebSocket connection closed'));
      closed.resolve();
    },
    { once: true },
  );
  socket.addEventListener('error', () =>
    fail(new Error(`WebSocket error at ${url}`)),
  );

  socket.addEventListener('message', (event) => {
    const response = parseResponse(event.data);
    if (response === undefined) {
      return;
    }
    const request = pending.get(response.id);
    if (request === undefined) {
      return;
    }
    pending.delete(response.id);
    clearTimeout(request.timer);
    request.resolve(response);
  });

  const request = (
    method: string,
    payload?: unknown,
  ): Promise<WireResponse> => {
    if (socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('WebSocket connection closed'));
    }
    const id = randomUUID();
    return new Promise<WireResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out after ${REQUEST_TIMEOUT_MS}ms`));
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, payload }));
    });
  };

  try {
    const timer = setTimeout(() => {
      opened.reject(
        new Error(`could not connect to ${url} within ${REQUEST_TIMEOUT_MS}ms`),
      );
    }, REQUEST_TIMEOUT_MS);
    try {
      await opened.promise;
    } finally {
      clearTimeout(timer);
    }
    write(`client: connected to ${url}`);

    const login = requireOk(
      await request('player.login', { name: playerName }),
      'player.login',
    );
    const sessionId = readResultString(login.result, 'sessionId');
    if (readResultString(login.result, 'player') !== playerName) {
      throw new Error('player.login reported a different player');
    }
    write(`client: login -> ${show(login.result)}`);

    const whoami = requireOk(await request('player.whoami'), 'player.whoami');
    if (readResultString(whoami.result, 'sessionId') !== sessionId) {
      throw new Error('player.whoami reported a different Session id');
    }
    if (readResultString(whoami.result, 'player') !== playerName) {
      throw new Error('player.whoami reported a different player');
    }
    write(`client: whoami -> ${show(whoami.result)}`);

    const logout = requireOk(await request('player.logout'), 'player.logout');
    write(`client: logout -> ${show(logout.result)}`);

    // The Session gate is in the business process: after a
    // successful logout the connection is unbound and this must be refused.
    const anonymous = await request('player.whoami');
    if (anonymous.ok) {
      throw new Error('player.whoami succeeded after logout');
    }
    if (anonymous.error.code !== AUTH_REQUIRED) {
      throw new Error(
        `expected ${AUTH_REQUIRED} after logout, got ${anonymous.error.code}`,
      );
    }
    write(
      `client: whoami after logout -> ${anonymous.error.code}: ${anonymous.error.message}`,
    );
    write('client: sequence completed');
  } finally {
    rejectPending(new Error('client finished'));
    if (
      socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING
    ) {
      socket.close(1000, 'client finished');
      // A losing Bun.sleep would keep the process alive after a clean close.
      const timeout = Promise.withResolvers<void>();
      const timer = setTimeout(timeout.resolve, 1000);
      try {
        await Promise.race([closed.promise, timeout.promise]);
      } finally {
        clearTimeout(timer);
      }
    }
  }
}

try {
  await main();
} catch (error) {
  writeError(`client failed: ${messageOf(error)}`);
  process.exitCode = 1;
}
