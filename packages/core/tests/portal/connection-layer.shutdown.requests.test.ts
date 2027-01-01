import { afterEach, beforeEach, describe, expect, vi, test } from 'bun:test';

import { nextTurn, parseFrame } from '@fokink/mud-test-support';

import { ConnectionLayer } from '../../src/portal/connection-layer.ts';
import type { Codec } from '../../src/shared/codec.ts';
import { JsonCodec } from '../../src/shared/codec.ts';
import type { ServerEvent } from '../../src/shared/events.ts';
import { EMPTY_BACKLOG } from '../support/connection-layer.events.ts';
import {
  fakeConnection,
  layerLogs,
  scriptedExecutor,
  scriptedTransport,
  sessionHarness,
} from '../support/connection-layer.ts';

function refusalLayer(codec?: Codec) {
  const order: string[] = [];
  const { executor } = scriptedExecutor(order);
  const { transport } = scriptedTransport(order);
  const { logger, logs } = layerLogs();
  const layer = new ConnectionLayer({ transport, executor, codec, logger });
  return { layer, logs };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

function connectionEvent(eventId: string, connectionId = 'c1'): ServerEvent {
  return {
    eventId,
    targets: [{ kind: 'connection', connectionId }],
    event: 'note',
    payload: 'x',
  };
}

describe('ConnectionLayer shutdown', () => {
  test('answers a request that arrives during shutdown with FRAMEWORK_SHUTDOWN', async () => {
    const { layer, logs } = refusalLayer();
    await layer.start();
    const { connection, sent } = fakeConnection('c1');
    await layer.onConnect(connection);

    const stopping = layer.stop();
    await layer.onMessage(connection, '{"id":"late","method":"work"}');
    await stopping;

    const frame = parseFrame(sent[0] ?? '{}');
    expect(frame).toEqual({
      id: 'late',
      ok: false,
      error: {
        code: 'FRAMEWORK_SHUTDOWN',
        message: 'connection layer is shutting down',
      },
    });
    expect(
      logs().filter((entry) => entry.code === 'FRAMEWORK_SHUTDOWN'),
    ).toHaveLength(1);
  });

  test('logs the client ID of a request refused during shutdown', async () => {
    const { layer, logs } = refusalLayer();
    await layer.start();
    const { connection } = fakeConnection('c1');
    await layer.onConnect(connection);

    const stopping = layer.stop();
    await layer.onMessage(connection, '{"id":"client-late","method":"work"}');
    await stopping;

    const refusals = logs().filter(
      (entry) => entry.code === 'FRAMEWORK_SHUTDOWN',
    );
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({
      level: 'warn',
      connectionId: 'c1',
      clientRequestId: 'client-late',
      reason: 'request arrived after shutdown started',
    });
    expect(refusals[0]).not.toHaveProperty('requestId');
  });

  test('refuses an undecodable frame during shutdown without a clientRequestId log field', async () => {
    const { layer, logs } = refusalLayer();
    await layer.start();
    const { connection, sent } = fakeConnection('c1');
    await layer.onConnect(connection);

    const stopping = layer.stop();
    await layer.onMessage(connection, 'not json');
    await stopping;

    // The wire reply keeps the documented empty id; the log must not report an
    // empty `clientRequestId` for a frame that never had one.
    expect(parseFrame(sent[0] ?? '{}')).toEqual({
      id: '',
      ok: false,
      error: {
        code: 'FRAMEWORK_SHUTDOWN',
        message: 'connection layer is shutting down',
      },
    });
    const refusals = logs().filter(
      (entry) => entry.code === 'FRAMEWORK_SHUTDOWN',
    );
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).not.toHaveProperty('clientRequestId');
  });

  test('treats an empty id from a custom codec as uncorrelated during shutdown', async () => {
    const json = new JsonCodec();
    const emptyIdCodec: Codec = {
      encode: (value) => json.encode(value),
      decode: () => ({ id: '', method: 'late', payload: null }),
    };
    const { layer, logs } = refusalLayer(emptyIdCodec);
    await layer.start();
    const { connection, sent } = fakeConnection('c1');
    await layer.onConnect(connection);

    const stopping = layer.stop();
    await layer.onMessage(connection, 'custom frame');
    await stopping;

    // Shutdown has no INVALID_ENVELOPE path: an unreadable id becomes "no
    // correlation", so the reply keeps the documented empty id and the log
    // omits `clientRequestId` rather than reporting an empty key.
    expect(parseFrame(sent[0] ?? '{}')).toEqual({
      id: '',
      ok: false,
      error: {
        code: 'FRAMEWORK_SHUTDOWN',
        message: 'connection layer is shutting down',
      },
    });
    const refusals = logs().filter(
      (entry) => entry.code === 'FRAMEWORK_SHUTDOWN',
    );
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).not.toHaveProperty('clientRequestId');
  });
});

