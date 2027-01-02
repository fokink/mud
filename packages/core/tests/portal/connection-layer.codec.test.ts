import { describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';

import { parseFrame } from '@fokink/mud-test-support';

import type { Codec } from '../../src/shared/codec.ts';
import { JsonCodec } from '../../src/shared/codec.ts';
import {
  Base64Codec,
  fakeConnection,
  harness,
  lastFrame,
  sessionHarness,
} from '../support/connection-layer.ts';

async function receiveInvalidJson(resources: AsyncDisposableStack) {
  const h = await harness();
  resources.defer(() => h.layer.stop());
  h.transport.connect('c1');
  await h.transport.receive('c1', 'not json');
  return h;
}

describe('ConnectionLayer codec', () => {
  test('uses an injected codec instead of JSON', async () => {
    const { transport, dispatcher } = await harness({
      codec: new Base64Codec(),
    });
    dispatcher.register('echo', async (_ctx, payload) => payload, {
      access: 'public',
    });
    transport.connect('c1');

    const request = Buffer.from(
      '{"id":"r1","method":"echo","payload":42}',
      'utf8',
    ).toString('base64');
    await transport.receive('c1', request);

    const reply = transport.sentTo('c1').at(-1);
    if (reply === undefined) {
      throw new Error('expected a reply');
    }
    const decoded = Buffer.from(String(reply), 'base64').toString('utf8');
    expect(parseFrame(decoded)).toEqual({ id: 'r1', ok: true, result: 42 });
  });

  test('JSON codec rejects a non-object envelope', () => {
    const codec = new JsonCodec();

    expect(() => codec.decode('"hello"')).toThrow(/JSON object/);
    expect(() => codec.decode('[1,2]')).toThrow(/JSON object/);
  });

  test('JSON codec keeps a success with no value distinguishable', () => {
    const codec = new JsonCodec();

    const text = codec.encode({ id: 'r1', ok: true, result: undefined });

    // `ok:true` is what makes this different from "nothing was written".
    expect(parseFrame(text)).toEqual({ id: 'r1', ok: true });
  });

  test('JSON codec writes the error branch without a result field', () => {
    const codec = new JsonCodec();

    const text = codec.encode({
      id: 'r1',
      ok: false,
      error: { code: 'X', message: 'y' },
    });

    expect(parseFrame(text)).toEqual({
      id: 'r1',
      ok: false,
      error: { code: 'X', message: 'y' },
    });
  });

  test('answers invalid JSON with INVALID_ENVELOPE and an empty id', async () => {
    await using resources = new AsyncDisposableStack();
    const { transport } = await receiveInvalidJson(resources);

    const frame = lastFrame(transport, 'c1');
    expect(frame.id).toBe('');
    expect(frame.ok).toBe(false);
    expect(frame.error).toMatchObject({ code: 'INVALID_ENVELOPE' });
  });

  test('rejects an empty id from a custom codec as an invalid envelope', async () => {
    const json = new JsonCodec();
    const emptyIdCodec: Codec = {
      encode: (value) => json.encode(value),
      decode: () => ({ id: '', method: 'echo', payload: null }),
    };
    let created = 0;
    let ran = false;
    const { transport, dispatcher, logs } = await harness({
      codec: emptyIdCodec,
      createRequestId: () => {
        created += 1;
        return `req-${created}`;
      },
    });
    dispatcher.register(
      'echo',
      async () => {
        ran = true;
        return null;
      },
      { access: 'public' },
    );
    transport.connect('c1');

    await transport.receive('c1', 'custom frame');

    // The empty id is treated like a frame that could not be decoded: it never
    // mints a request id, never reaches a handler and never becomes a log line
    // with `clientRequestId: ''`.
    expect(lastFrame(transport, 'c1')).toMatchObject({
      id: '',
      ok: false,
      error: { code: 'INVALID_ENVELOPE' },
    });
    expect(created).toBe(0);
    expect(ran).toBe(false);
    const rejected = logs().filter(
      (entry) => entry.code === 'INVALID_ENVELOPE',
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).not.toHaveProperty('clientRequestId');
  });

  test.each([
    { label: 'numeric id', id: 1, method: 'echo' },
    { label: 'empty method', id: 'bad', method: '' },
    { label: 'numeric method', id: 'bad', method: 1 },
  ])(
    'rejects a custom codec’s $label without correlation in every admission path',
    async ({ id, method }) => {
      const json = new JsonCodec();
      // A custom decoder can violate its TypeScript contract at runtime.
      const invalid: unknown = { id, method, payload: null };
      const codec: Codec = {
        encode: (frame) => json.encode(frame),
        decode: () => invalid as ReturnType<Codec['decode']>,
      };
      let minted = 0;
      const { layer, controlled, logs } = sessionHarness({
        codec,
        maxQueuedPerConnection: 1,
        createRequestId: () => `req-${++minted}`,
      });
      await layer.start();
      const { connection, sent } = fakeConnection('c1');
      await layer.onConnect(connection);
      const ordered = layer.onMessage(connection, 'ordered');
      // The writer starts on a microtask; the first seat is still occupied.
      const full = layer.onMessage(connection, 'full');
      await Promise.all([ordered, full]);
      const stopping = layer.stop();
      await layer.onMessage(connection, 'late');
      await stopping;
      expect(sent.map(parseFrame)).toMatchObject([
        { id: '', ok: false, error: { code: 'FRAMEWORK_QUEUE_FULL' } },
        { id: '', ok: false, error: { code: 'INVALID_ENVELOPE' } },
        { id: '', ok: false, error: { code: 'FRAMEWORK_SHUTDOWN' } },
      ]);
      expect(minted).toBe(0);
      expect(controlled.requests).toEqual([]);
      const entries = logs();
      const codes = entries.map((entry) => entry.code);
      expect(codes).toContain('FRAMEWORK_QUEUE_FULL');
      expect(codes).toContain('INVALID_ENVELOPE');
      expect(codes).toContain('FRAMEWORK_SHUTDOWN');
      for (const line of entries) {
        expect(line).not.toHaveProperty('clientRequestId');
        expect(line).not.toHaveProperty('requestId');
      }
    },
  );

  test('answers a missing id or method with INVALID_ENVELOPE', async () => {
    const { transport } = await harness();
    transport.connect('c1');

    await transport.receive('c1', '{"method":"echo"}');
    await transport.receive('c1', '{"id":"r2"}');
    await transport.receive('c1', '{"id":"","method":"echo"}');

    const frames = transport.sentTo('c1').map(parseFrame);
    expect(frames).toHaveLength(3);
    for (const frame of frames) {
      expect(frame.id).toBe('');
      expect(frame.ok).toBe(false);
      expect(frame.error).toMatchObject({ code: 'INVALID_ENVELOPE' });
    }
  });

  test('logs a rejected envelope at warn with its length', async () => {
    await using resources = new AsyncDisposableStack();
    const { logs } = await receiveInvalidJson(resources);

    const rejected = logs().filter(
      (entry) => entry.code === 'INVALID_ENVELOPE',
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({
      level: 'warn',
      connectionId: 'c1',
      rawLength: 8,
    });
  });
});
