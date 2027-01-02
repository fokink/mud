import { describe, expect, spyOn, test, vi } from 'bun:test';

import { ConnectionLayer } from '@fokink/mud-core';
import {
  deferred,
  rebindHostname,
  recordingLogger,
  rejectionOf,
  throwingLogger,
  withDeadline,
  withFakeTimers,
} from '@fokink/mud-test-support';

import { TelnetTransport } from '../src/index.ts';
import { TelnetParser } from '../src/telnet-framing.ts';
import { startTransport, until } from './support/telnet-transport.ts';

const handlers = { onConnect() {}, onMessage() {}, onDisconnect() {} };

describe('Telnet test client', () => {
  test('dials the configured hostname', async () => {
    const hostname = rebindHostname();
    const disconnected = deferred<void>();
    await using server = await startTransport(
      { hostname },
      { onDisconnect: () => disconnected.resolve() },
    );
    const { socket, connection, closed } = await withDeadline(
      server.connect(),
      1000,
      'client connect',
    );
    expect(socket.remoteAddress).toBe(hostname);
    socket.end();
    await withDeadline(closed, 1000, 'client close');
    await withDeadline(disconnected.promise, 1000, 'onDisconnect');
    expect(server.disconnected).toHaveLength(1);
    expect(server.disconnected[0].connection).toBe(connection);
  });

  test('a failed dial does not take the next connection', async () => {
    await using server = await startTransport();
    const failure = new Error('dial failed');
    using dial = spyOn(Bun, 'connect').mockRejectedValueOnce(failure);
    expect(await rejectionOf(server.connect())).toBe(failure);
    const retry = await withDeadline(server.connect(), 1000, 'retry');
    expect(dial).toHaveBeenCalledTimes(2);
    await retry.connection.send('ok');
    expect((await retry.read(4)).toString()).toBe('ok\r\n');
  });

  test.each(['first', 'second'] as const)(
    'the other client connects before the %s dial fails',
    async (delayed) => {
      await using server = await startTransport();
      const pending = Promise.withResolvers<never>();
      const failure = new Error('delayed dial failure');
      const connect = Bun.connect;
      using dial = spyOn(Bun, 'connect');
      if (delayed === 'second') dial.mockImplementationOnce(connect);
      dial.mockReturnValueOnce(pending.promise);
      const first = server.connect();
      const second = server.connect();
      const failed = rejectionOf(delayed === 'first' ? first : second);
      const success = delayed === 'first' ? second : first;
      try {
        const client = await withDeadline(success, 1000, 'concurrent dial');
        expect(dial).toHaveBeenCalledTimes(2);
        await client.connection.send('ok');
        expect((await client.read(4)).toString()).toBe('ok\r\n');
        expect(Bun.peek.status(failed)).toBe('pending');
      } finally {
        pending.reject(failure);
      }
      expect(await failed).toBe(failure);
    },
  );

  test('concurrent clients receive their own transport connections', async () => {
    await using server = await startTransport();
    const clients = await Promise.all(
      Array.from({ length: 8 }, () => server.connect()),
    );
    for (const client of clients)
      client.socket.write(`${client.connection.id}\n`);
    await until(() => server.messages.length === clients.length, 'client ids');
    for (const { connection, payload } of server.messages) {
      expect(payload).toBe(connection.id);
    }
  });

  test.each(['open', 'dial', 'close'] as const)(
    'pairs a client when only %s exposes its local port',
    async (event) => {
      await using server = await startTransport(
        {},
        {
          onConnect: (connection) =>
            event === 'dial' ? undefined : connection.close('connection-limit'),
        },
      );
      const connect = Bun.connect;
      const closed = deferred<void>();
      using dial = spyOn(Bun, 'connect').mockImplementationOnce(
        async ({ socket, ...options }) => {
          if (!('port' in options)) throw new Error('expected a TCP dial');
          let localPort: number;
          const tcp = await connect({
            ...options,
            socket: {
              ...socket,
              open(client) {
                // A reset can leave Bun without a remote port even at open.
                Object.defineProperty(client, 'remotePort', {
                  value: undefined,
                });
                localPort = client.localPort;
                return event === 'open' ? socket.open?.(client) : undefined;
              },
              close(client) {
                // Expose the local port at exactly one of the three callbacks.
                Object.defineProperty(client, 'localPort', {
                  value: event === 'close' ? localPort : undefined,
                });
                closed.resolve();
                return socket.close?.(client);
              },
            },
          });
          if (event !== 'dial') await closed.promise;
          return tcp;
        },
      );
      const client = await withDeadline(server.connect(), 1000, 'pairing');
      if (event === 'dial') await client.connection.close('connection-limit');
      await withDeadline(client.closed, 1000, 'client close');
      expect(dial).toHaveBeenCalledTimes(1);
      expect(server.disconnected[0]?.connection).toBe(client.connection);
    },
  );

  test('a socket closing before onConnect rejects the unpaired client', async () => {
    await using server = await startTransport();
    // Dial another listener that closes immediately, so this server never pairs it.
    await using peer = await startTransport(
      {},
      {
        onConnect: (connection) => connection.close('connection-limit'),
      },
    );
    const port = peer.transport.port;
    if (port === undefined) throw new Error('missing peer port');
    const connect = Bun.connect;
    using dial = spyOn(Bun, 'connect').mockImplementationOnce(({ socket }) =>
      connect({ hostname: '127.0.0.1', port, socket }),
    );
    const error = await rejectionOf(
      withDeadline(server.connect(), 1000, 'pairing'),
    );
    expect(error.message).toContain('closed before onConnect');
    expect(dial).toHaveBeenCalledTimes(1);
  });

  test('disposal terminates clients even if transport stop rejects', async () => {
    await using server = await startTransport();
    const { closed } = await server.connect();
    const failure = new Error('stop failed');
    using stop = spyOn(server.transport, 'stop').mockRejectedValueOnce(failure);
    expect(await rejectionOf(server[Symbol.asyncDispose]())).toBe(failure);
    expect(stop).toHaveBeenCalledTimes(1);
    await withDeadline(closed, 1000, 'client cleanup');
  });
});