describe('ConnectionLayer shutdown drops requests that never started', () => {
  test('drops a request queued behind an unfinished event frame, once and by name', async () => {
    const h = sessionHarness({
      shutdownTimeoutMs: 20,
      createRequestId: () => 'req-1',
    });
    await h.layer.start();
    h.transport.connect('c1');

    // One event frame is on the wire and never settles: the writer is inside
    // the frame's write, so the request behind it cannot start.
    const held = h.transport.holdSends('c1');
    h.deliver(connectionEvent('e:0'));
    await held.entered;
    const request = h.transport.receive('c1', '{"id":"r1","method":"work"}');
    await nextTurn();
    // Read before `stop()`: a stopped transport cannot be inspected, and the
    // held frame is the only one on the wire at this point.
    const beforeStop = h.transport.sentTo('c1').map(parseFrame);

    const stopping = h.layer.stop();
    vi.advanceTimersByTime(40);
    await nextTurn();
    // The request was dropped, not left waiting on the writer; releasing the
    // frame lets the transport's own stop finish.
    held.release();
    await stopping;
    await request;
    await nextTurn();

    const dropped = h
      .logs()
      .filter((entry) => entry.code === 'REQUEST_DROPPED_AT_SHUTDOWN');
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({
      level: 'warn',
      requestId: 'req-1',
      method: 'work',
      clientRequestId: 'r1',
      connectionId: 'c1',
      reason: expect.stringContaining('drain budget'),
    });
    // It never ran, so nothing was written and no late path reported it.
    expect(h.controlled.started).not.toContain('work');
    expect(beforeStop).toEqual([
      {
        kind: 'event',
        eventId: 'e:0',
        event: 'note',
        payload: 'x',
      },
    ]);
    expect(
      h.logs().filter((entry) => entry.msg === 'request dropped before start'),
    ).toEqual([]);
    expect(
      h.logs().filter((entry) => entry.code === 'TRANSPORT_CLOSED'),
    ).toEqual([]);
    // Exactly one line: the drop is reported by the shutdown path and nowhere
    // else, so the two paths cannot both claim the same request.
    expect(
      h.logs().filter((entry) => entry.msg === 'request dropped at shutdown'),
    ).toHaveLength(1);
    // Nothing is left counted after the close.
    expect(h.layer.health().connections).toBe(0);
    expect(h.layer.health().eventBacklog).toEqual(EMPTY_BACKLOG);
  });

  test('lets a started request finish with its receipt while a waiting one is dropped', async () => {
    const h = sessionHarness({
      shutdownTimeoutMs: 20,
      createRequestId: (() => {
        let next = 0;
        return () => `req-${(next += 1)}`;
      })(),
    });
    await h.layer.start();
    h.transport.connect('c1');
    h.transport.connect('c2');

    // c1's request is already running and finishes inside the drain budget.
    const started = h.transport.receive('c1', '{"id":"a1","method":"work"}');
    // c2's request waits behind a frame that never settles, so its turn never
    // comes: the drain budget runs out with it still queued.
    const held = h.transport.holdSends('c2');
    h.deliver(connectionEvent('e:0', 'c2'));
    await held.entered;
    const waiting = h.transport.receive('c2', '{"id":"b1","method":"work"}');
    await nextTurn();

    const stopping = h.layer.stop();
    await started;
    const c1Frames = h.transport.sentTo('c1').map(parseFrame);
    vi.advanceTimersByTime(40);
    await nextTurn();
    held.release();
    await stopping;
    await waiting;
    await nextTurn();

    // The started request ran to completion and was answered; it is not a
    // shutdown casualty.
    expect(h.controlled.started).toContain('work');
    expect(c1Frames).toEqual([{ id: 'a1', ok: true, result: 'work' }]);
    expect(h.controlled.finished).toContain('work');

    const dropped = h
      .logs()
      .filter((entry) => entry.code === 'REQUEST_DROPPED_AT_SHUTDOWN');
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({
      requestId: 'req-2',
      method: 'work',
      clientRequestId: 'b1',
      connectionId: 'c2',
    });
  });

  test('a graceful shutdown still runs and answers a request that was only queued', async () => {
    const h = sessionHarness({ shutdownTimeoutMs: 5000 });
    await h.layer.start();
    h.transport.connect('c1');

    // One request is running, one waits behind it. Neither is stuck on a frame,
    // so the drain budget covers both: this is the normal close, and dropping
    // the waiting one would turn a graceful shutdown into an abrupt one.
    const running = h.transport.receive('c1', '{"id":"a1","method":"hang"}');
    await nextTurn();
    const queued = h.transport.receive('c1', '{"id":"b1","method":"work"}');
    await nextTurn();
    expect(h.controlled.started).toEqual(['hang']);

    const stopping = h.layer.stop();
    await nextTurn();
    h.controlled.release();
    await Promise.all([running, queued]);
    // Behaviour first: a premature drop shows up here rather than as a read on
    // a transport that already stopped.
    expect(h.controlled.started).toEqual(['hang', 'work']);
    expect(h.controlled.finished).toEqual(['hang', 'work']);
    expect(
      h.logs().filter((entry) => entry.code === 'REQUEST_DROPPED_AT_SHUTDOWN'),
    ).toEqual([]);
    expect(
      h.logs().filter((entry) => entry.msg === 'request dropped before start'),
    ).toEqual([]);
    // Read while the transport is still running: `stop()` has not resolved yet.
    const frames = h.transport.sentTo('c1').map(parseFrame);
    await stopping;

    expect(frames).toEqual([
      { id: 'a1', ok: true, result: 'hang' },
      { id: 'b1', ok: true, result: 'work' },
    ]);
  });
});
