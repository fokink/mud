import { randomBytes } from 'node:crypto';
import net from 'node:net';

import { createJsonLogger } from '@fokink/mud-core';
import type { TransportConnection, TransportHandlers } from '@fokink/mud-core';
import { openClient, parseJsonLine } from '@fokink/mud-test-support';

import { WsTransport } from '../../src/ws-transport.ts';
import type { WsTransportOptions } from '../../src/ws-transport.ts';

const DEFAULT_HOSTNAME = '127.0.0.1';

function urlHostname(hostname: string): string {
  return net.isIPv6(hostname) ? `[${hostname}]` : hostname;
}

/** JSON logger writing into an array, so emitted events can be asserted. */
export function captureLogger(): {
  logger: ReturnType<typeof createJsonLogger>;
  entries: () => Record<string, unknown>[];
} {
  const lines: string[] = [];
  const logger = createJsonLogger({
    sink: (line) => {
      lines.push(line);
    },
  });
  return {
    logger,
    entries: () => lines.map((line) => parseJsonLine(line, 'log line')),
  };
}

export interface Recorded {
  connected: TransportConnection[];
  messages: { connection: TransportConnection; payload: string | Uint8Array }[];
  disconnected: { connection: TransportConnection; reason: string }[];
}

export function recorder(): {
  handlers: TransportHandlers;
  recorded: Recorded;
} {
  const recorded: Recorded = { connected: [], messages: [], disconnected: [] };
  return {
    recorded,
    handlers: {
      onConnect: (connection) => {
        recorded.connected.push(connection);
      },
      onMessage: (connection, payload) => {
        recorded.messages.push({ connection, payload });
      },
      onDisconnect: (connection, reason) => {
        recorded.disconnected.push({ connection, reason });
      },
    },
  };
}

export function first<T>(items: readonly T[]): T {
  const item = items[0];
  if (item === undefined) {
    throw new Error('expected at least one item');
  }
  return item;
}

export async function until(
  predicate: () => boolean,
  label: string,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}

export interface Tracked {
  readonly promise: Promise<void>;
  state: () => 'pending' | 'resolved' | 'rejected';
  error: () => Error | undefined;
}

/** Observes a promise without letting its rejection go unhandled. */
export function tracked(promise: Promise<void>): Tracked {
  let state: 'pending' | 'resolved' | 'rejected' = 'pending';
  let error: Error | undefined;
  void promise.then(
    () => {
      state = 'resolved';
      return undefined;
    },
    (rejection: unknown) => {
      state = 'rejected';
      error =
        rejection instanceof Error
          ? rejection
          : new Error(`non-Error rejection: ${String(rejection)}`);
      return undefined;
    },
  );
  return { promise, state: () => state, error: () => error };
}

/**
 * Records process-level escapes a transport callback must never cause. Bun
 * terminates on an unhandled rejection or uncaught exception, so the test
 * installs listeners itself: they both observe and prevent that exit.
 */
export function captureProcessFailures(): {
  unhandledRejections: unknown[];
  uncaughtExceptions: unknown[];
  stop: () => void;
} {
  const unhandledRejections: unknown[] = [];
  const uncaughtExceptions: unknown[] = [];
  const onRejection = (reason: unknown): void => {
    unhandledRejections.push(reason);
  };
  const onException = (error: unknown): void => {
    uncaughtExceptions.push(error);
  };
  process.on('unhandledRejection', onRejection);
  process.on('uncaughtException', onException);
  return {
    unhandledRejections,
    uncaughtExceptions,
    stop: () => {
      process.off('unhandledRejection', onRejection);
      process.off('uncaughtException', onException);
    },
  };
}

/** Just enough of a server socket to drive a private transport callback. */
export interface FakeSocket {
  readonly data: { readonly id: string };
  close(code: number, reason: string): void;
}

export function closeRecorder(id: string): {
  ws: FakeSocket;
  closes: { code: number; reason: string }[];
} {
  const closes: { code: number; reason: string }[] = [];
  return {
    closes,
    ws: {
      data: { id },
      close: (code, reason) => {
        closes.push({ code, reason });
      },
    },
  };
}

