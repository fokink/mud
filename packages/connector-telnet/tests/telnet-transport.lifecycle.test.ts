import { describe, expect, spyOn, test, vi } from 'bun:test';

import {
  deferred,
  recordingLogger,
  rejectionOf,
  throwingLogger,
  withFakeTimers,
} from '@fokink/mud-test-support';

import { TelnetTransport } from '../src/index.ts';
import { TelnetParser } from '../src/telnet-framing.ts';
import { startTransport, until } from './support/telnet-transport.ts';

const handlers = { onConnect() {}, onMessage() {}, onDisconnect() {} };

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

  test('a failed bind leaves the transport idle for retry', async () => {
    await using server = await startTransport();
    const port = server.transport.port;
    const other = new TelnetTransport({ port });
    await rejectionOf(other.start(handlers));
    expect(other.port).toBeUndefined();
    await server.transport.stop();
    await other.start(handlers);
    try {
      expect(other.port).toBe(port);
    } finally {
      await other.stop();
    }
  });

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
    'close(%s) prevents delivery of the next line in the same TCP data callback',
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
