import { describe, expect, test } from 'bun:test';

import { TelnetTransport } from '../src/index.ts';
import { resolveTelnetTransportSettings } from '../src/telnet-transport-options.ts';

const intErrors = [
  -1,
  1.25,
  Number.NaN,
  Number.NEGATIVE_INFINITY,
  Number.POSITIVE_INFINITY,
];
const invalid: [string, unknown[]][] = [
  ['port', [...intErrors, 65_536]],
  ['maxMessageBytes', [...intErrors, 0]],
  ['idleTimeoutSeconds', intErrors],
  ['sendTimeoutMs', [-1, 0, Number.NaN, Number.NEGATIVE_INFINITY, 2 ** 31]],
  ['maxQueuedFrames', [...intErrors, 0]],
  ['maxQueuedBytes', [...intErrors, 0]],
];

describe('TelnetTransport options', () => {
  test('resolves loopback, byte, frame and time defaults', () => {
    expect(resolveTelnetTransportSettings({})).toEqual({
      hostname: '127.0.0.1',
      port: 0,
      maxMessageBytes: 1024 * 1024,
      idleTimeoutSeconds: 30,
      sendTimeoutMs: 30_000,
      maxQueuedFrames: 1024,
      maxQueuedBytes: 4 * 1024 * 1024,
    });
    expect(new TelnetTransport().sendTimeoutMs).toBe(30_000);
  });

  test.each(invalid)(
    'rejects bad types and out-of-range %s',
    (name, values) => {
      for (const value of [...values, '1', null]) {
        const create = () => new TelnetTransport({ [name]: value });
        expect(create).toThrow(
          typeof value === 'number' ? RangeError : TypeError,
        );
        expect(create).toThrow(new RegExp(`^${RegExp.escape(name)}\\s`));
        expect(create).toThrow(
          new RegExp(`, got ${RegExp.escape(String(value))}$`),
        );
      }
    },
  );

  test('requires a nonempty string hostname', () => {
    for (const [hostname, Expected, suffix] of [
      ['', RangeError, /, got ""$/],
      [0, TypeError, /, got 0$/],
    ] as const) {
      // @ts-expect-error JavaScript callers can pass a non-string hostname.
      const create = () => new TelnetTransport({ hostname });
      expect(create).toThrow(Expected);
      expect(create).toThrow(/^hostname\s/);
      expect(create).toThrow(suffix);
    }
  });

  test.each([0.25, 2 ** 31 - 1, Number.POSITIVE_INFINITY])(
    'exposes a legal send bound of %d ms',
    (sendTimeoutMs) => {
      const transport = new TelnetTransport({
        hostname: 'localhost',
        port: 65_535,
        idleTimeoutSeconds: 0,
        sendTimeoutMs,
        maxMessageBytes: 1,
        maxQueuedBytes: 1,
        maxQueuedFrames: 1,
      });
      expect(transport.sendTimeoutMs).toBe(sendTimeoutMs);
    },
  );

  test('always fits a maximum-size payload in the default queue', () => {
    const maxMessageBytes = 8 * 1024 * 1024;
    expect(
      resolveTelnetTransportSettings({ maxMessageBytes }).maxQueuedBytes,
    ).toBe(maxMessageBytes);
    const maxQueuedBytes = maxMessageBytes - 1;
    const tooSmall = () =>
      new TelnetTransport({ maxMessageBytes, maxQueuedBytes });
    expect(tooSmall).toThrow(RangeError);
    expect(tooSmall).toThrow(
      new RegExp(
        String.raw`^maxQueuedBytes \(${maxQueuedBytes}\) .*\smaxMessageBytes \(${maxMessageBytes}\)$`,
      ),
    );
  });
});
