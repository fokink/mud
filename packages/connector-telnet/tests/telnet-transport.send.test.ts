import { describe, expect, test, vi } from 'bun:test';
import { Buffer } from 'node:buffer';

import type { TransportConnection } from '@fokink/mud-core';
import {
  recordingLogger,
  rejectionOf,
  withFakeTimers,
} from '@fokink/mud-test-support';

import { startTransport, until } from './support/telnet-transport.ts';

const MiB = 1024 * 1024;

/** Fill just the local TCP send buffer, without giving the loopback peer a turn to read. */
function blockedWrite(connection: TransportConnection) {
  const bytes = new Uint8Array(MiB);
  for (let attempt = 0; attempt < 32; attempt++) {
    const sent = connection.send(bytes);
    if (Bun.peek.status(sent) !== 'fulfilled') {
      expect(Bun.peek.status(sent)).toBe('pending');
      return { sent };
    }
  }
  throw new Error('expected TCP backpressure');
}

describe('TelnetTransport writes', () => {
  test('rejects CR/LF and oversize payloads without losing the connection', async () => {
    await using server = await startTransport({ maxMessageBytes: 3 });
    const { connection, read } = await server.connect();
    for (const payload of [
      '\r',
      'x\ny',
      Uint8Array.of(13),
      Uint8Array.of(10),
    ]) {
      expect((await rejectionOf(connection.send(payload))).message).toContain(
        'CR or LF',
      );
    }
    for (const payload of ['中x', new Uint8Array(4)]) {
      expect((await rejectionOf(connection.send(payload))).message).toContain(
        '4 bytes exceeds the 3 byte limit',
      );
    }
    const first = connection.send('中');
    expect(Bun.peek.status(first)).toBe('fulfilled');
    await Promise.all([
      first,
      connection.send(Uint8Array.of(255, 0, 255)),
      connection.send(''),
      connection.send(new Uint8Array()),
      connection.send('ok'),
    ]);
    const expected = Buffer.concat([
      Buffer.from('中\r\n'),
      Uint8Array.of(255, 255, 0, 255, 255),
      Buffer.from('\r\n\r\n\r\nok\r\n'),
    ]);
    expect(await read(expected.length)).toEqual(expected);
  });

  test('resumes real TCP short writes in order with negotiation between whole lines', async () => {
    const payload = Buffer.alloc(8 * MiB, 97);
    let blocked = false;
    await using server = await startTransport(
      { maxMessageBytes: payload.length, maxQueuedBytes: payload.length + 8 },
      {
        onMessage(connection, line) {
          const pending = connection.send(line === 'a' ? payload : 'last');
          if (line === 'a') blocked = Bun.peek.status(pending) === 'pending';
          return pending;
        },
      },
    );
    const { socket, read } = await server.connect();
    socket.write(Uint8Array.of(97, 10, 255, 251, 1, 98, 10));
    const suffix = Buffer.concat([
      Buffer.from('\r\n'),
      Uint8Array.of(255, 254, 1),
      Buffer.from('last\r\n'),
    ]);
    const wire = await read(payload.length + suffix.length);
    expect(blocked).toBe(true);
    expect(wire.subarray(0, payload.length).equals(payload)).toBe(true);
    expect(wire.subarray(payload.length)).toEqual(suffix);
  });

  test.each(['maxQueuedFrames', 'maxQueuedBytes'] as const)(
    'logs %s overflow once and closes the slow client',
    async (limit) => {
      const { logger, lines } = recordingLogger();
      const maxQueuedFrames = limit === 'maxQueuedFrames' ? 1 : 2;
      await using server = await startTransport({
        logger,
        maxQueuedFrames,
        maxQueuedBytes: MiB,
      });
      const { connection, closed } = await server.connect();
      const { sent } = blockedWrite(connection);
      const next = connection.send('中');
      const error = await rejectionOf(sent);
      expect(error.message).toContain(`send queue overflow (${limit})`);
      expect(await rejectionOf(next)).toBe(error);
      await closed;
      expect(server.disconnected).toEqual([
        { connection, reason: 'send queue full' },
      ]);
      expect((await rejectionOf(connection.send('late'))).message).toContain(
        'not open',
      );
      expect(lines).toEqual([
        {
          level: 'warn',
          message: 'send queue overflow; closing connection',
          fields: {
            connectionId: connection.id,
            transport: 'telnet',
            limit,
            queuedFrames: 1,
            queuedBytes: MiB,
            maxQueuedFrames,
            maxQueuedBytes: MiB,
            incomingBytes: 3,
            reason: error.message,
          },
        },
      ]);
    },
  );

  test('an internal negotiation reply cannot bypass the byte cap or leak a rejection', async () => {
    const { logger, lines } = recordingLogger();
    await using server = await startTransport({
      logger,
      maxMessageBytes: 2,
      maxQueuedBytes: 2,
    });
    const { connection, socket, closed } = await server.connect();
    socket.write(Uint8Array.of(255, 253, 1, 97, 10));
    await closed;
    expect(server.disconnected).toEqual([
      { connection, reason: 'send queue full' },
    ]);
    expect(server.messages).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0].fields).toMatchObject({
      limit: 'maxQueuedBytes',
      incomingBytes: 3,
      queuedFrames: 0,
    });
  });

  test('expires a partial TCP write and all waiting writes without waiting for drain', async () => {
    const { logger, lines } = recordingLogger();
    await using server = await startTransport({ logger, sendTimeoutMs: 100 });
    const { connection, closed } = await server.connect();
    await withFakeTimers(async () => {
      const { sent } = blockedWrite(connection);
      const tail = connection.send('later');
      vi.advanceTimersByTime(99);
      expect(Bun.peek.status(sent)).toBe('pending');
      vi.advanceTimersByTime(1);
      const cause = await rejectionOf(sent);
      expect(cause.message).toContain('send timed out after 100ms');
      expect((await rejectionOf(tail)).cause).toBe(cause);
      expect(lines).toEqual([
        {
          level: 'warn',
          message: 'send timed out; terminating connection',
          fields: {
            transport: 'telnet',
            connectionId: connection.id,
            queueDepth: 1,
            sendTimeoutMs: 100,
            reason: cause.message,
          },
        },
      ]);
    });
    await closed;
    expect(server.disconnected).toEqual([
      { connection, reason: 'send timeout' },
    ]);
  });

  test.each(['close', 'stop', 'reset'])(
    '%s fails writes behind a blocked head',
    async (action) => {
      await using server = await startTransport({
        sendTimeoutMs: Number.POSITIVE_INFINITY,
      });
      const { connection, socket } = await server.connect();
      const { sent } = blockedWrite(connection);
      const results = Promise.allSettled([
        sent,
        connection.send(new Uint8Array(MiB)),
        connection.send('tail'),
      ]);
      if (action === 'close') await connection.close('refusal-backlog');
      else if (action === 'stop') await server.transport.stop();
      else socket.terminate();
      const statuses = (await results).map((item) => item.status);
      if (action === 'reset') expect(statuses.at(-1)).toBe('rejected');
      else expect(statuses).toEqual(['rejected', 'rejected', 'rejected']);
      if (action === 'stop') {
        expect(server.disconnected).toEqual([]);
      } else {
        await until(() => server.disconnected.length > 0, 'disconnect');
        expect(server.disconnected).toHaveLength(1);
      }
    },
  );
});
