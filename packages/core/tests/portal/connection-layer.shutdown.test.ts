import { afterEach, beforeEach, describe, expect, vi, test } from 'bun:test';

import {
  advanceTimersByTime,
  nextTurn,
  parseFrame,
  rejectionOf,
  silentLogger,
} from '@fokink/mud-test-support';

import type { Logger } from '../../src/logging/types.ts';
import { EXECUTOR_CLOSE_SLACK_MS } from '../../src/portal/connection-layer-options.ts';
import { ConnectionLayer } from '../../src/portal/connection-layer.ts';
import { closeBudget } from '../../src/shared/budget.ts';
import type { RequestExecutor } from '../../src/shared/executor.ts';
import { MAX_TIMER_DELAY_MS } from '../../src/shared/validation.ts';
import {
  fakeConnection,
  layerLogs,
  readyExecutor,
  scriptedExecutor,
  scriptedTransport,
} from '../support/connection-layer.ts';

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

function rejectingShutdownLayer(
  logger: Logger,
  executorFailure: Error,
  transportFailure: Error,
) {
  let closes = 0;
  const executor = shutdownExecutor({
    close: () => {
      closes += 1;
      return Promise.reject(executorFailure);
    },
  });
  const { transport, failStop, stopCalls } = scriptedTransport([]);
  failStop(transportFailure);
  const layer = new ConnectionLayer({ transport, executor, logger });
  return { layer, closeCalls: () => closes, stopCalls };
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
    const { connection, sent } = fakeConnection('c1');
    await layer.onConnect(connection);

    const stopping = layer.stop();
    await layer.onMessage(connection, '{"id":"late","method":"work"}');
    await stopping;

    expect(sent.map(parseFrame)).toEqual([
      {
        id: 'late',
        ok: false,
        error: {
          code: 'FRAMEWORK_SHUTDOWN',
          message: 'connection layer is shutting down',
        },
      },
    ]);
    expect(order).toEqual([
      'executor.start',
      'transport.start',
      'executor.close',
      'transport.stop',
    ]);
  });

  test.each(['before', 'after'] as const)(
    'drains the first request when stop is called %s execution starts',
    async (timing) => {
      const order: string[] = [];
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const executor = shutdownExecutor({
        execute: async () => {
          order.push('execute.start');
          entered.resolve();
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

      // The first request stays queued until this stack unwinds.
      const request = layer.onMessage(
        connection,
        '{"id":"r1","method":"work"}',
      );
      if (timing === 'after') await entered.promise;
      const stopping = layer.stop();
      try {
        if (timing === 'before') {
          expect(order).toEqual(['transport.start']);
        } else {
          await nextTurn();
          expect(Bun.peek.status(stopping)).toBe('pending');
          expect(order).toEqual(['transport.start', 'execute.start']);
        }
      } finally {
        gate.resolve();
        await Promise.all([request, stopping]);
      }

      expect(sent.map(parseFrame)).toEqual([
        { id: 'r1', ok: true, result: 'done' },
      ]);
      expect(order).toEqual([
        'transport.start',
        'execute.start',
        'execute.end',
        'executor.close',
        'transport.stop',
      ]);
    },
  );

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
    const closeBudgetMs = 200;
    const executor = shutdownExecutor({
      closeBudgetMs,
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
    const settled = Promise.allSettled([stopping]);
    let outcome: PromiseSettledResult<void>;
    try {
      await closeEntered.promise;
      await advanceTimersByTime(closeBudgetMs + EXECUTOR_CLOSE_SLACK_MS - 1);
      expect(Bun.peek.status(stopping)).toBe('pending');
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
      [outcome] = await settled;
    }

    expect(outcome).toEqual({ status: 'fulfilled', value: undefined });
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
    const closeEntered = Promise.withResolvers<void>();
    const closing = Promise.withResolvers<void>();
    const executor = shutdownExecutor({
      closeBudgetMs: 30,
      close: () => {
        closeEntered.resolve();
        return closing.promise;
      },
    });
    const { layer, logs, stopCalls } = shutdownLayer(executor, 20);
    await layer.start();

    const stopping = layer.stop();
    const rejected = rejectionOf(stopping);
    let error: Error;
    try {
      await closeEntered.promise;
      // The layer's 20ms timeout must not truncate the executor's 30ms budget.
      await advanceTimersByTime(20);
      expect(Bun.peek.status(stopping)).toBe('pending');
      expect(stopCalls()).toBe(0);
      expect(
        logs().filter(
          (entry) =>
            entry.msg ===
            'executor close did not settle before the shutdown timeout',
        ),
      ).toEqual([]);
    } finally {
      closing.reject(failure);
      error = await rejected;
    }
    expect(error).toBe(failure);
    expect(stopCalls()).toBe(1);

    const failed = logs().find(
      (entry) => entry.msg === 'executor close failed',
    );
    expect(failed).toMatchObject({ reason: 'server refused to die' });
  });

  test('preserves both close failures and repeats the same failed shutdown without closing again', async () => {
    const executorFailure = new Error('server refused to die');
    const transportFailure = new Error('socket refused to close');
    const { layer, closeCalls, stopCalls } = rejectingShutdownLayer(
      silentLogger(),
      executorFailure,
      transportFailure,
    );
    await layer.start();

    const failure = await rejectionOf(layer.stop());
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure).toMatchObject({
      errors: [executorFailure, transportFailure],
    });
    expect(await rejectionOf(layer.stop())).toBe(failure);
    expect(closeCalls()).toBe(1);
    expect(stopCalls()).toBe(1);
  });

  test('keeps the original executor and transport errors in order when both reject', async () => {
    const executorFailure = new Error('executor close failed');
    const transportFailure = new Error('transport stop failed');
    const { layer } = rejectingShutdownLayer(
      layerLogs().logger,
      executorFailure,
      transportFailure,
    );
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