interface WritableFakeSocket extends FakeSocket {
  readyState: number;
  send(payload: string | Uint8Array): number;
}

/**
 * A connection registered through the transport's own upgrade path whose socket
 * is a test double: the test decides what Bun's `send` returns, reads the close
 * the transport asks for, and fires the socket callbacks itself.
 *
 * Some states are only reachable this way: an overflowing client cannot read
 * the close frame the transport then writes, and a real socket gives no
 * control over when Bun reports a close.
 */
export async function fakeConnection(
  transport: WsTransport,
  write: (payload: string | Uint8Array) => number,
): Promise<{
  connection: TransportConnection;
  closes: { code: number; reason: string }[];
  socket: { readyState: number };
  receive: (message: string) => Promise<void>;
  reportClose: (code: number, reason: string) => Promise<void>;
}> {
  const internals = transport as unknown as {
    handleFetch(request: Request, server: unknown): Response | undefined;
    handleOpen(ws: WritableFakeSocket): void | Promise<void>;
    handleMessage(
      ws: WritableFakeSocket,
      message: string,
    ): void | Promise<void>;
    handleClose(
      ws: WritableFakeSocket,
      code: number,
      reason: string,
    ): void | Promise<void>;
    connections: Map<string, { readonly connection: TransportConnection }>;
  };
  const closes: { code: number; reason: string }[] = [];
  const sockets: WritableFakeSocket[] = [];
  const server = {
    // Bun's `upgrade(request, options)` takes `{ data }`, and the transport
    // stores only the connection id there.
    upgrade: (
      _request: Request,
      options: { readonly data: { readonly id: string } },
    ): boolean => {
      sockets.push({
        data: options.data,
        readyState: WebSocket.OPEN,
        send: write,
        close: (code, reason) => {
          closes.push({ code, reason });
        },
      });
      return true;
    },
  };
  internals.handleFetch(
    new Request('http://127.0.0.1/', { headers: { upgrade: 'websocket' } }),
    server,
  );
  const socket = sockets.at(0);
  if (socket === undefined) {
    throw new Error('expected the transport to upgrade the fake request');
  }
  await internals.handleOpen(socket);
  const connection = internals.connections.get(socket.data.id)?.connection;
  if (connection === undefined) {
    throw new Error('expected the fake connection to be registered');
  }
  return {
    connection,
    closes,
    socket,
    receive: async (message) => {
      await internals.handleMessage(socket, message);
    },
    reportClose: async (code, reason) => {
      await internals.handleClose(socket, code, reason);
    },
  };
}

/** Large enough to fill the kernel and Bun buffers on its own. */
const FILLER_BYTES = 900_000;
/** Enough payloads to overflow the socket buffer even on a paused client. */
const FLOOD_COUNT = 40;

/**
 * Sends until one payload cannot be written. The kernel and Bun buffers hold
 * megabytes before they push back, so a single large send is not enough.
 * Returns the tracked promises in send order.
 */
export function floodConnection(connection: TransportConnection): Tracked[] {
  const filler = new Uint8Array(FILLER_BYTES);
  const sent: Tracked[] = [];
  for (let index = 0; index < FLOOD_COUNT; index += 1) {
    sent.push(tracked(connection.send(filler)));
  }
  return sent;
}

/**
 * The newest unsettled send: the queue tail. It is the frame most likely to
 * still be unsent — every payload ahead of it must clear first — so a test
 * that disconnects the client can rely on it staying queued. The queue head is
 * a poor choice: Bun accepts the frame that fills the buffer (`-1`) and holds
 * it until `drain`, and a disconnect can deliver `drain` before `close`, which
 * resolves that frame instead of rejecting it.
 */
export function lastPending(sent: readonly Tracked[]): Tracked {
  const pending = sent.findLast((entry) => entry.state() === 'pending');
  if (pending === undefined) {
    throw new Error('expected at least one pending send');
  }
  return pending;
}

/** Keep a raw dial shorter than the enclosing test timeout, leaving room for cleanup. */
export const RAW_CLIENT_TIMEOUT_MS = 500;