describe('TelnetTransport lifecycle', () => {
  test('binds port zero once and refuses invalid state transitions', async () => {
    const transport = new TelnetTransport();
    expect(transport.port).toBeUndefined();
    expect((await rejectionOf(transport.stop())).message).toContain(
      'cannot stop while idle',
    );
    await transport.start(handlers);
    try {
      expect(transport.port).toBeGreaterThan(0);
      expect((await rejectionOf(transport.start(handlers))).message).toContain(
        'cannot start while started',
      );
    } finally {
      await transport.stop();
    }
    expect(transport.port).toBeUndefined();
    expect((await rejectionOf(transport.stop())).message).toContain(
      'cannot stop while stopped',
    );
    expect((await rejectionOf(transport.start(handlers))).message).toContain(
      'cannot start while stopped',
    );
  });

  test('a failed bind permits retry without an intervening stop', async () => {
    const hostname = rebindHostname();
    await using server = await startTransport({ hostname });
    const port = server.transport.port;
    const other = new TelnetTransport({ hostname, port });
    expect(await rejectionOf(other.start(handlers))).toMatchObject({
      code: 'EADDRINUSE',
    });
    expect(other.port).toBeUndefined();
    await server.transport.stop();
    await other.start(handlers);
    try {
      expect(other.port).toBe(port);
    } finally {
      await other.stop();
    }
  });

  test('a real bind failure survives layer cleanup and permits retry', async () => {
    const hostname = rebindHostname();
    const { transport: owner } = await startTransport({ hostname });
    const port = owner.port;
    const transport = new TelnetTransport({ hostname, port });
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
    await transport.start(handlers);
    try {
      expect(transport.port).toBe(port);
    } finally {
      await transport.stop();
    }
  });

  test.each(['onConnect', 'onMessage', 'onDisconnect'] as const)(
    'rejects a reentrant stop from %s without starting shutdown',
    async (name) => {
      const result = deferred<Error>();
      await using server = await startTransport(
        {},
        {
          async [name](): Promise<void> {
            if (name === 'onMessage') await Promise.resolve();
            result.resolve(await rejectionOf(server.transport.stop()));
          },
        },
      );
      const { socket } = await server.connect();
      if (name === 'onMessage') socket.write('stop\n');
      if (name === 'onDisconnect') socket.end();
      const error = await withDeadline(result.promise, 1000, 'reentrant stop');
      expect(error.message).toContain('cannot stop from a transport handler');
      expect(server.transport.port).toBeGreaterThan(0);
      await server.transport.stop();
    },
  );

  test('stop closes clients without disconnect reports and awaits in-flight handlers', async () => {
    const gate = deferred<void>();
    await using server = await startTransport(
      {},
      { onMessage: () => gate.promise },
    );
    const { connection, socket, closed } = await server.connect();
    socket.write('wait\n');
    await until(() => server.messages.length === 1, 'pending message');
    const stopping = server.transport.stop();
    try {
      await closed;
      expect(Bun.peek.status(stopping)).toBe('pending');
      expect(server.transport.port).toBeUndefined();
    } finally {
      gate.resolve();
      await stopping;
    }
    expect(server.disconnected).toHaveLength(0);
    expect((await rejectionOf(connection.send('late'))).message).toContain(
      'stopped',
    );
    expect(
      (await rejectionOf(connection.close('event-backlog'))).message,
    ).toContain('stopped');
  });

  test.each(['end', 'terminate'] as const)(
    'peer %s reports the original object exactly once and retires its id',
    async (action) => {
      await using server = await startTransport({ logger: throwingLogger() });
      const { connection, socket } = await server.connect();
      expect(connection.id).toMatch(/^[0-9a-f-]{36}$/);
      socket[action]();
      await until(() => server.disconnected.length > 0, 'disconnect');
      const other = await server.connect();
      expect(other.connection.id).not.toBe(connection.id);
      expect(server.disconnected).toHaveLength(1);
      expect(server.disconnected[0].connection).toBe(connection);
      expect(server.disconnected[0].reason).toBe('peer closed');
      expect((await rejectionOf(connection.send('x'))).message).toContain(
        'not open',
      );
      expect(
        (await rejectionOf(connection.close('event-backlog'))).message,
      ).toContain('not open');
    },
  );

  test.each(['connection-limit', 'event-backlog', 'refusal-backlog'] as const)(
    'close(%s) on the first line prevents delivery of the second in the same write',
    async (reason) => {
      await using server = await startTransport(
        {},
        { onMessage: (connection) => connection.close(reason) },
      );
      const { connection, socket, closed } = await server.connect();
      // @ts-expect-error Runtime validation must reject inherited property names too.
      const invalid = connection.close('toString');
      expect((await rejectionOf(invalid)).message).toContain(
        'unknown transport close reason',
      );
      socket.write('first\nsecond\n');
      await closed;
      expect(server.messages).toEqual([{ connection, payload: 'first' }]);
      expect(server.disconnected).toEqual([{ connection, reason }]);
      expect((await rejectionOf(connection.send('late'))).message).toContain(
        'not open',
      );
      expect((await rejectionOf(connection.close(reason))).message).toContain(
        'not open',
      );
    },
  );

  test('resets the idle deadline on both inbound and outbound data', async () => {
    await withFakeTimers(async () => {
      const activity = deferred<void>();
      await using server = await startTransport(
        { idleTimeoutSeconds: 1 },
        { onMessage: () => activity.resolve() },
      );
      const { connection, socket } = await server.connect();
      vi.advanceTimersByTime(800);
      socket.write('keepalive\n');
      await activity.promise;
      expect(server.messages).toHaveLength(1);
      vi.advanceTimersByTime(800);
      await connection.send('reply');
      vi.advanceTimersByTime(999);
      expect(server.disconnected).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(server.disconnected).toEqual([
        { connection, reason: 'idle timeout' },
      ]);
    });
  });

  test('zero disables idle expiry', async () => {
    await withFakeTimers(async () => {
      await using server = await startTransport({ idleTimeoutSeconds: 0 });
      const { connection } = await server.connect();
      vi.advanceTimersByTime(60_000);
      await connection.send('live');
      expect(server.disconnected).toEqual([]);
    });
  });

  test.each(['onConnect', 'onMessage', 'onDisconnect'] as const)(
    'isolates a failed %s and keeps serving a second client',
    async (name) => {
      const { logger, lines } = recordingLogger();
      let first = true;
      await using server = await startTransport(
        { logger },
        {
          [name]() {
            if (!first) return undefined;
            first = false;
            if (name === 'onConnect') throw new Error('handler boom');
            return Promise.reject(new Error('handler boom'));
          },
        },
      );
      const bad = await server.connect();
      if (name === 'onMessage') bad.socket.write('bad\n');
      if (name === 'onDisconnect') bad.socket.end();
      await bad.closed;
      await until(() => lines.length > 0, 'handler diagnostic');
      expect(lines).toEqual([
        {
          level: 'error',
          message: 'transport handler failed; closing connection',
          fields: {
            code: 'TRANSPORT_HANDLER_FAILED',
            connectionId: bad.connection.id,
            reason: 'handler boom',
            transport: 'telnet',
          },
        },
      ]);
      expect(server.disconnected).toHaveLength(1);
      expect(server.disconnected[0].reason).toBe(
        name === 'onDisconnect' ? 'peer closed' : 'handler failed',
      );
      const good = await server.connect();
      good.socket.write('still open\n');
      await until(
        () => server.messages.at(-1)?.payload === 'still open',
        'healthy connection',
      );
      expect(server.disconnected).toHaveLength(1);
    },
  );

  test('contains an exception in a socket callback to that socket', async () => {
    const { logger, lines } = recordingLogger();
    await using server = await startTransport({ logger });
    const bad = await server.connect();
    using read = spyOn(TelnetParser.prototype, 'read').mockImplementationOnce(
      () => {
        throw new Error('parser failure');
      },
    );
    bad.socket.write('bad\n');
    await bad.closed;
    expect(read).toHaveBeenCalledTimes(1);
    expect(server.disconnected).toEqual([
      { connection: bad.connection, reason: 'socket error' },
    ]);
    expect(lines).toEqual([
      {
        level: 'error',
        message: 'telnet socket handler failed',
        fields: {
          code: 'TRANSPORT_ERROR',
          reason: 'parser failure',
          connectionId: bad.connection.id,
          transport: 'telnet',
        },
      },
    ]);
    const good = await server.connect();
    good.socket.write('ok\n');
    await until(() => server.messages.length === 1, 'healthy connection');
  });
});
