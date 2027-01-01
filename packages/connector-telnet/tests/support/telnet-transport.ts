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
  const transport = new TelnetTransport(options);
  const waiting: PromiseWithResolvers<TransportConnection>[] = [];
  const messages: {
    connection: TransportConnection;
    payload: string | Uint8Array;
  }[] = [];
  const disconnected: { connection: TransportConnection; reason: string }[] =
    [];
  const clients = new Set<Bun.Socket>();
  await transport.start({
    onConnect(connection) {
      waiting.shift()?.resolve(connection);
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
    waiting.push(connected);
    const closed = deferred<void>();
    const chunks: Buffer[] = [];
    let received = 0;
    try {
      const [socket, connection] = await Promise.all([
        Bun.connect({
          hostname: '127.0.0.1',
          port,
          socket: {
            open(client) {
              clients.add(client);
            },
            data(_client, bytes) {
              chunks.push(Buffer.from(bytes));
              received += bytes.length;
            },
            close(client) {
              clients.delete(client);
              if (waiting.includes(connected)) {
                connected.reject(new Error('client closed before onConnect'));
              }
              closed.resolve();
            },
          },
        }),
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
      // A failed dial must not consume the next successful onConnect.
      const index = waiting.indexOf(connected);
      if (index !== -1) waiting.splice(index, 1);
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
        for (const pending of waiting.splice(0)) {
          pending.reject(new Error('transport disposed before onConnect'));
        }
        for (const client of clients) client.terminate();
      }
    },
  };
}
