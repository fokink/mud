import { describe, expect, spyOn, test, vi } from 'bun:test';
import { getEventListeners } from 'node:events';
import net from 'node:net';
import type { Socket } from 'node:net';

import { ConnectionLayer } from '@fokink/mud-core';
import {
  advanceTimersByTime,
  openClient,
  rebindHostname,
  recordingLogger,
  rejectionOf,
  throwingLogger,
  withDeadline,
  withFakeTimers,
} from '@fokink/mud-test-support';

import { WsTransport } from '../src/ws-transport.ts';
import {
  clientFailure,
  first,
  rawClient,
  RAW_CLIENT_TIMEOUT_MS,
  recorder,
  safeStop,
  startTransport,
  until,
} from './support/ws-transport.ts';

function expectDialCleanedUp(socket: Socket): void {
  expect(socket.destroyed).toBe(true);
  expect(getEventListeners(socket, 'error')).toHaveLength(0);
  expect(getEventListeners(socket, 'close')).toHaveLength(0);
  expect(getEventListeners(socket, 'connect')).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
}

describe('WsTransport lifecycle', () => {
  test('starts and stops with a logger whose every method throws', async () => {
    const { transport, recorded, url } = await startTransport({
      logger: throwingLogger(),
    });
    try {
      const client = await openClient(url);
      await until(() => recorded.connected.length === 1, 'onConnect');
      client.close();
    } finally {
      await safeStop(transport);
    }
  });

  test('defaults the message ceiling to one mebibyte', async () => {
    const { transport, recorded, url } = await startTransport();
    try {
      const client = await openClient(url);
      await until(() => recorded.connected.length === 1, 'onConnect');

      const oversize = new Uint8Array(1024 * 1024 + 1);
      const error = await rejectionOf(first(recorded.connected).send(oversize));

      expect(error.message).toMatch(/exceeds the 1048576 byte limit/);
      client.close();
    } finally {
      await safeStop(transport);
    }
  });

  test('has no port before start and a bound port after', async () => {
    const transport = new WsTransport();

    expect(transport.port).toBeUndefined();
    try {
      await transport.start(recorder().handlers);
      expect(transport.port).toBeGreaterThan(0);
    } finally {
      await safeStop(transport);
    }
  });

  test('reports a synchronous raw client dial failure with its cause', async () => {
    const cause = new Error('dial failed');
    using dial = spyOn(net, 'connect').mockImplementation(() => {
      throw cause;
    });
    const error = await rejectionOf(rawClient(0));
    expect(dial).toHaveBeenCalledTimes(1);
    expect(error.message).toBe('raw client failed to start dial to port 0');
    expect(error.cause).toBe(cause);
  });

  test.each([
    ['close', 'raw client closed before connecting to port 0'],
    ['error', 'raw client socket error connecting to port 0'],
    ['connect', 'raw client failed to write handshake to port 0'],
  ] as const)(
    'reports a raw client failure on %s and cleans up the dial',
    async (event, message) => {
      await withFakeTimers(async () => {
        const socket = new net.Socket();
        try {
          const cause = new Error('socket failed');
          using dial = spyOn(net, 'connect').mockReturnValue(socket);
          using write = spyOn(socket, 'write').mockImplementation(() => {
            throw cause;
          });
          const pending = rawClient(0);
          const rejected = rejectionOf(pending);
          if (event === 'error') socket.emit('error', cause);
          else socket.emit(event);

          expect(Bun.peek.status(pending)).toBe('rejected');
          const error = await rejected;
          expect(error.message).toBe(message);
          expect(error.cause).toBe(event === 'close' ? undefined : cause);
          expect(dial).toHaveBeenCalledTimes(1);
          expect(write).toHaveBeenCalledTimes(event === 'connect' ? 1 : 0);
          expectDialCleanedUp(socket);
        } finally {
          socket.destroy();
        }
      });
    },
  );

  test('hands off the raw client with only its one-shot error listener after the handshake write', async () => {
    await withFakeTimers(async () => {
      const socket = new net.Socket();
      try {
        using dial = spyOn(net, 'connect').mockReturnValue(socket);
        using write = spyOn(socket, 'write').mockReturnValue(true);
        const pending = rawClient(0);
        socket.emit('connect');

        expect(Bun.peek.status(pending)).toBe('fulfilled');
        expect(await pending).toBe(socket);
        expect(dial).toHaveBeenCalledTimes(1);
        expect(write).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
        expect(getEventListeners(socket, 'connect')).toHaveLength(0);
        expect(getEventListeners(socket, 'close')).toHaveLength(0);
        expect(getEventListeners(socket, 'error')).toHaveLength(1);
        socket.emit('error', new Error('after handoff'));
        expect(getEventListeners(socket, 'error')).toHaveLength(0);
        expect(socket.destroyed).toBe(false);
      } finally {
        socket.destroy();
      }
    });
  });

  test('rejects a raw client that never connects before its deadline', async () => {
    await withFakeTimers(async () => {
      const socket = new net.Socket();
      try {
        using dial = spyOn(net, 'connect').mockReturnValue(socket);
        const pending = rawClient(0, rebindHostname());
        const rejected = rejectionOf(pending);
        await advanceTimersByTime(RAW_CLIENT_TIMEOUT_MS - 1);
        expect(Bun.peek.status(pending)).toBe('pending');
        await advanceTimersByTime(1);
        expect(Bun.peek.status(pending)).toBe('rejected');

        const error = await rejected;
        expect(error.message).toBe(
          `raw client timed out connecting to port 0 after ${RAW_CLIENT_TIMEOUT_MS}ms`,
        );
        expect(dial).toHaveBeenCalledTimes(1);
        expectDialCleanedUp(socket);
      } finally {
        socket.destroy();
      }
    });
  });

  test('destroys a timed-out dial before the hostname and port are rebound', async () => {
    const hostname = rebindHostname();
    const { transport, port } = await startTransport({ hostname });
    let socket: Socket | undefined;
    try {
      socket = net.connect(port, hostname);
      using dial = spyOn(net, 'connect').mockReturnValue(socket);
      const pending = rawClient(port, hostname);
      // Keep the real TCP socket open but isolate the connect callback, so the
      // deadline path must destroy the unupgraded client before rebinding.
      socket.removeAllListeners('connect');
      const error = await withDeadline(
        rejectionOf(pending),
        RAW_CLIENT_TIMEOUT_MS + 500,
        'raw client timeout rejection',
      );
      expect(error.message).toBe(
        `raw client timed out connecting to port ${port} after ${RAW_CLIENT_TIMEOUT_MS}ms`,
      );
      expect(socket.destroyed).toBe(true);
      expect(dial).toHaveBeenCalledTimes(1);
      expect(dial).toHaveBeenCalledWith(port, hostname);
    } finally {
      socket?.destroy();
      await safeStop(transport);
    }

    const rebound = new WsTransport({ hostname, port });
    try {
      await rebound.start(recorder().handlers);
      expect(rebound.port).toBe(port);
    } finally {
      await safeStop(rebound);
    }
  });

  test('WebSocket and raw clients dial the configured hostname', async () => {
    const hostname = rebindHostname();
    const { transport, recorded, url } = await startTransport({ hostname });
    try {
      const endpoint = new URL(url);
      const server = transport['server'];
      if (server?.port === undefined) {
        throw new Error('expected the transport to bind a port');
      }
      const client = await openClient(url);
      let socket: Socket | undefined;
      try {
        // Observe only the raw handshake, after the WebSocket client upgraded.
        using upgrade = spyOn(server, 'upgrade');
        socket = await rawClient(server.port, hostname);
        await until(() => recorded.connected.length === 2, 'both upgrades');
        expect(endpoint.hostname).toBe(hostname);
        expect(socket.remoteAddress).toBe(hostname);
        expect(upgrade).toHaveBeenCalledTimes(1);
        const [request] = first(upgrade.mock.calls);
        expect(request.headers.get('host')).toBe(endpoint.host);
      } finally {
        client.close();
        socket?.destroy();
      }
      await until(() => recorded.disconnected.length === 2, 'both closes');
    } finally {
      await safeStop(transport);
    }
  });

  test('reports the connection to onConnect', async () => {
    const { transport, recorded, url } = await startTransport();
    try {
      const client = await openClient(url);
      await until(() => recorded.connected.length === 1, 'onConnect');
      client.close();

      expect(first(recorded.connected).id).toBeString();
    } finally {
      await safeStop(transport);
    }
  });

  test('reports the close code and reason to onDisconnect', async () => {
    const { transport, recorded, url } = await startTransport();
    try {
      const client = await openClient(url);
      await until(() => recorded.connected.length === 1, 'onConnect');

      client.close(1000, 'bye');
      await until(() => recorded.disconnected.length === 1, 'onDisconnect');

      expect(first(recorded.disconnected).reason).toBe('1000 bye');
    } finally {
      await safeStop(transport);
    }
  });

  test('reports a bare close as its status code', async () => {
    const { transport, recorded, url } = await startTransport();
    try {
      const client = await openClient(url);
      await until(() => recorded.connected.length === 1, 'onConnect');

      client.close();
      await until(() => recorded.disconnected.length === 1, 'onDisconnect');

      expect(first(recorded.disconnected).reason).toMatch(/^code 100[05]$/);
    } finally {
      await safeStop(transport);
    }
  });

  test('rejects a send above maxMessageBytes', async () => {
    const { transport, recorded, url } = await startTransport({
      maxMessageBytes: 8,
    });
    try {
      const client = await openClient(url);
      await until(() => recorded.connected.length === 1, 'onConnect');

      const error = await rejectionOf(
        first(recorded.connected).send('x'.repeat(9)),
      );

      expect(error.message).toMatch(/exceeds/);
      client.close();
    } finally {
      await safeStop(transport);
    }
  });

  test('closes live connections and refuses work after stop', async () => {
    const { transport, recorded, url } = await startTransport();
    const client = await openClient(url);
    try {
      await until(() => recorded.connected.length === 1, 'onConnect');
      const connection = first(recorded.connected);
      const closed = new Promise<number>((resolve) => {
        client.addEventListener(
          'close',
          (event) => {
            resolve(event.code);
          },
          { once: true },
        );
      });

      await transport.stop();

      expect(await closed).toBe(1001);
      expect(transport.port).toBeUndefined();
      const sendError = await rejectionOf(connection.send('x'));
      expect(sendError.message).toMatch(/stopped/);
      const stopError = await rejectionOf(transport.stop());
      expect(stopError.message).toMatch(/cannot stop/);
    } finally {
      await safeStop(transport);
    }
  });

  test('a stopped transport releases its handler owner', async () => {
    const transport = new WsTransport();
    const { handlers } = recorder();
    await transport.start(handlers);
    await transport.stop();
    // Check the reference directly rather than depending on garbage collection.
    expect(transport).not.toHaveProperty('handlers', handlers);
  });

  test('refuses to stop before start or start twice', async () => {
    const transport = new WsTransport();

    const stopError = await rejectionOf(transport.stop());
    expect(stopError.message).toMatch(/cannot stop/);

    await transport.start(recorder().handlers);
    try {
      const startError = await rejectionOf(
        transport.start(recorder().handlers),
      );
      expect(startError.message).toMatch(/cannot start/);
    } finally {
      await safeStop(transport);
    }
  });

  test('a real bind failure survives layer cleanup and permits retry', async () => {
    const hostname = rebindHostname();
    const { transport: owner } = await startTransport({ hostname });
    const port = owner.port;
    const transport = new WsTransport({ hostname, port });
    const { logger, lines } = recordingLogger();
    const layer = new ConnectionLayer({
      transport,
      logger,
      executor: {
        start: () => Promise.resolve(),
        close: () => Promise.resolve(),
        execute: async () => ({ ok: true, result: null }),
        cancel: () => Promise.resolve(),
        health: () => ({ state: 'ready', ready: true }),
      },
    });
    try {
      expect(await rejectionOf(layer.start())).toMatchObject({
        code: 'EADDRINUSE',
      });
      await layer.stop();
      expect(lines.map((line) => line.message)).not.toContain(
        'transport stop failed',
      );
      await transport.stop();
    } finally {
      await owner.stop();
    }
    await transport.start(recorder().handlers);
    try {
      expect(transport.port).toBe(port);
    } finally {
      await transport.stop();
    }
  });

  test.each([
    ['/游戏', '/游戏'],
    ['/lobby/../game room', '/game%20room?mode=play'],
    ['/%E6%B8%B8%E6%88%8F', '/游戏'],
    ['//channel/a%2Fb', '//channel/a%2Fb'],
  ])('upgrades normalized path %s for %s', async (path, request) => {
    const { transport, recorded } = await startTransport({ path });
    try {
      const client = await openClient(
        `ws://127.0.0.1:${transport.port}${request}`,
      );
      client.close();
      expect(recorded.connected).toHaveLength(1);
    } finally {
      await safeStop(transport);
    }
  });

  test('rejects an upgrade for a non-matching path', async () => {
    const { transport, recorded, url } = await startTransport({ path: '/ws' });
    try {
      await clientFailure(url);

      expect(recorded.connected).toHaveLength(0);
    } finally {
      await safeStop(transport);
    }
  });

  test('answers a plain HTTP request with a clear status', async () => {
    const { transport } = await startTransport();
    try {
      const port = transport.port;
      if (port === undefined) {
        throw new Error('expected the transport to bind a port');
      }

      const response = await fetch(`http://127.0.0.1:${port}/`);
      await response.text();

      expect(response.status).toBe(426);
    } finally {
      await safeStop(transport);
    }
  });
});
