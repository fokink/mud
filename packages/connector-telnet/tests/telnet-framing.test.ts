import { describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';

import { encodeLine, TelnetParser } from '../src/telnet-framing.ts';

function parse(...chunks: Uint8Array[]) {
  const parser = new TelnetParser(8);
  const events = [];
  for (const chunk of chunks) events.push(...parser.read(chunk));
  return events;
}

describe('Telnet framing', () => {
  test('every split and byte-at-a-time input gives the same lines and negotiations', () => {
    // Split a UTF-8 sequence around WILL; LF and CR also occur as option bytes.
    const bytes = Buffer.from([
      0xe4, 255, 251, 10, 0xb8, 0xad, 255, 241, 13, 255, 253, 13, 10, 255, 252,
      10, 255, 254, 13, 97, 255, 250, 1, 13, 10, 255, 255, 240, 10, 255, 251, 0,
      255, 240, 98, 10, 255, 255, 10, 13, 10, 10, 97, 13, 13, 10, 0x80, 10, 99,
      255, 253,
    ]);
    const expected: ReturnType<typeof parse> = [
      {
        kind: 'reply',
        frame: { wire: Uint8Array.of(255, 254, 10), payloadBytes: 3 },
      },
      {
        kind: 'reply',
        frame: { wire: Uint8Array.of(255, 252, 13), payloadBytes: 3 },
      },
      ...['中', 'ab', '\uFFFD', '', '', 'a\r', '\uFFFD'].map((payload) => ({
        kind: 'line' as const,
        payload,
      })),
    ];
    expect(parse(bytes)).toEqual(expected);
    for (let split = 0; split <= bytes.length; split++) {
      expect(parse(bytes.subarray(0, split), bytes.subarray(split))).toEqual(
        expected,
      );
    }
    expect(parse(...[...bytes].map((byte) => Uint8Array.of(byte)))).toEqual(
      expected,
    );
  });

  test('counts only decoded Telnet data bytes, before UTF-8 replacement', () => {
    const parser = new TelnetParser(1);
    expect([...parser.read(Uint8Array.of(255, 255, 13, 255, 250))]).toEqual([]);
    expect([...parser.read(new Uint8Array(32_000))]).toEqual([]);
    expect([...parser.read(Uint8Array.of(255, 240, 10))]).toEqual([
      { kind: 'line', payload: '\uFFFD' },
    ]);
    expect([...parser.read(Buffer.from('x\r'))]).toEqual([]);
    expect([...parser.read(Buffer.from('y\n'))]).toEqual([
      { kind: 'oversize' },
    ]);
  });

  test('grows a fragmented line only as needed and resets the length at LF', () => {
    const payload = '你'.repeat(2000);
    const parser = new TelnetParser(Buffer.byteLength(payload));
    expect([...parser.read(Buffer.from(payload))]).toEqual([]);
    expect([...parser.read(Buffer.from('\r\nx\n'))]).toEqual([
      { kind: 'line', payload },
      { kind: 'line', payload: 'x' },
    ]);
  });

  test('snapshots caller bytes, escaping every IAC without billing escapes or CRLF', () => {
    const bytes = Uint8Array.of(255, 255, 0, 255);
    const frame = encodeLine(bytes, bytes.length);
    bytes.fill(10);
    expect(frame).toEqual({
      payloadBytes: 4,
      wire: Uint8Array.of(255, 255, 255, 255, 0, 255, 255, 13, 10),
    });
  });
});
