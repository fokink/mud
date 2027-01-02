import { describe, expect, test } from 'bun:test';

import { rejectionOf } from '@fokink/mud-test-support';

import { fakeConnection, sessionHarness } from '../support/connection-layer.ts';

describe('ConnectionLayer connection admission', () => {
  test.each([
    { kind: 'empty string', id: '' },
    { kind: 'undefined', id: undefined },
    { kind: 'null', id: null },
    { kind: 'number', id: 1 },
    { kind: 'boolean', id: true },
    { kind: 'object', id: { length: 1 } },
    { kind: 'array', id: ['id'] },
    { kind: 'symbol', id: Symbol('id') },
    { kind: 'bigint', id: 1n },
  ])(
    'rejects a transport id of type $kind before it can reach the executor or occupy a slot',
    async ({ id }) => {
      const { transport, layer, controlled, logs } = sessionHarness({
        maxConnections: 1,
      });
      await layer.start();
      const { connection, sent } = fakeConnection('invalid');
      // Simulate a transport violating the readonly string contract at runtime.
      Object.defineProperty(connection, 'id', { value: id });
      try {
        const error = await rejectionOf(layer.onConnect(connection));
        expect(error.message).toMatch(
          /connection id must be a non-empty string/,
        );
        await layer.onMessage(connection, '{"id":"1","method":"work"}');
        expect(layer.health().connections).toBe(0);
        expect(controlled.requests).toEqual([]);
        expect(sent).toEqual([]);
        expect(logs()).toContainEqual(
          expect.objectContaining({
            level: 'error',
            reason: 'transport connection id must be a non-empty string',
          }),
        );
        transport.connect('valid');
        await transport.receive('valid', '{"id":"2","method":"work"}');
        expect(controlled.finished).toEqual(['work']);
      } finally {
        await layer.stop();
      }
    },
  );

  test.each(['immediate', 'after-request'] as const)(
    'passes the semantic connection-limit reason; stop: %s',
    exercise,
  );

  test('frees a connection slot when a connection disconnects', async () => {
    const { transport, layer, controlled } = sessionHarness({
      maxConnections: 1,
    });
    await layer.start();

    transport.connect('c1');
    await transport.disconnect('c1');
    transport.connect('c2');

    expect(transport.closedWith('c2')).toBeUndefined();
    await transport.receive('c2', '{"id":"1","method":"next"}');
    expect(controlled.requests.map((request) => request.connectionId)).toEqual([
      'c2',
    ]);
    await layer.stop();
  });
});

async function exercise(mode: 'immediate' | 'after-request') {
  const { transport, layer, controlled, logs } = sessionHarness({
    maxConnections: 1,
  });
  await layer.start();
  try {
    // In immediate mode both connects and stop() must share one call stack:
    // yielding would let the refusal callback finish before shutdown starts.
    transport.connect('c1');
    transport.connect('c2');
    expect(transport.closedWith('c2')).toEqual({
      reason: 'connection-limit',
    });
    if (mode === 'immediate') return;

    // The refused connection never reaches the executor or receives a frame.
    expect(controlled.requests).toEqual([]);
    expect(transport.sentTo('c2')).toEqual([]);
    expect(() => transport.receive('c2', '{"id":"2","method":"next"}')).toThrow(
      /closed/,
    );
    const refused = logs().filter(
      (entry) => entry.msg === 'connection refused: connection limit reached',
    );
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      level: 'warn',
      connectionId: 'c2',
      limit: 1,
      closeReason: 'connection-limit',
    });

    // The admitted connection keeps working.
    await transport.receive('c1', '{"id":"1","method":"next"}');
    expect(controlled.requests.map((request) => request.connectionId)).toEqual([
      'c1',
    ]);
  } finally {
    await layer.stop();
  }
}
