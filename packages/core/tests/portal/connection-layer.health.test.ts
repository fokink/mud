import { describe, expect, test } from 'bun:test';

import { withDeadline } from '@fokink/mud-test-support';

import { createJsonLogger } from '../../src/logging/json-logger.ts';
import type { Logger } from '../../src/logging/types.ts';
import { ConnectionLayer } from '../../src/portal/connection-layer.ts';
import type { ConnectionHealth } from '../../src/portal/health.ts';
import type {
  ExecutorHealth,
  RequestExecutor,
} from '../../src/shared/executor.ts';
import type { Transport } from '../../src/transport/types.ts';
import { FakeTransport } from '../fixtures/fake-transport.ts';
import { EMPTY_BACKLOG } from '../support/connection-layer.events.ts';

function stubExecutor(health: () => ExecutorHealth): RequestExecutor {
  return {
    start: () => Promise.resolve(),
    execute: () => Promise.resolve({ ok: true, result: null }),
    cancel: () => Promise.resolve(),
    close: () => Promise.resolve(),
    health,
  };
}

const READY: ExecutorHealth = { state: 'ready', ready: true };

describe('ConnectionLayer health', () => {
  test('reports an idle snapshot before start', () => {
    const layer = new ConnectionLayer({
      transport: new FakeTransport(),
      executor: stubExecutor(() => READY),
    });

    expect(layer.health()).toEqual({
      state: 'idle',
      ready: false,
      listening: false,
      connections: 0,
      executor: { state: 'ready', ready: true },
      eventBacklog: EMPTY_BACKLOG,
    });
  });

  test('reports starting immediately and while transport.start is pending', async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const transport: Transport = {
      start: () => {
        entered.resolve();
        return gate.promise;
      },
      stop: () => Promise.resolve(),
    };
    const layer = new ConnectionLayer({
      transport,
      executor: stubExecutor(() => READY),
    });
    const expected: ConnectionHealth = {
      state: 'starting',
      ready: false,
      listening: false,
      connections: 0,
      executor: { state: 'ready', ready: true },
      eventBacklog: EMPTY_BACKLOG,
    };

    const starting = layer.start();
    try {
      expect(layer.health()).toEqual(expected);
      await withDeadline(entered.promise, 1000, 'transport.start entry');
      expect(layer.health()).toEqual(expected);
    } finally {
      gate.resolve();
      await starting;
      await layer.stop();
    }
  });

  test('reports ready and the admitted connection count once started', async () => {
    const transport = new FakeTransport();
    const layer = new ConnectionLayer({
      transport,
      executor: stubExecutor(() => READY),
    });

    await layer.start();
    transport.connect('c1');
    transport.connect('c2');

    expect(layer.health()).toEqual({
      state: 'ready',
      ready: true,
      listening: true,
      connections: 2,
      executor: { state: 'ready', ready: true },
      eventBacklog: EMPTY_BACKLOG,
    });

    await transport.disconnect('c1');
    expect(layer.health().connections).toBe(1);

    await layer.stop();
  });

  test('reports degraded while the executor is not ready', async () => {
    const transport = new FakeTransport();
    const layer = new ConnectionLayer({
      transport,
      executor: stubExecutor(() => ({ state: 'recovering', ready: false })),
    });

    await layer.start();

    expect(layer.health()).toEqual({
      state: 'degraded',
      ready: false,
      listening: true,
      connections: 0,
      executor: { state: 'recovering', ready: false },
      eventBacklog: EMPTY_BACKLOG,
    });

    await layer.stop();
  });

  test('reports an unknown executor instead of throwing or logging on every poll', async () => {
    const lines: string[] = [];
    const logger: Logger = createJsonLogger({
      sink: (line) => {
        lines.push(line);
      },
    });
    const transport = new FakeTransport();
    const layer = new ConnectionLayer({
      transport,
      executor: stubExecutor(() => {
        throw new Error('health probe broke');
      }),
      logger,
    });
    await layer.start();

    for (let i = 0; i < 3; i += 1) {
      expect(layer.health()).toEqual({
        state: 'degraded',
        ready: false,
        listening: true,
        connections: 0,
        executor: { state: 'unknown', ready: false },
        eventBacklog: EMPTY_BACKLOG,
      });
    }
    expect(lines).toEqual([]);

    await layer.stop();
  });

  test('keeps the previous snapshot when the executor reuses a mutable report', async () => {
    const report = { ...READY };
    const layer = new ConnectionLayer({
      transport: new FakeTransport(),
      executor: stubExecutor(() => report),
    });
    await layer.start();
    const before = layer.health();
    report.state = 'recovering';
    report.ready = false;
    expect(layer.health()).toMatchObject({
      state: 'degraded',
      ready: false,
      executor: report,
    });
    expect(before).toMatchObject({
      state: 'ready',
      ready: true,
      executor: READY,
    });
    await layer.stop();
  });

  test('reads ready once per probe and contains a throwing getter', async () => {
    let reads = 0;
    const layer = new ConnectionLayer({
      transport: new FakeTransport(),
      executor: stubExecutor(() => ({
        state: 'ready',
        get ready() {
          if (++reads > 1) throw new Error('ready unavailable');
          return true;
        },
      })),
    });
    await layer.start();
    try {
      expect(layer.health()).toMatchObject({
        state: 'ready',
        ready: true,
        executor: READY,
      });
      expect(layer.health()).toMatchObject({
        state: 'degraded',
        ready: false,
        executor: { state: 'unknown', ready: false },
      });
      expect(reads).toBe(2);
    } finally {
      await layer.stop();
    }
  });

  test.each([
    { state: 'blocked', ready: true },
    { state: 'ready', ready: false },
  ] as const)(
    'treats contradictory $state reports as unknown',
    async (report) => {
      const layer = new ConnectionLayer({
        transport: new FakeTransport(),
        executor: stubExecutor(() => report),
      });
      await layer.start();
      expect(layer.health()).toMatchObject({
        state: 'degraded',
        ready: false,
        executor: { state: 'unknown', ready: false },
      });
      await layer.stop();
    },
  );

  test('reports an unknown executor when its self-report is malformed', async () => {
    const layer = new ConnectionLayer({
      transport: new FakeTransport(),
      // Outside code can return anything; a shape the type forbids must not
      // make the probe read a field that is not there.
      executor: stubExecutor(
        () => ({ state: 'ready' }) as unknown as ExecutorHealth,
      ),
    });
    await layer.start();

    expect(layer.health().executor).toEqual({
      state: 'unknown',
      ready: false,
    });

    await layer.stop();
  });

  test('reports stopping while stop is in progress, then stopped', async () => {
    const layer = new ConnectionLayer({
      transport: new FakeTransport(),
      executor: stubExecutor(() => READY),
    });
    await layer.start();

    const stopping = layer.stop();
    expect(layer.health()).toEqual({
      state: 'stopping',
      ready: false,
      listening: false,
      connections: 0,
      executor: { state: 'ready', ready: true },
      eventBacklog: EMPTY_BACKLOG,
    });

    await stopping;
    expect(layer.health()).toEqual({
      state: 'stopped',
      ready: false,
      listening: false,
      connections: 0,
      executor: { state: 'ready', ready: true },
      eventBacklog: EMPTY_BACKLOG,
    });
  });
});
