import { describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';

import { recordingLogger } from '@fokink/mud-test-support';

import { startTransport, until } from './support/telnet-transport.ts';

describe('TelnetTransport inbound lines', () => {
  test('echoes split UTF-8, LF, CRLF and empty lines as CRLF', async () => {
    await using server = await startTransport(
      {},
      { onMessage: (connection, payload) => connection.send(payload) },
    );
    const { connection, socket, read } = await server.connect();
    // Wait for an IAC reply in the middle of a character to force a TCP split.
    socket.write(Uint8Array.of(0xe4, 255, 251, 1));
    expect(await read(3)).toEqual(Buffer.from([255, 254, 1]));
    expect(server.messages).toEqual([]);
    socket.write(
      Buffer.concat([
        Uint8Array.of(0xb8, 0xad),
        Buffer.from('文\r\n\nlook\n\r\n'),
      ]),
    );
    const expected = Buffer.concat([
      Uint8Array.of(255, 254, 1),
      Buffer.from('中文\r\n\r\nlook\r\n\r\n'),
    ]);
    expect(await read(expected.length)).toEqual(expected);
    expect(server.messages.map((event) => event.payload)).toEqual([
      '中文',
      '',
      'look',
      '',
    ]);
    for (const event of server.messages)
      expect(event.connection).toBe(connection);
  });

  test('interleaves raw replies and whole lines without echoing commands or SB', async () => {
    await using server = await startTransport(
      {},
      { onMessage: (connection, payload) => connection.send(payload) },
    );
    const { socket, read } = await server.connect();
    socket.write(
      Buffer.concat([
        Buffer.from('a\n'),
        Uint8Array.of(255, 253, 31),
        Buffer.from('b'),
        Uint8Array.of(255, 252, 1, 255, 254, 3),
        // SB contains a line break and an escaped IAC followed by a bare SE.
        Uint8Array.of(255, 250, 31, 0, 10, 255, 255, 240, 10, 255, 240),
        Uint8Array.of(255, 251, 3),
        Buffer.from('c'),
        Uint8Array.of(255, 255, 255, 241, 10),
      ]),
    );
    const expected = Buffer.concat([
      Buffer.from('a\r\n'),
      Uint8Array.of(255, 252, 31, 255, 254, 3),
      Buffer.from('bc\uFFFD\r\n'),
    ]);
    expect(await read(expected.length)).toEqual(expected);
    expect(server.messages.map((event) => event.payload)).toEqual([
      'a',
      'bc\uFFFD',
    ]);
  });

  test('terminates only the overlong line, even before LF, and logs no payload', async () => {
    const { logger, lines } = recordingLogger();
    await using server = await startTransport({ maxMessageBytes: 3, logger });
    const bad = await server.connect();
    const good = await server.connect();
    bad.socket.write('中x');
    await bad.closed;
    expect(server.messages).toEqual([]);
    expect(server.disconnected).toEqual([
      { connection: bad.connection, reason: 'message too large' },
    ]);
    expect(lines).toEqual([
      {
        level: 'warn',
        message: 'inbound message too large; terminating connection',
        fields: {
          code: 'TRANSPORT_MESSAGE_TOO_LARGE',
          reason: 'message too large',
          transport: 'telnet',
          connectionId: bad.connection.id,
          maxMessageBytes: 3,
        },
      },
    ]);
    good.socket.write('中\r\na\rb\n');
    await until(() => server.messages.length === 2, 'two legal lines');
    expect(server.messages.map((event) => event.payload)).toEqual([
      '中',
      'a\rb',
    ]);
  });

  test('drops unfinished input and IAC sequences on disconnect', async () => {
    await using server = await startTransport();
    const { socket } = await server.connect();
    socket.write(Uint8Array.of(97, 10, 98, 255, 251));
    socket.end();
    await until(() => server.disconnected.length === 1, 'disconnect');
    const next = await server.connect();
    next.socket.write('x\n');
    await until(() => server.messages.length === 2, 'a new line');
    expect(server.messages.map((event) => event.payload)).toEqual(['a', 'x']);
  });
});
