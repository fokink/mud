import { afterEach, beforeEach, describe, expect, vi, test } from 'bun:test';

import {
  nextTurn,
  parseFrame,
  rejectionOf,
  silentLogger,
} from '@fokink/mud-test-support';

import { ConnectionLayer } from '../../src/portal/connection-layer.ts';
import { closeBudget } from '../../src/shared/budget.ts';
import type { Codec } from '../../src/shared/codec.ts';
import { JsonCodec } from '../../src/shared/codec.ts';
import type { ServerEvent } from '../../src/shared/events.ts';
import type { RequestExecutor } from '../../src/shared/executor.ts';
import { MAX_TIMER_DELAY_MS } from '../../src/shared/validation.ts';
import { EMPTY_BACKLOG } from '../support/connection-layer.events.ts';
import {
  fakeConnection,
  layerLogs,
  readyExecutor,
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

function shutdownExecutor({
  execute = () => Promise.resolve({ ok: true, result: null }),
  ...closeOptions
}: {
  execute?: RequestExecutor['execute'];
  close: RequestExecutor['close'];
  closeBudgetMs?: number;
}): RequestExecutor {
  return { ...readyExecutor(execute), ...closeOptions };
}

function shutdownLayer(
  executor: RequestExecutor,
  shutdownTimeoutMs: number,
  order: string[] = [],
) {
  const { transport, stopCalls } = scriptedTransport(order);
  const { logger, logs } = layerLogs();
  const layer = new ConnectionLayer({
    transport,
    executor,
    shutdownTimeoutMs,
    logger,
  });
  return { layer, logs, stopCalls };
}

function heldTransport() {
  const never = Promise.withResolvers<void>();
  let stops = 0;
  const transport = {
    start: () => Promise.resolve(),
    stop: () => {
      stops += 1;
      return never.promise;
    },
  };
  return { transport, stops: () => stops, never };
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
  test('still closes the executor when transport.stop throws, and a retry is idempotent (2b)', async () => {
    const order: string[] = [];
    const { executor, closeCalls } = scriptedExecutor(order);
    const scripted = scriptedTransport(order);
    scripted.failStop(new Error('socket refused to close'));
    const layer = new ConnectionLayer({
      transport: scripted.transport,
      executor,
    });
    await layer.start();

    const first = await rejectionOf(layer.stop());
    expect(first.message).toMatch(/refused to close/);
    expect(closeCalls()).toBe(1);
    // A second stop observes the same memoised run instead of starting over.
    const second = await rejectionOf(layer.stop());
    expect(second.message).toMatch(/refused to close/);
    expect(closeCalls()).toBe(1);
    expect(scripted.stopCalls()).toBe(1);
  });

  test('orders shutdown: refuse input, drain, close executor, stop transport', async () => {
    const order: string[] = [];
    const { executor } = scriptedExecutor(order);
    const scripted = scriptedTransport(order);
    const layer = new ConnectionLayer({
      transport: scripted.transport,
      executor,
      logger: silentLogger(),
    });
    await layer.start();
    const { connection } = fakeConnection('c1');
    await layer.onConnect(connection);

    await layer.stop();

    expect(order).toEqual([
      'executor.start',
      'transport.start',
      'executor.close',
      'transport.stop',
    ]);
  });

  test('drains an in-flight request before closing the executor', async () => {
    const order: string[] = [];
    const gate = Promise.withResolvers<void>();
    const executor = shutdownExecutor({
      execute: async () => {
        order.push('execute.start');
        await gate.promise;
        order.push('execute.end');
        return { ok: true, result: 'done' };
      },
      close: () => {
        order.push('executor.close');
        return Promise.resolve();
      },
    });
    const scripted = scriptedTransport(order);
    const layer = new ConnectionLayer({
      transport: scripted.transport,
      executor,
      logger: silentLogger(),
    });
    await layer.start();
    const { connection, sent } = fakeConnection('c1');
    await layer.onConnect(connection);

    const request = layer.onMessage(connection, '{"id":"r1","method":"work"}');
    const stopping = layer.stop();
    gate.resolve();
    await Promise.all([request, stopping]);

    // The request settles before storage closes, so no write lands after it.
    expect(order.indexOf('execute.end')).toBeLessThan(
      order.indexOf('executor.close'),
    );
    expect(JSON.parse(sent[0] ?? '{}')).toEqual({
      id: 'r1',
      ok: true,
      result: 'done',
    });
  });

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

  test('a stop re-entered from the stopping signal shares one synchronous drain', async () => {
    const gate = Promise.withResolvers<void>();
    let nested: Promise<void> | undefined;
    const executor = readyExecutor(async () => {
      await gate.promise;
      return { ok: true, result: null };
    });
    executor.start = async (_, stopping) => {
      stopping?.addEventListener('abort', () => {
        nested = layer.stop();
      });
    };
    const { layer, logs, stopCalls } = shutdownLayer(executor, 20);
    await layer.start();
    const { connection } = fakeConnection('c1');
    await layer.onConnect(connection);
    const running = layer.onMessage(connection, '{"id":"1","method":"work"}');
    await nextTurn();
    const stopping = layer.stop();
    const immediate = nested;
    vi.advanceTimersByTime(20);
    try {
      await Promise.all([stopping, nested]);
      expect(
        logs().filter((line) => line.connectionIds !== undefined),
      ).toHaveLength(1);
      expect(immediate).toBe(stopping);
      expect(stopCalls()).toBe(1);
    } finally {
      gate.resolve();
      await running;
    }
  });

  test('drain timeout names the writer waiting only for its reply send', async () => {
    const { layer, logs } = shutdownLayer(
      readyExecutor(async () => ({ ok: true, result: null })),
      20,
    );
    await layer.start();
    const { connection } = fakeConnection('sending');
    const idle = fakeConnection('idle');
    await layer.onConnect(connection);
    await layer.onConnect(idle.connection);
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    connection.send = () => {
      entered.resolve();
      return gate.promise;
    };
    const request = layer.onMessage(connection, '{"id":"1","method":"work"}');
    await entered.promise;
    const stopping = layer.stop();
    vi.advanceTimersByTime(20);
    try {
      await stopping;
      expect(
        logs().filter((line) => line.connectionIds !== undefined),
      ).toMatchObject([
        { connectionIds: ['sending'], count: 1, timeoutMs: 20 },
      ]);
    } finally {
      gate.resolve();
      await request;
    }
  });

  test('settles after shutdownTimeoutMs when a handler never returns (2c)', async () => {
    const order: string[] = [];
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const executor = shutdownExecutor({
      execute: async () => {
        entered.resolve();
        await gate.promise;
        return { ok: true, result: null };
      },
      close: () => {
        order.push('executor.close');
        return Promise.resolve();
      },
    });
    const { layer, logs } = shutdownLayer(executor, 20, order);
    await layer.start();
    const { connection } = fakeConnection('c1');
    await layer.onConnect(connection);

    const request = layer.onMessage(connection, '{"id":"r1","method":"work"}');
    await entered.promise;
    const stopping = layer.stop();
    vi.advanceTimersByTime(20);
    await stopping;

    // The wait is bounded, and the log names what held it up.
    const timedOut = logs().filter((entry) => entry.level === 'error');
    expect(timedOut).toHaveLength(1);
    expect(timedOut[0]).toMatchObject({
      connectionIds: ['c1'],
      count: 1,
      timeoutMs: 20,
    });
    expect(order).toContain('executor.close');

    gate.resolve();
    await request;
  });

  test('closes within a shutdown timeout at the timer ceiling', async () => {
    // An overflowing derived budget would clamp to 1ms and abandon the close.
    const order: string[] = [];
    const closeEntered = Promise.withResolvers<void>();
    const closeGate = Promise.withResolvers<void>();
    const executor = shutdownExecutor({
      closeBudgetMs: closeBudget(MAX_TIMER_DELAY_MS),
      close: async () => {
        order.push('executor.close');
        closeEntered.resolve();
        await closeGate.promise;
      },
    });
    const { layer, logs } = shutdownLayer(executor, MAX_TIMER_DELAY_MS, order);
    await layer.start();

    const stopping = layer.stop();
    await closeEntered.promise;
    vi.advanceTimersByTime(20);
    await nextTurn();
    expect(order).toEqual(['transport.start', 'executor.close']);
    closeGate.resolve();
    await stopping;

    expect(order).toEqual([
      'transport.start',
      'executor.close',
      'transport.stop',
    ]);
    expect(
      logs().filter(
        (entry) =>
          entry.msg ===
            'executor close did not settle before the shutdown timeout' ||
          entry.msg ===
            'transport stop did not settle before the shutdown timeout',
      ),
    ).toEqual([]);
  });

  test('gives the executor at least its declared close budget', async () => {
    // The layer's 20ms budget must not cut off an executor declaring 200ms.
    const order: string[] = [];
    const serverStopped: string[] = [];
    const closeEntered = Promise.withResolvers<void>();
    const closeGate = Promise.withResolvers<void>();
    const executor = shutdownExecutor({
      closeBudgetMs: 200,
      close: async () => {
        order.push('executor.close.start');
        closeEntered.resolve();
        await closeGate.promise;
        serverStopped.push('terminated');
        order.push('executor.close.end');
      },
    });
    const { layer, logs } = shutdownLayer(executor, 20, order);
    await layer.start();

    const stopping = layer.stop();
    try {
      await closeEntered.promise;
      vi.advanceTimersByTime(120);
      await nextTurn();
      expect(order).toEqual(['transport.start', 'executor.close.start']);
      expect(
        logs().filter(
          (entry) =>
            entry.msg ===
            'executor close did not settle before the shutdown timeout',
        ),
      ).toEqual([]);
    } finally {
      closeGate.resolve();
      await stopping;
    }

    expect(serverStopped).toEqual(['terminated']);
    expect(order).toEqual([
      'transport.start',
      'executor.close.start',
      'executor.close.end',
      'transport.stop',
    ]);
    expect(
      logs().filter(
        (entry) =>
          entry.msg ===
          'executor close did not settle before the shutdown timeout',
      ),
    ).toHaveLength(0);
  });

  test('rejects stop after executor close times out, stops transport once, and handles a late close rejection', async () => {
    const closing = Promise.withResolvers<void>();
    let closes = 0;
    const executor = shutdownExecutor({
      close: () => {
        closes += 1;
        return closing.promise;
      },
    });
    const { layer, logs, stopCalls } = shutdownLayer(executor, 10);
    await layer.start();

    try {
      const pending = rejectionOf(layer.stop());
      await nextTurn();
      vi.advanceTimersByTime(10);
      const failure = await pending;
      expect(failure.message).toMatch(/executor close.*shutdown timeout/);
      expect(stopCalls()).toBe(1);
      expect(closes).toBe(1);
      expect(
        logs().filter(
          (entry) =>
            entry.msg ===
            'executor close did not settle before the shutdown timeout',
        ),
      ).toMatchObject([{ timeoutMs: 10 }]);

      closing.reject(new Error('late executor close failed'));
      await nextTurn();
      expect(await rejectionOf(layer.stop())).toBe(failure);
      expect(stopCalls()).toBe(1);
      expect(closes).toBe(1);
    } finally {
      closing.resolve();
      await layer.stop().catch(() => undefined);
    }
  });

  test('propagates executor close failure only after the transport is stopped', async () => {
    const failure = new Error('server refused to die');
    const executor = shutdownExecutor({
      closeBudgetMs: 30,
      close: () => Promise.reject(failure),
    });
    const { layer, logs, stopCalls } = shutdownLayer(executor, 20);
    await layer.start();

    const error = await rejectionOf(layer.stop());
    expect(error).toBe(failure);
    expect(stopCalls()).toBe(1);

    // 20ms own timeout is below the 30ms budget, so the budget wins.
    const failed = logs().find(
      (entry) => entry.msg === 'executor close failed',
    );
    expect(failed).toMatchObject({ reason: 'server refused to die' });
  });

  test('preserves both close failures and repeats the same failed shutdown without closing again', async () => {
    const executorFailure = new Error('server refused to die');
    const transportFailure = new Error('socket refused to close');
    let closes = 0;
    const executor = shutdownExecutor({
      close: () => {
        closes += 1;
        return Promise.reject(executorFailure);
      },
    });
    const scripted = scriptedTransport([]);
    scripted.failStop(transportFailure);
    const layer = new ConnectionLayer({
      transport: scripted.transport,
      executor,
      logger: silentLogger(),
    });
    await layer.start();

    const failure = await rejectionOf(layer.stop());
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure).toMatchObject({
      errors: [executorFailure, transportFailure],
    });
    expect(await rejectionOf(layer.stop())).toBe(failure);
    expect(closes).toBe(1);
    expect(scripted.stopCalls()).toBe(1);
  });

  test('keeps the original executor and transport errors in order when both reject', async () => {
    const executorFailure = new Error('executor close failed');
    const transportFailure = new Error('transport stop failed');
    const executor = shutdownExecutor({
      close: () => Promise.reject(executorFailure),
    });
    const { transport, failStop } = scriptedTransport([]);
    failStop(transportFailure);
    const layer = new ConnectionLayer({
      transport,
      executor,
      logger: layerLogs().logger,
    });
    await layer.start();

    const failure = await rejectionOf(layer.stop());
    if (!(failure instanceof AggregateError)) {
      throw failure;
    }
    expect(failure.errors).toHaveLength(2);
    expect(failure.errors[0]).toBe(executorFailure);
    expect(failure.errors[1]).toBe(transportFailure);
  });

  test('rejects stop when transport stop never settles, calls it once, and repeats the same rejection', async () => {
    const { transport, stops, never } = heldTransport();
    const order: string[] = [];
    const { executor } = scriptedExecutor(order);
    const { logger, logs } = layerLogs();
    const layer = new ConnectionLayer({
      transport,
      executor,
      shutdownTimeoutMs: 5,
      logger,
    });
    await layer.start();

    const pending = rejectionOf(layer.stop());
    await nextTurn();
    vi.advanceTimersByTime(5);
    const failure = await pending;
    expect(failure.message).toMatch(/transport stop.*shutdown timeout/);
    expect(stops()).toBe(1);
    // The state still reflects the sequence reaching its end, but the caller
    // is told the transport close was never confirmed.
    expect(layer.health().state).toBe('stopped');
    expect(
      logs().find(
        (entry) =>
          entry.msg ===
          'transport stop did not settle before the shutdown timeout',
      ),
    ).toMatchObject({ level: 'error', timeoutMs: 5 });

    expect(await rejectionOf(layer.stop())).toBe(failure);
    expect(stops()).toBe(1);
    never.resolve();
  });

  test('preserves executor close failure and transport timeout together in a stable order', async () => {
    const executorFailure = new Error('server refused to die');
    const { transport, stops, never } = heldTransport();
    const executor = shutdownExecutor({
      close: () => Promise.reject(executorFailure),
    });
    const layer = new ConnectionLayer({
      transport,
      executor,
      shutdownTimeoutMs: 5,
      logger: silentLogger(),
    });
    await layer.start();

    const pending = rejectionOf(layer.stop());
    await nextTurn();
    vi.advanceTimersByTime(5);
    const failure = await pending;
    expect(failure).toBeInstanceOf(AggregateError);
    const errors = (failure as AggregateError).errors;
    expect(errors).toHaveLength(2);
    expect(errors[0]).toBe(executorFailure);
    expect(errors[1]?.message).toMatch(/transport stop.*shutdown timeout/);
    expect(stops()).toBe(1);
    expect(await rejectionOf(layer.stop())).toBe(failure);
    never.resolve();
  });

  test('resolves stop when the transport stops within the budget', async () => {
    const order: string[] = [];
    const { executor } = scriptedExecutor(order);
    const scripted = scriptedTransport(order);
    const layer = new ConnectionLayer({
      transport: scripted.transport,
      executor,
      shutdownTimeoutMs: 5,
    });
    await layer.start();

    await layer.stop();

    expect(scripted.stopCalls()).toBe(1);
  });

  test('runs the shutdown once for concurrent and repeated calls', async () => {
    const order: string[] = [];
    const { executor, closeCalls } = scriptedExecutor(order);
    const scripted = scriptedTransport(order);
    const layer = new ConnectionLayer({
      transport: scripted.transport,
      executor,
    });
    await layer.start();

    await Promise.all([layer.stop(), layer.stop()]);
    await layer.stop();

    expect(closeCalls()).toBe(1);
    expect(scripted.stopCalls()).toBe(1);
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
