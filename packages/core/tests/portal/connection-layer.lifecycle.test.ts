import { afterEach, describe, expect, test, vi } from 'bun:test';

import {
  advanceTimersByTime,
  parseFrame,
  rejectionOf,
  silentLogger,
} from '@fokink/mud-test-support';

import { createJsonLogger } from '../../src/logging/json-logger.ts';
import { ConnectionLayer } from '../../src/portal/connection-layer.ts';
import { Dispatcher } from '../../src/server/dispatcher.ts';
import type { RequestExecutor } from '../../src/shared/executor.ts';
import type { Transport } from '../../src/transport/types.ts';
import { FakeTransport } from '../fixtures/fake-transport.ts';
import { localExecutor } from '../fixtures/local-executor.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { harness, scriptedExecutor } from '../support/connection-layer.ts';
import { flushUntil } from '../support/ipc-messages.ts';

describe('ConnectionLayer lifecycle', () => {
  afterEach(() => vi.useRealTimers());

  test('a transport that finishes starting after stop is released once and never resurrects the layer', async () => {
    vi.useFakeTimers();
    const listener = new FakeTransport();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let stops = 0;
    const logger = silentLogger();
    const dispatcher = new Dispatcher({
      backend: new MemoryStorageBackend(),
      timeoutMs: 1000,
      logger,
    });
    const layer = new ConnectionLayer({
      executor: localExecutor(dispatcher),
      transport: {
        start: async (handlers) => {
          entered.resolve();
          await release.promise;
          await listener.start(handlers);
        },
        stop: async () => {
          stops += 1;
          await listener.stop();
        },
      },
      shutdownTimeoutMs: 10,
      logger,
    });
    const starting = layer.start().then(
      () => undefined,
      (error: unknown) => error,
    );
    await entered.promise;

    try {
      // The transport start is still pending, so the layer cannot confirm the
      // close within the budget: that is a failed stop, not a silent success.
      const failedStop = rejectionOf(layer.stop());
      await advanceTimersByTime(10);
      const stopError = await failedStop;
      expect(stopError.message).toMatch(/transport stop.*shutdown timeout/);
      release.resolve();
      const startError = await starting;
      expect(() => listener.connect('late')).toThrow(/stopped/);
      expect(startError).toBeInstanceOf(Error);
      // The late start still releases the listener once, but the memoised stop
      // keeps reporting the same unconfirmed close.
      expect(await rejectionOf(layer.stop())).toBe(stopError);
      expect(stops).toBe(1);
    } finally {
      release.resolve();
      await starting;
      await listener.stop().catch(() => undefined);
    }
  });

  test('stop reports a timeout but still closes late executor readiness without starting a listener afterwards', async () => {
    vi.useFakeTimers();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const listener = new FakeTransport();
    const logger = silentLogger();
    const dispatcher = new Dispatcher({
      backend: new MemoryStorageBackend(),
      timeoutMs: 1000,
      logger,
    });
    const local = localExecutor(dispatcher);
    let ready = false;
    let closedBeforeReady = false;
    let closes = 0;
    let listenerStarts = 0;
    const layer = new ConnectionLayer({
      executor: {
        start: async (receive, stopping) => {
          entered.resolve();
          await release.promise;
          await local.start(receive, stopping);
          ready = true;
        },
        execute: (request) => local.execute(request),
        cancel: (requestId, code) => local.cancel(requestId, code),
        close: async () => {
          closes += 1;
          closedBeforeReady = !ready;
          await local.close();
        },
        health: () => local.health(),
      },
      transport: {
        start: (handlers) => {
          listenerStarts += 1;
          return listener.start(handlers);
        },
        stop: () => listener.stop(),
      },
      shutdownTimeoutMs: 10,
      logger,
    });
    const starting = layer.start().then(
      () => undefined,
      (error: unknown) => error,
    );
    await entered.promise;

    try {
      const failedStop = rejectionOf(layer.stop());
      await advanceTimersByTime(10);
      const stopError = await failedStop;
      expect(stopError.message).toMatch(/executor close.*shutdown timeout/);
      release.resolve();
      expect(await starting).toBeInstanceOf(Error);
      expect(await rejectionOf(layer.stop())).toBe(stopError);
      expect(closedBeforeReady).toBe(false);
      expect(closes).toBe(1);
      expect(listenerStarts).toBe(0);
      expect(() => listener.connect('late')).toThrow(/not started/);
      const error = await rejectionOf(
        dispatcher.dispatch('missing', null, { attemptId: 1 }),
      );
      expect(error.message).toMatch(/closed/);
    } finally {
      release.resolve();
      await starting;
      await listener.stop().catch(() => undefined);
    }
  });

  test('a late transport start cannot make interrupted startup wait forever on transport stop', async () => {
    vi.useFakeTimers();
    const entered = Promise.withResolvers<void>();
    const startRelease = Promise.withResolvers<void>();
    const stopping = Promise.withResolvers<void>();
    const { executor, closeCalls } = scriptedExecutor([]);
    let stops = 0;
    const layer = new ConnectionLayer({
      executor,
      transport: {
        start: async () => {
          entered.resolve();
          await startRelease.promise;
        },
        stop: () => {
          stops += 1;
          return stopping.promise;
        },
      },
      shutdownTimeoutMs: 10,
      logger: silentLogger(),
    });
    const rejected = rejectionOf(layer.start());
    await entered.promise;

    try {
      const failedStop = rejectionOf(layer.stop());
      await advanceTimersByTime(10);
      const stopFailure = await failedStop;
      expect(stopFailure.message).toMatch(/transport stop.*shutdown timeout/);
      startRelease.resolve();
      await advanceTimersByTime(10);
      expect((await rejected).message).toMatch(
        /startup interrupted by shutdown/,
      );
      expect(await rejectionOf(layer.stop())).toBe(stopFailure);
      expect(stops).toBe(1);
      expect(closeCalls()).toBe(1);
    } finally {
      startRelease.resolve();
      stopping.resolve();
      await rejected;
      await layer.stop().catch(() => undefined);
    }
  });

  test('late transport start rejection remains observable without repeating cleanup or allowing a concurrent start', async () => {
    vi.useFakeTimers();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const failure = new Error('late listener startup failed');
    const { executor, closeCalls } = scriptedExecutor([]);
    let stops = 0;
    const layer = new ConnectionLayer({
      executor,
      transport: {
        start: async () => {
          entered.resolve();
          await release.promise;
          throw failure;
        },
        stop: async () => {
          stops += 1;
        },
      },
      shutdownTimeoutMs: 10,
      logger: silentLogger(),
    });
    const starting = layer.start();
    const rejected = rejectionOf(starting);
    await entered.promise;
    const concurrent = await rejectionOf(layer.start());
    expect(concurrent.message).toMatch(/cannot start while starting/);
    // The transport start is still pending at the deadline, so stop() reports
    // the unconfirmed close instead of resolving.
    const failedStop = rejectionOf(layer.stop());
    await advanceTimersByTime(10);
    const stopError = await failedStop;
    expect(stopError.message).toMatch(/transport stop.*shutdown timeout/);
    release.resolve();

    expect(await rejected).toBe(failure);
    expect(await rejectionOf(layer.stop())).toBe(stopError);
    expect(closeCalls()).toBe(1);
    // The rejection arrived after this layer had already given up waiting, but
    // a failed start still earns one release attempt for the listeners it may
    // have registered before failing.
    expect(stops).toBe(1);
  });

  test('stop closes the transport and stops local request admission', async () => {
    const { transport, dispatcher, layer } = await harness();
    dispatcher.register('echo', async (_ctx, payload) => payload, {
      access: 'public',
    });
    transport.connect('c1');

    await layer.stop();

    expect(() => transport.connect('c2')).toThrow(/stopped/);
    const error = await rejectionOf(
      dispatcher.dispatch('echo', null, { attemptId: 1 }),
    );
    expect(error.message).toMatch(/closed/);
    // A second stop is a no-op rather than a transport lifecycle error.
    await layer.stop();
  });

  test('refuses to start twice', async () => {
    const { layer } = await harness();

    const error = await rejectionOf(layer.start());

    expect(error.message).toMatch(
      /^connection layer cannot start while started/,
    );
  });

  test('starts the executor before the transport', async () => {
    const order: string[] = [];
    const transport: Transport = {
      start: () => {
        order.push('transport');
        return Promise.resolve();
      },
      stop: () => Promise.resolve(),
    };
    const executor: RequestExecutor = {
      start: () => {
        order.push('executor');
        return Promise.resolve();
      },
      execute: () => Promise.resolve({ ok: true, result: null }),
      cancel: () => Promise.resolve(),
      close: () => Promise.resolve(),
      health: () => ({ state: 'ready', ready: true }),
    };
    const layer = new ConnectionLayer({ transport, executor });

    await layer.start();

    // No input before the backend is ready, so the transport
    // must not start first.
    expect(order).toEqual(['executor', 'transport']);
    await layer.stop();
  });

  test('does not start the transport when the executor fails to start', async () => {
    let transportStarted = false;
    const transport: Transport = {
      start: () => {
        transportStarted = true;
        return Promise.resolve();
      },
      stop: () => Promise.resolve(),
    };
    const executor: RequestExecutor = {
      start: () => Promise.reject(new Error('server never became ready')),
      execute: () => Promise.resolve({ ok: true, result: null }),
      cancel: () => Promise.resolve(),
      close: () => Promise.resolve(),
      health: () => ({ state: 'ready', ready: true }),
    };
    const layer = new ConnectionLayer({ transport, executor });

    const error = await rejectionOf(layer.start());

    expect(error.message).toMatch(/never became ready/);
    // A listener that accepted input for a backend that never started would be
    // exactly what the readiness barrier forbids.
    expect(transportStarted).toBe(false);
  });

  test('failed start returns its original error after the executor close budget and still stops the transport', async () => {
    vi.useFakeTimers();
    const closing = Promise.withResolvers<void>();
    const failure = new Error('listener startup failed');
    const lines: string[] = [];
    let closes = 0;
    let stops = 0;
    const layer = new ConnectionLayer({
      executor: {
        ...scriptedExecutor([]).executor,
        close: () => {
          closes += 1;
          return closing.promise;
        },
      },
      transport: {
        start: () => Promise.reject(failure),
        stop: () => {
          stops += 1;
          return Promise.resolve();
        },
      },
      shutdownTimeoutMs: 10,
      logger: createJsonLogger({ sink: (line) => lines.push(line) }),
    });
    const rejected = rejectionOf(layer.start());

    try {
      await flushUntil(() => closes === 1);
      await advanceTimersByTime(10);
      expect(await rejected).toBe(failure);
      expect(stops).toBe(1);
      expect(closes).toBe(1);
      expect(
        lines
          .map(parseFrame)
          .find(
            (entry) =>
              entry.msg ===
              'executor close did not settle before the shutdown timeout',
          ),
      ).toMatchObject({ level: 'error', timeoutMs: 10 });
      closing.resolve();
      await layer.stop();
      expect(stops).toBe(1);
      expect(closes).toBe(1);
    } finally {
      closing.resolve();
      await rejected;
      await layer.stop().catch(() => undefined);
    }
  });

  test('failed start bounds transport cleanup and retains one stop across a late rejection', async () => {
    vi.useFakeTimers();
    const stopping = Promise.withResolvers<void>();
    const failure = new Error('listener startup failed');
    const lines: string[] = [];
    const { executor, closeCalls } = scriptedExecutor([]);
    let stops = 0;
    const layer = new ConnectionLayer({
      executor,
      transport: {
        start: () => Promise.reject(failure),
        stop: () => {
          stops += 1;
          return stopping.promise;
        },
      },
      shutdownTimeoutMs: 10,
      logger: createJsonLogger({ sink: (line) => lines.push(line) }),
    });
    const rejected = rejectionOf(layer.start());

    try {
      await flushUntil(() => stops === 1);
      await advanceTimersByTime(10);
      expect(await rejected).toBe(failure);
      expect(
        lines
          .map(parseFrame)
          .find(
            (entry) =>
              entry.msg ===
              'transport stop did not settle before the shutdown timeout',
          ),
      ).toMatchObject({ level: 'error', timeoutMs: 10 });
      const stoppingAgain = rejectionOf(layer.stop());
      await advanceTimersByTime(10);
      const stopFailure = await stoppingAgain;
      expect(stopFailure.message).toMatch(/transport stop.*shutdown timeout/);
      stopping.reject(new Error('late transport cleanup failed'));
      expect(await rejectionOf(layer.stop())).toBe(stopFailure);
      expect(stops).toBe(1);
      expect(closeCalls()).toBe(1);
    } finally {
      stopping.resolve();
      await rejected;
      await layer.stop().catch(() => undefined);
    }
  });

  test('failed start keeps the startup error primary while both cleanup failures remain observable', async () => {
    const failure = new Error('listener startup failed');
    const executorFailure = new Error('executor cleanup failed');
    const transportFailure = new Error('transport cleanup failed');
    const lines: string[] = [];
    let closes = 0;
    let stops = 0;
    const layer = new ConnectionLayer({
      executor: {
        ...scriptedExecutor([]).executor,
        close: () => {
          closes += 1;
          return Promise.reject(executorFailure);
        },
      },
      transport: {
        start: () => Promise.reject(failure),
        stop: () => {
          stops += 1;
          return Promise.reject(transportFailure);
        },
      },
      logger: createJsonLogger({ sink: (line) => lines.push(line) }),
    });

    expect(await rejectionOf(layer.start())).toBe(failure);
    expect(lines.map(parseFrame)).toMatchObject([
      {
        level: 'error',
        msg: 'executor close failed',
        reason: 'executor cleanup failed',
      },
      {
        level: 'error',
        msg: 'transport stop failed',
        reason: 'transport cleanup failed',
      },
    ]);
    const stopFailure = await rejectionOf(layer.stop());
    expect(stopFailure).toBeInstanceOf(AggregateError);
    expect(stopFailure).toMatchObject({
      errors: [executorFailure, transportFailure],
    });
    expect(await rejectionOf(layer.stop())).toBe(stopFailure);
    expect(closes).toBe(1);
    expect(stops).toBe(1);
  });

  test('closes the executor once when the transport fails to start', async () => {
    const order: string[] = [];
    const { executor, closeCalls } = scriptedExecutor(order);
    let stopCalls = 0;
    const transport: Transport = {
      start: () => Promise.reject(new Error('port already in use')),
      stop: () => {
        stopCalls += 1;
        return Promise.resolve();
      },
    };
    const layer = new ConnectionLayer({ transport, executor });

    const error = await rejectionOf(layer.start());

    // A Server process started for a layer that never came up has no owner.
    expect(error.message).toMatch(/port already in use/);
    expect(closeCalls()).toBe(1);
    // A start that rejected may already have registered listeners, so the
    // failure path releases the transport as well.
    expect(stopCalls).toBe(1);
    // The failed start already released the executor; a stop must not leak it
    // either, and must not close it a second time.
    await layer.stop();

    expect(closeCalls()).toBe(1);
    // The transport stop is memoised too: one release attempt, not one per
    // caller.
    expect(stopCalls).toBe(1);
  });
});
