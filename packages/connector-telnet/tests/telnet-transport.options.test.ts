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
        expect(create).toThrow(new RegExp(`^${name}\\b`));
        expect(create).toThrow(
          new RegExp(`, got ${RegExp.escape(String(value))}$`),
        );
      }
    },
  );

  test('requires a nonempty string hostname', () => {
    expect(() => new TelnetTransport({ hostname: '' })).toThrow(RangeError);
    // @ts-expect-error JavaScript callers can pass a non-string hostname.
    expect(() => new TelnetTransport({ hostname: 0 })).toThrow(TypeError);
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
    expect(
      () => new TelnetTransport({ maxMessageBytes, maxQueuedBytes }),
    ).toThrow(
      new RegExp(
        String.raw`^maxQueuedBytes \(${maxQueuedBytes}\) .*\bmaxMessageBytes \(${maxMessageBytes}\)$`,
      ),
    );
  });
});
