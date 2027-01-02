import { describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';

import type { TransportConnection, TransportHandlers } from '@fokink/mud-core';
import { openClient, tick as settle } from '@fokink/mud-test-support';

import { WsTransport } from '../src/ws-transport.ts';
import type { FakeSocket, Recorded } from './support/ws-transport.ts';
import {
  captureLogger,
  captureProcessFailures,
  CLIENT_OPEN_TIMEOUT_MS,
  closeRecorder,
  fakeConnection,
  first,
  recorder,
  safeStop,
  tracked,
  until,
  withConnectedClient,
} from './support/ws-transport.ts';

function withReceivedFrame(
  frame: string | Uint8Array,
  check: (payload: string | Uint8Array) => void,
) {
  return withConnectedClient({}, async (client, recorded) => {
    client.send(frame);
    await until(() => recorded.messages.length === 1, 'onMessage');
    const received = first(recorded.messages);
    check(received.payload);
    expect(received.connection).toBe(first(recorded.connected));
  });
}

async function withFailingHandler(
  override: Partial<TransportHandlers>,
  run: (watch: {
    client: WebSocket;
    recorded: Recorded;
    readonly closeCode: number | undefined;
    failureLog(): Record<string, unknown> | undefined;
    expectNoEscapes(): void;
  }) => Promise<void>,
): Promise<void> {
  const { logger, entries } = captureLogger();
  const { handlers, recorded } = recorder();
  const transport = new WsTransport({ logger });
  let client: WebSocket | undefined;
  const failures = captureProcessFailures();
  try {
    await transport.start({ ...handlers, ...override });
    const port = transport.port;
    if (port === undefined)
      throw new Error('expected the transport to bind a port');
    const url = `ws://127.0.0.1:${port}/`;
    // A throwing onConnect can close the socket before the client observes open.
    client = override.onConnect
      ? new WebSocket(url)
      : await openClient(url, { timeoutMs: CLIENT_OPEN_TIMEOUT_MS });
    let closeCode: number | undefined;
    client.addEventListener('close', (event) => {
      closeCode = event.code;
    });
    await run({
      client,
      recorded,
      get closeCode() {
        return closeCode;
      },
      failureLog: () =>
        entries().find((entry) => entry.code === 'TRANSPORT_HANDLER_FAILED'),
      expectNoEscapes() {
        expect(failures.unhandledRejections).toHaveLength(0);
        expect(failures.uncaughtExceptions).toHaveLength(0);
      },
    });
  } finally {
    failures.stop();
    try {
      client?.close();
    } finally {
      await safeStop(transport);
    }
  }
}

describe('WsTransport messages', () => {
  test('delivers a text message as a string', async () => {
    await withReceivedFrame('look', (payload) => {
      expect(payload).toBe('look');
    });
  });

  test('delivers a binary message as a plain Uint8Array', async () => {
    await withReceivedFrame(new Uint8Array([1, 2, 255]), (payload) => {
      if (!(payload instanceof Uint8Array)) {
        throw new Error('expected a binary payload');
      }
      expect(Buffer.isBuffer(payload)).toBe(false);
      expect([...payload]).toEqual([1, 2, 255]);
    });
  });

  test('closes the connection when onMessage rejects, without escaping', async () => {
    await withFailingHandler(
      { onMessage: () => Promise.reject(new Error('message handler boom')) },
      async (watch) => {
        const { client, recorded } = watch;
        await until(() => recorded.connected.length === 1, 'onConnect');
        client.send('look');
        await settle();
        watch.expectNoEscapes();

        await until(
          () => watch.closeCode !== undefined,
          'the connection to close',
        );
        expect(watch.closeCode).toBe(1011);
        expect(watch.failureLog()).toMatchObject({
          level: 'error',
          connectionId: first(recorded.connected).id,
          reason: 'message handler boom',
        });
        // The failure close still runs the disconnect path exactly once.
        expect(recorded.disconnected).toHaveLength(1);
      },
    );
  });

  test('closes the connection when onConnect throws, without escaping', async () => {
    await withFailingHandler(
      {
        onConnect: () => {
          throw new Error('connect handler boom');
        },
      },
      async (watch) => {
        await until(
          () => watch.closeCode !== undefined,
          'the connection to close',
        );
        await settle();
        expect(watch.closeCode).toBe(1011);
        watch.expectNoEscapes();

        const failure = watch.failureLog();
        expect(failure).toMatchObject({
          level: 'error',
          reason: 'connect handler boom',
        });
        expect(failure?.connectionId).toBeString();
      },
    );
  });

  test('logs a rejected onDisconnect without escaping the process', async () => {
    const disconnected: TransportConnection[] = [];
    await withFailingHandler(
      {
        onDisconnect: (connection) => {
          disconnected.push(connection);
          return Promise.reject(new Error('disconnect handler boom'));
        },
      },
      async (watch) => {
        watch.client.close(1000, 'bye');
        await until(
          () => watch.failureLog() !== undefined,
          'the handler failure log',
        );
        await settle();
        watch.expectNoEscapes();
        expect(disconnected).toHaveLength(1);
        expect(watch.failureLog()).toMatchObject({
          level: 'error',
          connectionId: first(disconnected).id,
          reason: 'disconnect handler boom',
        });
      },
    );
  });

  test.each(['onConnect', 'onMessage', 'onDisconnect'] as const)(
    'logs an unprintable %s failure as an unknown error',
    async (name) => {
      const { logger, entries } = captureLogger();
      const { handlers, recorded } = recorder();
      const transport = new WsTransport({ logger });
      const invalid: unknown = Object.create(null);
      if (name === 'onConnect') {
        handlers.onConnect = () => {
          throw Object.defineProperty(new Error(), 'message', {
            get() {
              throw new Error('unreadable message');
            },
          });
        };
      } else if (name === 'onMessage') {
        handlers.onMessage = (connection, payload) => {
          recorded.messages.push({ connection, payload });
          const failure = Promise.withResolvers<void>();
          failure.reject(invalid);
          return failure.promise;
        };
      } else {
        handlers.onDisconnect = () => {
          const { proxy, revoke } = Proxy.revocable(new Error(), {});
          revoke();
          throw proxy;
        };
      }
      await transport.start(handlers);
      try {
        const { connection, closes, receive, reportClose } =
          await fakeConnection(transport, () => -1);
        if (name === 'onMessage') {
          const blocked = tracked(connection.send('queued'));
          await receive('bad');
          expect(blocked.error()?.cause).toBe(invalid);
        }
        if (name === 'onDisconnect') {
          await reportClose(1000, 'bye');
        } else {
          // Only a failure before disconnect leaves a window for late input.
          await receive('late');
          expect(recorded.messages.map(({ payload }) => payload)).toEqual(
            name === 'onMessage' ? ['bad'] : [],
          );
          expect(closes).toEqual([{ code: 1011, reason: 'handler failed' }]);
          await reportClose(1011, 'handler failed');
          expect(recorded.disconnected).toHaveLength(1);
        }
        expect(entries()).toMatchObject([
          {
            code: 'TRANSPORT_HANDLER_FAILED',
            connectionId: connection.id,
            reason: 'Unknown error',
          },
        ]);
      } finally {
        await safeStop(transport);
      }
    },
  );

  test('warns and closes a late event for an unknown connection id', async () => {
    const { logger, entries } = captureLogger();
    const transport = new WsTransport({ logger });
    const { ws, closes } = closeRecorder('missing');
    const internals = transport as unknown as {
      handleMessage(ws: FakeSocket, message: string): void | Promise<void>;
      handleOpen(ws: FakeSocket): void | Promise<void>;
    };

    await internals.handleMessage(ws, 'late');
    await internals.handleOpen(ws);

    expect(closes).toHaveLength(2);
    expect(closes.every((close) => close.code === 1011)).toBe(true);
    const warnings = entries().filter(
      (entry) => entry.code === 'TRANSPORT_UNKNOWN_CONNECTION',
    );
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatchObject({
      level: 'warn',
      transport: 'ws',
      connectionId: 'missing',
    });
  });

  test('drops a message that arrives between close() and its close callback', async () => {
    const { handlers, recorded } = recorder();
    const transport = new WsTransport();
    await transport.start(handlers);
    try {
      const { connection, receive, reportClose } = await fakeConnection(
        transport,
        () => 0,
      );

      await connection.close('event-backlog');
      await receive('look');

      expect(recorded.messages).toHaveLength(0);
      // The guard stops input, not the disconnect report.
      await reportClose(1013, 'event-backlog');
      expect(recorded.disconnected).toHaveLength(1);
    } finally {
      await safeStop(transport);
    }
  });

  test('drops a message that arrives after a failed onConnect closed the connection', async () => {
    const { handlers, recorded } = recorder();
    handlers.onConnect = () => {
      throw new Error('connect handler boom');
    };
    const transport = new WsTransport();
    await transport.start(handlers);
    try {
      const { closes, receive } = await fakeConnection(transport, () => 0);
      expect(closes).toEqual([{ code: 1011, reason: 'handler failed' }]);

      await receive('look');

      expect(recorded.messages).toHaveLength(0);
    } finally {
      await safeStop(transport);
    }
  });
});