/**
 * A raw TCP client that writes the WebSocket handshake request and then, by
 * default, never reads. A paused socket leaves the server's send buffer full,
 * which is the only reliable way to make Bun report backpressure.
 */
export function rawClient(
  port: number,
  hostname = DEFAULT_HOSTNAME,
): Promise<net.Socket> {
  const key = randomBytes(16).toString('base64');
  const host = urlHostname(hostname);
  const authority = port === 80 ? host : `${host}:${port}`;
  return new Promise((resolve, reject) => {
    let socket: net.Socket | undefined;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const clearWait = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      socket?.removeListener('connect', onConnect);
      socket?.removeListener('close', onClose);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearWait();
      // Only a handed-off socket keeps the one-shot guard against a later error.
      socket?.removeListener('error', onError);
      socket?.destroy();
      reject(error);
    };
    const onError = (cause: Error): void => {
      fail(
        new Error(`raw client socket error connecting to port ${port}`, {
          cause,
        }),
      );
    };
    const onClose = (): void => {
      fail(new Error(`raw client closed before connecting to port ${port}`));
    };
    const onConnect = (): void => {
      if (settled || socket === undefined) return;
      try {
        socket.write(
          `GET / HTTP/1.1\r\nHost: ${authority}\r\nUpgrade: websocket\r\n` +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Key: ${key}\r\n` +
            'Sec-WebSocket-Version: 13\r\n\r\n',
        );
      } catch (cause) {
        fail(
          new Error(`raw client failed to write handshake to port ${port}`, {
            cause,
          }),
        );
        return;
      }
      settled = true;
      clearWait();
      resolve(socket);
    };

    try {
      socket = net.connect(port, hostname);
      socket.pause();
      socket.once('error', onError);
      socket.once('close', onClose);
      socket.once('connect', onConnect);
      timer = setTimeout(() => {
        fail(
          new Error(
            `raw client timed out connecting to port ${port} after ${RAW_CLIENT_TIMEOUT_MS}ms`,
          ),
        );
      }, RAW_CLIENT_TIMEOUT_MS);
    } catch (cause) {
      fail(
        new Error(`raw client failed to start dial to port ${port}`, { cause }),
      );
    }
  });
}

export function clientFailure(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.addEventListener(
      'error',
      () => {
        resolve();
      },
      { once: true },
    );
    socket.addEventListener(
      'open',
      () => {
        reject(new Error(`unexpectedly connected to ${url}`));
      },
      { once: true },
    );
  });
}

export interface StartedTransport {
  transport: WsTransport;
  recorded: Recorded;
  hostname: string;
  port: number;
  url: string;
}

export async function startTransport(
  options: WsTransportOptions = {},
): Promise<StartedTransport> {
  const { hostname = DEFAULT_HOSTNAME } = options;
  const transport = new WsTransport(options);
  const { handlers, recorded } = recorder();
  await transport.start(handlers);
  const port = transport.port;
  if (port === undefined) {
    throw new Error('expected the transport to bind a port');
  }
  return {
    transport,
    recorded,
    hostname,
    port,
    url: `ws://${urlHostname(hostname)}:${port}/`,
  };
}

// Leave time for safeStop before Bun's 5s test deadline if the socket never opens.
export const CLIENT_OPEN_TIMEOUT_MS = 2000;

export async function withConnectedClient<T>(
  options: WsTransportOptions,
  run: (client: WebSocket, recorded: Recorded) => Promise<T>,
): Promise<T> {
  const { transport, recorded, url } = await startTransport(options);
  try {
    const client = await openClient(url, { timeoutMs: CLIENT_OPEN_TIMEOUT_MS });
    try {
      await until(() => recorded.connected.length === 1, 'onConnect');
      return await run(client, recorded);
    } finally {
      if (client.readyState === WebSocket.OPEN) client.close();
    }
  } finally {
    await safeStop(transport);
  }
}

export function waitForDisconnect(recorded: Recorded): Promise<void> {
  return until(() => recorded.disconnected.length === 1, 'onDisconnect');
}

export async function safeStop(transport: WsTransport): Promise<void> {
  if (transport.port !== undefined) {
    await transport.stop();
  }
}
