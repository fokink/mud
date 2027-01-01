import { describe, expect, vi, test } from 'bun:test';

import { parseFrame } from '@fokink/mud-test-support';

import { createJsonLogger } from '../../src/logging/json-logger.ts';
import { MAX_REFUSALS_IN_FLIGHT } from '../../src/portal/connection-admission.ts';
import { ConnectionLayer } from '../../src/portal/connection-layer.ts';
import {
  BACKLOG_CLOSED_REASON,
  REFUSAL_BACKLOG_CLOSED_REASON,
} from '../../src/portal/connection-state.ts';
import { FakeTransport } from '../fixtures/fake-transport.ts';
import type { HeldSends } from '../fixtures/fake-transport.ts';
import {
  controlledExecutor,
  deliverEvent,
  lastFrame,
} from '../support/connection-layer.ts';
import {
  connectionEvent,
  disconnectLines as eventBacklogDisconnects,
} from './connection-layer.events.backlog.support.ts';
import { sessionHarness } from './connection-layer.queue.support.ts';
import {
  holdRefusals,
  refusalDisconnects,
} from './connection-layer.refusal.support.ts';

function refusalDrops(
  lines: Record<string, unknown>[],
): Record<string, unknown>[] {
  return lines.filter((line) => line.code === 'REFUSAL_DROPPED');
}

function refusalCloseFailures(
  lines: Record<string, unknown>[],
): Record<string, unknown>[] {
  return lines.filter(
    (line) =>
      line.msg ===
      'connection could not be closed after a refusal backlog overflow',
  );
}

