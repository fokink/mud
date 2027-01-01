import { Buffer } from 'node:buffer';

import type { TransportConnection, TransportHandlers } from '@fokink/mud-core';
import { deferred, sleep } from '@fokink/mud-test-support';

import { TelnetTransport } from '../../src/index.ts';
import type { TelnetTransportOptions } from '../../src/index.ts';

export async function until(
  predicate: () => boolean,
  label: string,
): Promise<void> {
  const deadline = performance.now() + 3000;
  while (!predicate()) {
    if (performance.now() >= deadline)
      throw new Error(`timed out waiting for ${label}`);
    await sleep(2);
  }
}

export async function startTransport(
  options: TelnetTransportOptions = {},
  overrides: Partial<TransportHandlers> = {},
) {
  const { hostname = '127.0.0.1' } = options;
  const transport = new TelnetTransport(options);
  const waiting = new Map<
    PromiseWithResolvers<TransportConnection>,
    number | undefined
  >();
  const accepted = new Map<number, TransportConnection>();

  // On loopback either end can open first, and neither order identifies the dial.
  function pairClients() {
    for (const [waiter, port] of waiting) {
      if (port === undefined) continue;
      const connection = accepted.get(port);
      if (connection === undefined) continue;
      accepted.delete(port);
      waiting.delete(waiter);
      waiter.resolve(connection);
    }
  }

  const messages: {
    connection: TransportConnection;
    payload: string | Uint8Array;
  }[] = [];
  const disconnected: { connection: TransportConnection; reason: string }[] =
    [];
  const clients = new Set<Bun.Socket>();
  await transport.start({
    onConnect(connection) {
      if (waiting.size > 0) {
        // TransportConnection hides the peer address. Read it before an override
        // can close the socket, without injecting test traffic into the stream.
        const peer = transport['connections']
          .entries()
          .find(([, state]) => state.connection === connection);
        if (!peer) throw new Error('missing socket for accepted connection');
        accepted.set(peer[0].remotePort, connection);
        pairClients();
      }
      return overrides.onConnect?.(connection);
    },
    onMessage(connection, payload) {
      messages.push({ connection, payload });
      return overrides.onMessage?.(connection, payload);
    },
    onDisconnect(connection, reason) {
      disconnected.push({ connection, reason });
      return overrides.onDisconnect?.(connection, reason);
    },
  });
  async function connect() {
    const port = transport.port;
    if (port === undefined)
      throw new Error('expected the transport to bind a port');
    const connected = Promise.withResolvers<TransportConnection>();
    waiting.set(connected, undefined);
    const closed = deferred<void>();
    const chunks: Buffer[] = [];
    let received = 0;
    let peerPort: number | undefined;

    // A reset can erase remotePort before open, and Bun may lose an unread
    // localPort at close. Use the first available local port, but never match
    // a client known to have dialed a different listener.
    function identify(client: Bun.Socket) {
      if (!waiting.has(connected) || waiting.get(connected) !== undefined)
        return;
      peerPort ??= client.remotePort;
      if (peerPort !== undefined && peerPort !== port) return;
      waiting.set(connected, client.localPort);
      pairClients();
    }

    function track(client: Bun.Socket) {
      if (waiting.has(connected)) {
        clients.add(client);
        identify(client);
      } else if (!clients.has(client) && client.readyState > 0) {
        // The dial completed after disposal.
        client.terminate();
      }
      return client;
    }

    try {
      const [socket, connection] = await Promise.all([
        Bun.connect({
          hostname,
          port,
          socket: {
            open(client) {
              track(client);
            },
            data(_client, bytes) {
              chunks.push(Buffer.from(bytes));
              received += bytes.length;
            },
            close(client) {
              clients.delete(client);
              identify(client);
              if (waiting.delete(connected)) {
                connected.reject(new Error('client closed before onConnect'));
              }
              closed.resolve();
            },
          },
        }).then(track),
        connected.promise,
      ]);
      return {
        connection,
        socket,
        closed: closed.promise,
        read: async (size: number) => {
          await until(() => received >= size, `${size} bytes from the server`);
          return Buffer.concat(chunks);
        },
      };
    } finally {
      waiting.delete(connected);
      if (waiting.size === 0) accepted.clear();
    }
  }
  return {
    transport,
    messages,
    disconnected,
    connect,
    async [Symbol.asyncDispose]() {
      try {
        if (transport.port !== undefined) await transport.stop();
      } finally {
        for (const pending of waiting.keys()) {
          pending.reject(new Error('transport disposed before onConnect'));
        }
        waiting.clear();
        accepted.clear();
        for (const client of clients) client.terminate();
      }
    },
  };
}