describe('ConnectionLayer refusal writes', () => {
  test('contains a synchronous close failure when refusal sends overflow', async () => {
    const h = sessionHarness({ maxQueuedPerConnection: 1 });
    await h.layer.start();
    const connection = h.transport.connect('c1');
    const closes: string[] = [];
    connection.close = (reason) => {
      closes.push(reason);
      throw new Error('close threw');
    };
    const running = h.transport.receive('c1', '{"id":"run","method":"hang"}');
    await h.executing;
    const queued = h.transport.receive('c1', '{"id":"wait","method":"work"}');
    const held: HeldSends[] = [];
    const replies = [running, queued];
    try {
      await holdRefusals(
        h.transport,
        'c1',
        MAX_REFUSALS_IN_FLIGHT,
        held,
        replies,
      );
      const over = h.transport.receive('c1', '{"id":"over","method":"work"}');
      expect(closes).toEqual(['refusal-backlog']);
      await over;
      expect(refusalCloseFailures(h.logs())).toMatchObject([
        { level: 'warn', connectionId: 'c1', reason: 'close threw' },
      ]);
    } finally {
      for (const hold of held) hold.release();
      h.controlled.release();
      await Promise.all(replies);
      await h.layer.stop();
    }
    expect(h.controlled.finished).toEqual(['hang']);
  });

  test('only settled refusal sends free capacity across timeout windows', async () => {
    vi.useFakeTimers();
    const h = sessionHarness({
      maxQueuedPerConnection: 1,
      eventSendTimeoutMs: 10,
    });
    await h.layer.start();
    const connection = h.transport.connect('c1');
    // Keep receiving after the first close attempt, without settling any sends.
    const closes: string[] = [];
    connection.close = (reason) => {
      closes.push(reason);
      return Promise.reject(new Error('still open'));
    };
    const running = h.transport.receive('c1', '{"id":"run","method":"hang"}');
    await h.executing;
    const queued = h.transport.receive('c1', '{"id":"wait","method":"work"}');
    const send = connection.send.bind(connection);
    const pending = new Set<PromiseWithResolvers<void>>();
    let peak = 0;
    connection.send = () => {
      const raw = Promise.withResolvers<void>();
      pending.add(raw);
      peak = Math.max(peak, pending.size);
      return raw.promise.finally(() => {
        pending.delete(raw);
      });
    };
    const wave = async (count: number): Promise<void> => {
      const callers = Array.from({ length: count }, (_, i) =>
        h.transport.receive('c1', `{"id":"r${i}","method":"work"}`),
      );
      vi.advanceTimersByTime(10);
      await Promise.all(callers);
    };
    try {
      await wave(64);
      expect(pending.size).toBe(64);
      expect(refusalDisconnects(h.logs())).toEqual([]);
      await wave(64);
      expect(pending.size).toBe(64);
      expect(refusalDisconnects(h.logs())).toMatchObject([
        { refusalsInFlight: 64, closeReason: 'refusal-backlog' },
      ]);
      expect(refusalDrops(h.logs())).toHaveLength(63);

      const [success, failure] = pending;
      success.resolve();
      failure.reject(new Error('late failure'));
      // The original transport promises settle before the reply diagnostic
      // chain; both outcomes must release their slots at this boundary.
      await success.promise;
      await failure.promise.catch(() => undefined);
      expect(pending.size).toBe(62);
      await wave(3);
      expect(pending.size).toBe(64);
      await wave(4);
      expect(peak).toBe(64);
      expect(closes).toEqual(['refusal-backlog']);
      expect(refusalDrops(h.logs())).toHaveLength(68);
      expect(refusalCloseFailures(h.logs())).toHaveLength(1);
      expect(h.controlled.cancelled).toEqual([]);
    } finally {
      connection.send = send;
      for (const raw of pending) raw.resolve();
      h.controlled.release();
      await Promise.all([running, queued]);
      await h.layer.stop();
      vi.useRealTimers();
    }
    expect(h.controlled.finished).toEqual(['hang']);
  });

  test.each([
    { report: 'inside close()', defer: false },
    { report: 'after close()', defer: true },
  ])(
    'closes a connection whose queue-full refusals reach their bound, with the report $report',
    async ({ defer }) => {
      const h = sessionHarness({
        maxQueuedPerConnection: 1,
        eventSendTimeoutMs: 1000,
      });
      await h.layer.start();
      h.transport.connect('c1');
      if (defer) {
        h.transport.deferCloseReport('c1');
      }
      const running = h.transport.receive('c1', '{"id":"run","method":"hang"}');
      await h.executing;
      const queued = h.transport.receive('c1', '{"id":"wait","method":"work"}');
      const held: HeldSends[] = [];
      const replies: Promise<void>[] = [running, queued];

      try {
        await holdRefusals(
          h.transport,
          'c1',
          MAX_REFUSALS_IN_FLIGHT,
          held,
          replies,
        );
        expect(h.transport.closedWith('c1')).toBeUndefined();

        const overflow = h.transport.receive(
          'c1',
          '{"id":"over","method":"work"}',
        );
        replies.push(overflow);
        await overflow;

        expect(h.transport.closedWith('c1')).toEqual({
          reason: 'refusal-backlog',
        });
        expect(h.transport.sentTo('c1')).toHaveLength(MAX_REFUSALS_IN_FLIGHT);
        const disconnects = refusalDisconnects(h.logs());
        expect(disconnects).toHaveLength(1);
        expect(disconnects[0]).toMatchObject({
          level: 'warn',
          connectionId: 'c1',
          requestId: expect.any(String),
          clientRequestId: 'over',
          refusal: 'FRAMEWORK_QUEUE_FULL',
          refusalsInFlight: MAX_REFUSALS_IN_FLIGHT,
          maxRefusalsInFlight: MAX_REFUSALS_IN_FLIGHT,
          closeReason: 'refusal-backlog',
        });
        if (defer) {
          await h.transport.reportClose('c1');
        }
        // As with an event backlog close, the executing request is not
        // cancelled, whenever the report arrives.
        expect(h.controlled.cancelled).toEqual([]);
      } finally {
        for (const hold of held) {
          hold.release();
        }
        h.controlled.release();
        await Promise.all(replies);
      }

      expect(h.controlled.finished).toEqual(['hang']);
      expect(
        h.logs().filter((line) => line.msg === 'request dropped before start'),
      ).toMatchObject([
        { clientRequestId: 'wait', reason: REFUSAL_BACKLOG_CLOSED_REASON },
      ]);
      await h.layer.stop();
    },
  );

  test('bounds shutdown refusals too, on a connection the layer never admitted', async () => {
    const h = sessionHarness({ eventSendTimeoutMs: 1000 });
    await h.layer.start();
    h.transport.connect('c0');
    const running = h.transport.receive('c0', '{"id":"run","method":"hang"}');
    await h.executing;
    const stopping = h.layer.stop();
    // Connected once shutdown began, so the layer never tracks it.
    h.transport.connect('c1');
    const held: HeldSends[] = [];
    const replies: Promise<void>[] = [running];

    try {
      await holdRefusals(
        h.transport,
        'c1',
        MAX_REFUSALS_IN_FLIGHT,
        held,
        replies,
      );
      expect(h.transport.closedWith('c1')).toBeUndefined();

      const overflow = h.transport.receive(
        'c1',
        '{"id":"over","method":"work"}',
      );
      replies.push(overflow);
      await overflow;

      expect(h.transport.closedWith('c1')).toEqual({
        reason: 'refusal-backlog',
      });
      expect(h.transport.sentTo('c1')).toHaveLength(MAX_REFUSALS_IN_FLIGHT);
      expect(refusalDisconnects(h.logs())).toMatchObject([
        {
          connectionId: 'c1',
          clientRequestId: 'over',
          refusal: 'FRAMEWORK_SHUTDOWN',
          refusalsInFlight: MAX_REFUSALS_IN_FLIGHT,
          maxRefusalsInFlight: MAX_REFUSALS_IN_FLIGHT,
          closeReason: 'refusal-backlog',
        },
      ]);
    } finally {
      for (const hold of held) {
        hold.release();
      }
      h.controlled.release();
      await Promise.all(replies);
      await stopping;
    }
  });

  test('records a refusal over the bound on a connection already closing for an event backlog, without a second close', async () => {
    const h = sessionHarness({
      maxQueuedPerConnection: 1,
      maxQueuedEvents: 1,
      eventSendTimeoutMs: 1000,
    });
    await h.layer.start();
    h.transport.connect('c1');
    // The event backlog close fails, so input keeps arriving on a connection
    // the layer is already closing, and any later close attempt is logged.
    h.transport.failClose('c1', new Error('socket already gone'));
    const running = h.transport.receive('c1', '{"id":"run","method":"hang"}');
    await h.executing;
    const queued = h.transport.receive('c1', '{"id":"wait","method":"work"}');
    h.deliver(connectionEvent('e:0'));
    h.deliver(connectionEvent('e:1'));
    expect(eventBacklogDisconnects(h.logs())).toHaveLength(1);
    const held: HeldSends[] = [];
    const replies: Promise<void>[] = [running, queued];

    try {
      await holdRefusals(
        h.transport,
        'c1',
        MAX_REFUSALS_IN_FLIGHT,
        held,
        replies,
      );
      const overflow = h.transport.receive(
        'c1',
        '{"id":"over","method":"work"}',
      );
      replies.push(overflow);
      await overflow;

      expect(h.transport.sentTo('c1')).toHaveLength(MAX_REFUSALS_IN_FLIGHT);
      expect(refusalDisconnects(h.logs())).toEqual([]);
      expect(refusalCloseFailures(h.logs())).toEqual([]);
      expect(refusalDrops(h.logs())).toMatchObject([
        {
          level: 'warn',
          connectionId: 'c1',
          requestId: expect.any(String),
          clientRequestId: 'over',
          refusal: 'FRAMEWORK_QUEUE_FULL',
          refusalsInFlight: MAX_REFUSALS_IN_FLIGHT,
          maxRefusalsInFlight: MAX_REFUSALS_IN_FLIGHT,
          reason: BACKLOG_CLOSED_REASON,
        },
      ]);
    } finally {
      for (const hold of held) {
        hold.release();
      }
      h.controlled.release();
      await Promise.all(replies);
    }
    await h.layer.stop();
  });

  test('after a refusal backlog close, drops a refusal over the bound without closing again and still writes those within it', async () => {
    const h = sessionHarness({
      maxQueuedPerConnection: 1,
      eventSendTimeoutMs: 1000,
    });
    await h.layer.start();
    h.transport.connect('c1');
    // The close fails, so input keeps arriving after the bound closed the
    // connection, and a second close attempt would be logged.
    h.transport.failClose('c1', new Error('socket already gone'));
    const running = h.transport.receive('c1', '{"id":"run","method":"hang"}');
    await h.executing;
    const queued = h.transport.receive('c1', '{"id":"wait","method":"work"}');
    const held: HeldSends[] = [];
    const refusals: Promise<void>[] = [];

    try {
      await holdRefusals(
        h.transport,
        'c1',
        MAX_REFUSALS_IN_FLIGHT,
        held,
        refusals,
      );
      const overflows = [
        h.transport.receive('c1', '{"id":"over-1","method":"work"}'),
        h.transport.receive('c1', '{"id":"over-2","method":"work"}'),
      ];
      refusals.push(...overflows);
      await Promise.all(overflows);

      const disconnects = refusalDisconnects(h.logs());
      expect(disconnects).toHaveLength(1);
      expect(disconnects[0]).toMatchObject({ clientRequestId: 'over-1' });
      expect(refusalCloseFailures(h.logs())).toHaveLength(1);
      expect(refusalDrops(h.logs())).toMatchObject([
        {
          level: 'warn',
          connectionId: 'c1',
          clientRequestId: 'over-2',
          refusal: 'FRAMEWORK_QUEUE_FULL',
          refusalsInFlight: MAX_REFUSALS_IN_FLIGHT,
          reason: REFUSAL_BACKLOG_CLOSED_REASON,
        },
      ]);
      expect(h.layer.health().eventBacklog.backlogDisconnects).toBe(0);

      for (const hold of held) {
        hold.release();
      }
      await Promise.all(refusals);
      await h.transport.receive('c1', '{"id":"after","method":"work"}');

      expect(h.transport.sentTo('c1')).toHaveLength(MAX_REFUSALS_IN_FLIGHT + 1);
      expect(lastFrame(h.transport, 'c1')).toMatchObject({
        id: 'after',
        ok: false,
        error: { code: 'FRAMEWORK_QUEUE_FULL' },
      });
    } finally {
      for (const hold of held) {
        hold.release();
      }
      h.controlled.release();
      await Promise.all([running, queued, ...refusals]);
    }
    await h.layer.stop();
  });

  test('does not close a connection again after shutdown cleared the table', async () => {
    const transport = new FakeTransport();
    const controlled = controlledExecutor();
    const closing = Promise.withResolvers<void>();
    const closeGate = Promise.withResolvers<void>();
    const lines: string[] = [];
    const layer = new ConnectionLayer({
      transport,
      executor: {
        ...controlled.executor,
        // The table is cleared before the executor closes and the transport
        // only stops after it, so holding the close keeps that window open.
        close: () => {
          closing.resolve();
          return closeGate.promise;
        },
      },
      logger: createJsonLogger({ sink: (line) => lines.push(line) }),
      maxQueuedEvents: 1,
      eventSendTimeoutMs: 1000,
    });
    const logs = (): Record<string, unknown>[] => lines.map(parseFrame);
    await layer.start();
    transport.connect('c1');
    // The event backlog close fails, so input keeps arriving after the table is
    // cleared, and a second close attempt would be logged.
    transport.failClose('c1', new Error('socket already gone'));
    deliverEvent(layer, connectionEvent('e:0'));
    deliverEvent(layer, connectionEvent('e:1'));
    expect(eventBacklogDisconnects(logs())).toHaveLength(1);

    const stopping = layer.stop();
    await closing.promise;
    expect(layer.health().connections).toBe(0);
    const held: HeldSends[] = [];
    const replies: Promise<void>[] = [];

    try {
      await holdRefusals(
        transport,
        'c1',
        MAX_REFUSALS_IN_FLIGHT,
        held,
        replies,
      );
      const overflow = transport.receive('c1', '{"id":"over","method":"work"}');
      replies.push(overflow);
      await overflow;

      expect(refusalDisconnects(logs())).toEqual([]);
      expect(refusalCloseFailures(logs())).toEqual([]);
      expect(refusalDrops(logs())).toMatchObject([
        {
          connectionId: 'c1',
          clientRequestId: 'over',
          refusal: 'FRAMEWORK_SHUTDOWN',
          reason: BACKLOG_CLOSED_REASON,
        },
      ]);
    } finally {
      for (const hold of held) {
        hold.release();
      }
      closeGate.resolve();
      await Promise.all(replies);
      await stopping;
    }
  });
});
