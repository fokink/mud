import { describe, expect, vi, test } from 'bun:test';

import { isRecord, nextTurn, parseFrame } from '@fokink/mud-test-support';

import { createJsonLogger } from '../../src/logging/json-logger.ts';
import { MAX_REFUSALS_IN_FLIGHT } from '../../src/portal/connection-admission.ts';
import { ConnectionLayer } from '../../src/portal/connection-layer.ts';
import {
  BACKLOG_CLOSED_REASON,
  REFUSAL_BACKLOG_CLOSED_REASON,
} from '../../src/portal/connection-state.ts';
import type { SessionRouter } from '../../src/portal/session-router.ts';
import type { ServerEvent } from '../../src/shared/events.ts';
import { FakeTransport } from '../fixtures/fake-transport.ts';
import type { HeldSends } from '../fixtures/fake-transport.ts';
import {
  controlledExecutor,
  deliverEvent,
  harness,
  lastFrame,
  sessionHarness as createSessionHarness,
} from '../support/connection-layer.ts';
import { heldHandler } from '../support/dispatcher.ts';

function sessionHarness(
  options: Parameters<typeof createSessionHarness>[0] = {},
) {
  const h = createSessionHarness(options);
  const executing = Promise.withResolvers<void>();
  const execute = h.controlled.executor.execute.bind(h.controlled.executor);
  h.controlled.executor.execute = (request) => {
    const outcome = execute(request);
    if (request.method === 'hang') executing.resolve();
    return outcome;
  };
  return { ...h, executing: executing.promise };
}

function sessionWaitEntered(
  layer: ConnectionLayer,
  connectionId: string,
): Promise<void> {
  const { router } = layer as unknown as { readonly router: SessionRouter };
  const entered = Promise.withResolvers<void>();
  const run = router.run.bind(router);
  router.run = (...args) => {
    const pending = run(...args);
    if (args[0] === connectionId) {
      router.run = run;
      entered.resolve();
    }
    return pending;
  };
  return entered.promise;
}

describe('ConnectionLayer bounded input queue', () => {
  test('malformed frames consume the same bounded backlog without changing reply order or session binding', async () => {
    const { transport, dispatcher, layer, logs } = await harness({
      maxQueuedPerConnection: 1,
      timeoutMs: 5000,
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    dispatcher.register(
      'bind',
      async (ctx) => {
        ctx.bindSession('s1');
        entered.resolve();
        await release.promise;
        return 'bound';
      },
      { access: 'public', mayChangeSession: true },
    );
    dispatcher.register('identity', async (ctx) => ctx.sessionId, {
      access: 'public',
    });
    transport.connect('c1');
    const slow = transport.receive('c1', '{"id":"slow","method":"bind"}');
    await entered.promise;
    const accepted = transport.receive('c1', 'not json');
    const refused = transport.receive(
      'c1',
      '{"method":"bind","sessionId":"other"}',
    );

    try {
      await refused;
      expect(transport.sentTo('c1').map(parseFrame)).toEqual([
        {
          id: '',
          ok: false,
          error: {
            code: 'FRAMEWORK_QUEUE_FULL',
            message: 'input queue is full (1 waiting)',
          },
        },
      ]);
      // The refused frame had no readable id, so the log must not invent an
      // empty `clientRequestId`.
      const refusals = logs().filter(
        (entry) => entry.code === 'FRAMEWORK_QUEUE_FULL',
      );
      expect(refusals).toHaveLength(1);
      expect(refusals[0]).not.toHaveProperty('clientRequestId');
      release.resolve();
      await Promise.all([slow, accepted, refused]);
      await transport.receive('c1', '{"id":"next","method":"identity"}');
      expect(transport.sentTo('c1').map(parseFrame)).toMatchObject([
        { id: '', ok: false, error: { code: 'FRAMEWORK_QUEUE_FULL' } },
        { id: 'slow', ok: true, result: 'bound' },
        { id: '', ok: false, error: { code: 'INVALID_ENVELOPE' } },
        { id: 'next', ok: true, result: 's1' },
      ]);
    } finally {
      release.resolve();
      await Promise.all([slow, accepted, refused]);
      await layer.stop();
    }
  });

  test('allocates a request id when the input takes its queue seat, not when it starts', async () => {
    const created: string[] = [];
    const { transport, layer, controlled } = sessionHarness({
      maxQueuedPerConnection: 1,
      createRequestId: () => {
        const id = `req-${created.length + 1}`;
        created.push(id);
        return id;
      },
    });
    await layer.start();
    transport.connect('c1');

    // A malformed frame occupies a seat but is not a Request, so it gets no id.
    const bad = transport.receive('c1', 'not json');
    expect(created).toEqual([]);
    await bad;
    expect(created).toEqual([]);

    const first = transport.receive('c1', '{"id":"r0","method":"next"}');
    // Minted on entry, before the request waits for its turn.
    expect(created).toEqual(['req-1']);
    await first;
    expect(controlled.requests[0]?.requestId).toBe('req-1');
    expect(created).toEqual(['req-1']);
    await layer.stop();
  });

  test('a queue-full refusal carries the request id minted on entry', async () => {
    const created: string[] = [];
    const { transport, layer, controlled, logs, executing } = sessionHarness({
      maxQueuedPerConnection: 1,
      createRequestId: () => {
        const id = `req-${created.length + 1}`;
        created.push(id);
        return id;
      },
    });
    await layer.start();
    transport.connect('c1');

    const first = transport.receive('c1', '{"id":"r0","method":"hang"}');
    await executing;
    const second = transport.receive('c1', '{"id":"r1","method":"next"}');
    const refused = transport.receive('c1', '{"id":"r2","method":"next"}');
    await refused;

    const rejected = logs().filter(
      (entry) => entry.code === 'FRAMEWORK_QUEUE_FULL',
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({
      connectionId: 'c1',
      clientRequestId: 'r2',
      requestId: 'req-3',
    });

    controlled.release();
    await Promise.all([first, second]);
    await layer.stop();
  });

  test('refuses a request with FRAMEWORK_QUEUE_FULL instead of executing it', async () => {
    const { transport, dispatcher } = await harness({
      maxQueuedPerConnection: 2,
      timeoutMs: 5000,
    });
    const gate = Promise.withResolvers<void>();
    const calls: string[] = [];
    dispatcher.register(
      'work',
      async (_ctx, payload) => {
        calls.push(String(payload));
        await gate.promise;
        return payload;
      },
      { access: 'public' },
    );
    transport.connect('c1');

    const pending = [
      transport.receive('c1', '{"id":"r0","method":"work","payload":"a"}'),
      transport.receive('c1', '{"id":"r1","method":"work","payload":"b"}'),
      transport.receive('c1', '{"id":"r2","method":"work","payload":"c"}'),
    ];
    gate.resolve();
    await Promise.all(pending);

    const frames = transport.sentTo('c1').map(parseFrame);
    const refused = frames.find((frame) => frame.id === 'r2');
    expect(refused?.ok).toBe(false);
    expect(refused?.error).toMatchObject({ code: 'FRAMEWORK_QUEUE_FULL' });
    expect(refused?.result).toBeUndefined();
    // The refused request never reached the handler.
    expect(calls).toEqual(['a', 'b']);
  });

  test('still executes the requests that were already queued', async () => {
    const { transport, dispatcher } = await harness({
      maxQueuedPerConnection: 2,
      timeoutMs: 5000,
    });
    const gate = Promise.withResolvers<void>();
    dispatcher.register(
      'work',
      async (_ctx, payload) => {
        await gate.promise;
        return payload;
      },
      { access: 'public' },
    );
    transport.connect('c1');

    const pending = [
      transport.receive('c1', '{"id":"r0","method":"work","payload":"a"}'),
      transport.receive('c1', '{"id":"r1","method":"work","payload":"b"}'),
      transport.receive('c1', '{"id":"r2","method":"work","payload":"c"}'),
    ];
    gate.resolve();
    await Promise.all(pending);

    const frames = transport.sentTo('c1').map(parseFrame);
    expect(frames.find((frame) => frame.id === 'r0')).toEqual({
      id: 'r0',
      ok: true,
      result: 'a',
    });
    expect(frames.find((frame) => frame.id === 'r1')).toEqual({
      id: 'r1',
      ok: true,
      result: 'b',
    });
  });

  test('accepts new requests once the queue drains', async () => {
    const { transport, dispatcher } = await harness({
      maxQueuedPerConnection: 1,
      timeoutMs: 5000,
    });
    const gate = Promise.withResolvers<void>();
    dispatcher.register(
      'work',
      async (_ctx, payload) => {
        await gate.promise;
        return payload;
      },
      { access: 'public' },
    );
    transport.connect('c1');

    const first = transport.receive(
      'c1',
      '{"id":"r0","method":"work","payload":"a"}',
    );
    const refused = transport.receive(
      'c1',
      '{"id":"r1","method":"work","payload":"b"}',
    );
    gate.resolve();
    await Promise.all([first, refused]);

    // The backlog is empty again, so the same connection can take work.
    await transport.receive('c1', '{"id":"r2","method":"work","payload":"c"}');

    const frames = transport.sentTo('c1').map(parseFrame);
    expect(frames.find((frame) => frame.id === 'r1')?.ok).toBe(false);
    expect(frames.find((frame) => frame.id === 'r1')?.error).toMatchObject({
      code: 'FRAMEWORK_QUEUE_FULL',
    });
    expect(frames.find((frame) => frame.id === 'r2')).toEqual({
      id: 'r2',
      ok: true,
      result: 'c',
    });
  });

  test('logs a queue rejection at warn with the queue depth', async () => {
    const { transport, dispatcher, logs } = await harness({
      maxQueuedPerConnection: 2,
      timeoutMs: 5000,
    });
    const gate = Promise.withResolvers<void>();
    dispatcher.register(
      'work',
      async () => {
        await gate.promise;
        return null;
      },
      { access: 'public' },
    );
    transport.connect('c1');

    const pending = [
      transport.receive('c1', '{"id":"r0","method":"work"}'),
      transport.receive('c1', '{"id":"r1","method":"work"}'),
      transport.receive('c1', '{"id":"r2","method":"work"}'),
    ];
    gate.resolve();
    await Promise.all(pending);

    const rejected = logs().filter(
      (entry) => entry.code === 'FRAMEWORK_QUEUE_FULL',
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({
      level: 'warn',
      connectionId: 'c1',
      clientRequestId: 'r2',
      queued: 2,
      limit: 2,
    });
  });

  test('applies a default limit when no option is passed', async () => {
    const { transport, dispatcher, logs } = await harness({
      timeoutMs: 5000,
    });
    const gate = Promise.withResolvers<void>();
    dispatcher.register(
      'work',
      async (_ctx, payload) => {
        await gate.promise;
        return payload;
      },
      { access: 'public' },
    );
    transport.connect('c1');

    // One executing plus a thousand waiting fills the documented default;
    // the requests after that must be refused, not queued without bound.
    const pending: Promise<void>[] = [];
    for (let index = 0; index < 1002; index += 1) {
      pending.push(
        transport.receive('c1', `{"id":"r${index}","method":"work"}`),
      );
    }
    gate.resolve();
    await Promise.all(pending);

    const frames = transport.sentTo('c1').map(parseFrame);
    const refused = frames.filter((frame) => {
      const error = frame.error;
      return isRecord(error) && error.code === 'FRAMEWORK_QUEUE_FULL';
    });
    expect(refused).toHaveLength(2);
    for (const frame of refused) {
      expect(frame.ok).toBe(false);
    }
    // Everything else got a normal reply rather than silence.
    expect(frames.filter((frame) => frame.ok === true)).toHaveLength(1000);
    expect(
      logs().filter((entry) => entry.code === 'FRAMEWORK_QUEUE_FULL'),
    ).toHaveLength(2);
  });

  test('a malformed frame releases its seat after the rejection is written', async () => {
    // The malformed path takes a seat without minting an identity, so its
    // release has no request to hang it on. If the seat leaked, the cap would
    // tighten by one on every bad frame and a healthy connection would start
    // refusing real requests.
    const { transport, dispatcher, layer } = await harness({
      maxQueuedPerConnection: 1,
      timeoutMs: 5000,
    });
    dispatcher.register('work', async () => null, { access: 'public' });
    transport.connect('c1');

    for (let index = 0; index < 5; index += 1) {
      await transport.receive('c1', 'not json');
    }
    // The seat is free again, so one request may still wait behind the running
    // one instead of being refused at a cap that leaked down to zero.
    const held = heldHandler(null);
    dispatcher.register('hold', held.handler, { access: 'public' });
    const running = transport.receive('c1', '{"id":"a","method":"hold"}');
    await held.entered;
    const waiting = transport.receive('c1', '{"id":"b","method":"work"}');
    held.release();
    await Promise.all([running, waiting]);

    const frames = transport.sentTo('c1').map(parseFrame);
    expect(
      frames.filter(
        (frame) =>
          isRecord(frame.error) && frame.error.code === 'FRAMEWORK_QUEUE_FULL',
      ),
    ).toEqual([]);
    await layer.stop();
  });

  test.each(['disconnect', 'backlog', 'shutdown'] as const)(
    'a queued malformed frame respects the writer fence on %s',
    async (end) => {
      const h = sessionHarness({ maxQueuedEvents: 1 });
      await h.layer.start();
      const connection = h.transport.connect('c1');
      const writes: unknown[] = [];
      const send = connection.send.bind(connection);
      connection.send = (frame) => {
        writes.push(parseFrame(frame));
        return send(frame);
      };
      const running = h.transport.receive('c1', '{"id":"run","method":"hang"}');
      await h.executing;
      const bad = h.transport.receive('c1', 'not json');
      if (end === 'disconnect') {
        await h.transport.disconnect('c1');
      } else if (end === 'backlog') {
        h.transport.deferCloseReport('c1');
        h.deliver(connectionEvent('e:0'));
        h.deliver(connectionEvent('e:1'));
        expect(h.transport.closedWith('c1')).toEqual({
          reason: 'event-backlog',
        });
      } else {
        void h.layer.stop();
      }
      h.controlled.release();
      await Promise.all([running, bad]);
      if (end === 'backlog') await h.transport.reportClose('c1');
      await h.layer.stop();
      // The already executing request retains its terminal result either way.
      expect(writes).toMatchObject(
        end === 'shutdown'
          ? [
              { id: 'run', ok: true },
              { id: '', error: { code: 'INVALID_ENVELOPE' } },
            ]
          : [{ id: 'run', ok: true }],
      );
    },
  );

  test('a dropped malformed frame releases its seat at shutdown', async () => {
    // Shutdown discards queued work without running it, so the seat is released
    // by the drop hook instead of the work itself. A double release here would
    // make the counter negative and silently widen the bound.
    vi.useFakeTimers();
    try {
      const h = sessionHarness({ shutdownTimeoutMs: 20 });
      await h.layer.start();
      h.transport.connect('c1');
      const state = (
        h.layer as unknown as {
          connections: Map<string, { queued: number }>;
        }
      ).connections.get('c1');

      const held = h.transport.holdSends('c1');
      h.deliver({
        eventId: 'e:0',
        event: 'note',
        payload: 'x',
        targets: [{ kind: 'connection', connectionId: 'c1' }],
      });
      await held.entered;
      const bad = h.transport.receive('c1', 'not json');
      expect(state?.queued).toBe(1);

      const stopping = h.layer.stop();
      vi.advanceTimersByTime(19);
      expect(state?.queued).toBe(1);
      vi.advanceTimersByTime(1);
      await bad;
      expect(state?.queued).toBe(0);
      held.release();
      await stopping;

      // Released once, not twice: the count is back to its starting value.
      expect(state?.queued).toBe(0);
      expect(
        h
          .logs()
          .filter((entry) => entry.code === 'REQUEST_DROPPED_AT_SHUTDOWN'),
      ).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a request abandoned at the Session barrier releases its seat', async () => {
    // The wait can end without the work running: the connection closes while
    // its request is parked behind another connection's unfinished Session
    // work. The seat is released on that path instead of inside the work.
    const h = sessionHarness({});
    await h.layer.start();
    h.transport.connect('c1');
    h.transport.connect('c2');
    const c2 = (
      h.layer as unknown as {
        connections: Map<string, { queued: number }>;
      }
    ).connections.get('c2');

    // c1 binds s1 and holds its barrier with a request that never finishes.
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');
    const holding = h.transport.receive('c1', '{"id":"2","method":"hang"}');
    await h.executing;
    // c2 takes s1 over; its next request must wait for c1's unfinished work.
    await h.transport.receive('c2', '{"id":"3","method":"bind"}');
    const entered = sessionWaitEntered(h.layer, 'c2');
    const waiting = h.transport.receive('c2', '{"id":"4","method":"next"}');
    await entered;
    expect(c2?.queued).toBe(1);

    await h.transport.disconnect('c2', 'client left');
    h.controlled.release();
    await Promise.all([holding, waiting]);

    expect(c2?.queued).toBe(0);
    expect(h.controlled.started).not.toContain('next');
    expect(
      h.logs().filter((entry) => entry.msg === 'request dropped before start'),
    ).toHaveLength(1);
    await h.layer.stop();
  });
});

function refusalDisconnects(
  lines: Record<string, unknown>[],
): Record<string, unknown>[] {
  return lines.filter((line) => line.code === 'REFUSAL_BACKLOG_DISCONNECTED');
}

function refusalDrops(
  lines: Record<string, unknown>[],
): Record<string, unknown>[] {
  return lines.filter((line) => line.code === 'REFUSAL_DROPPED');
}

function eventBacklogDisconnects(
  lines: Record<string, unknown>[],
): Record<string, unknown>[] {
  return lines.filter((line) => line.code === 'EVENT_BACKLOG_DISCONNECTED');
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

function connectionEvent(eventId: string): ServerEvent {
  return {
    eventId,
    targets: [{ kind: 'connection', connectionId: 'c1' }],
    event: 'note',
    payload: 'x',
  };
}

/**
 * Sends `count` refusals to `connectionId` and keeps each write pending, as a
 * client that stopped reading would.
 */
async function holdRefusals(
  transport: FakeTransport,
  connectionId: string,
  count: number,
  held: HeldSends[],
  replies: Promise<void>[],
): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    const hold = transport.holdSends(connectionId);
    replies.push(
      transport.receive(connectionId, `{"id":"r${i}","method":"work"}`),
    );
    await hold.entered;
    held.push(hold);
  }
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

  test('a same-stack burst of fulfilled refusal sends keeps the waiting request', async () => {
    const h = sessionHarness({ maxQueuedPerConnection: 1 });
    await h.layer.start();
    h.transport.connect('c1');
    const running = h.transport.receive('c1', '{"id":"run","method":"hang"}');
    await h.executing;
    const queued = h.transport.receive('c1', '{"id":"wait","method":"work"}');
    try {
      const burst = Array.from({ length: 65 }, (_, i) =>
        h.transport.receive('c1', `{"id":"r${i}","method":"work"}`),
      );
      await Promise.all(burst);
      expect(h.transport.closedWith('c1')).toBeUndefined();
      expect(refusalDisconnects(h.logs())).toEqual([]);
      expect(h.transport.sentTo('c1')).toHaveLength(65);
    } finally {
      h.controlled.release();
      await Promise.all([running, queued]);
      await h.layer.stop();
    }
    expect(h.controlled.finished).toEqual(['hang', 'work']);
  });

  test('a fulfilled Promise subclass with inherited then frees refusal capacity immediately', async () => {
    class SendPromise extends Promise<void> {}
    const h = sessionHarness({ maxQueuedPerConnection: 1 });
    await h.layer.start();
    const connection = h.transport.connect('c1');
    const running = h.transport.receive('c1', '{"id":"run","method":"hang"}');
    await h.executing;
    const queued = h.transport.receive('c1', '{"id":"wait","method":"work"}');
    const frames: Record<string, unknown>[] = [];
    connection.send = (frame) => {
      frames.push(parseFrame(frame));
      return SendPromise.resolve();
    };
    try {
      await Promise.all(
        Array.from({ length: 65 }, (_, i) =>
          h.transport.receive('c1', `{"id":"r${i}","method":"work"}`),
        ),
      );
      expect(frames).toMatchObject(
        Array.from({ length: 65 }, (_, i) => ({
          id: `r${i}`,
          ok: false,
          error: { code: 'FRAMEWORK_QUEUE_FULL' },
        })),
      );
      expect(h.transport.closedWith('c1')).toBeUndefined();
      expect(refusalDisconnects(h.logs())).toEqual([]);
    } finally {
      h.controlled.release();
      await Promise.all([running, queued]);
      await h.layer.stop();
    }
    expect(h.controlled.finished).toEqual(['hang', 'work']);
  });

  test.each([
    { chain: 'native', timeout: false, reject: false },
    { chain: 'native', timeout: true, reject: false },
    { chain: 'subclass', timeout: false, reject: true },
    { chain: 'subclass', timeout: true, reject: true },
  ])(
    'an inherited then getter still controls when the refusal settles ($chain, timeout: $timeout, reject: $reject)',
    async ({ chain, timeout, reject }) => {
      const h = sessionHarness({
        maxQueuedPerConnection: 1,
        eventSendTimeoutMs: 10,
      });
      await h.layer.start();
      const connection = h.transport.connect('c1');
      const running = h.transport.receive('c1', '{"id":"run","method":"hang"}');
      await h.executing;
      const queued = h.transport.receive('c1', '{"id":"wait","method":"work"}');
      const send = connection.send.bind(connection);
      class SendPromise extends Promise<void> {}
      // Even the promise returned by then can inherit the same getter.
      const gate = (
        chain === 'native' ? Promise : SendPromise
      ).withResolvers<void>();
      const then = gate.promise.then.bind(gate.promise);
      let reads = 0;
      // oxlint-disable-next-line unicorn/no-thenable -- this real Promise intentionally overrides then to expose premature reads
      Reflect.defineProperty(SendPromise.prototype, 'then', {
        get() {
          if (++reads > 1) throw new Error('then read twice');
          return then;
        },
      });
      connection.send = () => SendPromise.resolve();
      vi.useFakeTimers();
      const refusal = h.transport.receive('c1', '{"id":"r","method":"work"}');
      try {
        await nextTurn();
        expect(Bun.peek.status(refusal)).toBe('pending');
        expect(reads).toBe(1);
        if (timeout) {
          vi.advanceTimersByTime(10);
          await refusal;
        }
        const writes = h.layer['host'].refusals.get(connection);
        expect(writes?.inFlight).toBe(1);
        if (reject) gate.reject(new Error('send failed'));
        else gate.resolve();
        await refusal;
        await nextTurn();
        expect(reads).toBe(1);
        expect(writes?.inFlight).toBe(0);
        const failures = h
          .logs()
          .filter((line) => line.code === 'TRANSPORT_SEND_FAILED');
        if (timeout || reject) {
          expect(failures).toMatchObject([
            {
              stage: 'send',
              reason: timeout
                ? 'the transport did not settle the write within 10ms'
                : 'send failed',
            },
          ]);
        } else {
          expect(failures).toEqual([]);
        }
      } finally {
        vi.useRealTimers();
        gate.resolve();
        connection.send = send;
        h.controlled.release();
        await Promise.all([refusal, running, queued]);
        await h.layer.stop();
      }
    },
  );

  test('raw refusal settlement releases capacity before diagnostic completion', async () => {
    const h = sessionHarness({ maxQueuedPerConnection: 1 });
    await h.layer.start();
    const connection = h.transport.connect('c1');
    const send = connection.send.bind(connection);
    const running = h.transport.receive('c1', '{"id":"run","method":"hang"}');
    await h.executing;
    const queued = h.transport.receive('c1', '{"id":"wait","method":"work"}');
    const sends: {
      readonly raw: PromiseWithResolvers<void>;
      settled: boolean;
    }[] = [];
    connection.send = () => {
      const raw = Promise.withResolvers<void>();
      const entry = { raw, settled: false };
      sends.push(entry);
      void raw.promise.then(
        () => {
          entry.settled = true;
          return undefined;
        },
        () => {
          entry.settled = true;
          return undefined;
        },
      );
      return raw.promise;
    };
    const refusals: Promise<void>[] = [];
    for (let i = 0; i < MAX_REFUSALS_IN_FLIGHT; i += 1) {
      refusals.push(
        h.transport.receive('c1', `{"id":"r${i}","method":"work"}`),
      );
    }
    try {
      await Promise.resolve();
      expect(sends).toHaveLength(MAX_REFUSALS_IN_FLIGHT);
      expect(h.transport.closedWith('c1')).toBeUndefined();

      // Unlike a send fulfilled on return, this one was pending. Re-entering
      // onMessage in the same stack as resolve() would still see a full bound.
      // Await the transport's original promise, not the reply diagnostic chain.
      sends[0].raw.resolve();
      await sends[0].raw.promise;
      expect(sends.filter(({ settled }) => !settled)).toHaveLength(
        MAX_REFUSALS_IN_FLIGHT - 1,
      );

      // The newly available slot must be usable immediately; waiting for the
      // refusal's diagnostic await would incorrectly close this connection.
      void h.transport.receive('c1', '{"id":"next","method":"work"}');
      await nextTurn();
      expect(h.transport.closedWith('c1')).toBeUndefined();
      expect(sends).toHaveLength(MAX_REFUSALS_IN_FLIGHT + 1);
      expect(refusalDisconnects(h.logs())).toEqual([]);
    } finally {
      connection.send = send;
      for (const { raw } of sends) raw.resolve();
      h.controlled.release();
      await Promise.allSettled([running, queued, ...refusals]);
      await h.layer.stop();
    }
    expect(h.controlled.finished).toEqual(['hang', 'work']);
  });

  test('one pending refusal rejected before timeout frees exactly one slot and warns once', async () => {
    const h = sessionHarness({ maxQueuedPerConnection: 1 });
    await h.layer.start();
    const connection = h.transport.connect('c1');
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
      const writes = h.layer['host'].refusals.get(connection);
      expect(writes?.inFlight).toBe(MAX_REFUSALS_IN_FLIGHT);

      held[0].fail(new Error('refusal write failed'));
      // Let only the raw send's rejection handler run, not the diagnostic wait.
      await Promise.resolve();
      expect(writes?.inFlight).toBe(MAX_REFUSALS_IN_FLIGHT - 1);
      expect(Bun.peek.status(refusals[0])).toBe('pending');

      held.push(h.transport.holdSends('c1'));
      refusals.push(h.transport.receive('c1', '{"id":"next","method":"work"}'));
      expect(writes?.inFlight).toBe(MAX_REFUSALS_IN_FLIGHT);
      expect(h.transport.sentTo('c1')).toHaveLength(MAX_REFUSALS_IN_FLIGHT + 1);
      expect(lastFrame(h.transport, 'c1')).toMatchObject({
        id: 'next',
        ok: false,
        error: { code: 'FRAMEWORK_QUEUE_FULL' },
      });
      await refusals[0];
      expect(writes?.inFlight).toBe(MAX_REFUSALS_IN_FLIGHT);
      expect(h.transport.closedWith('c1')).toBeUndefined();
    } finally {
      for (const hold of held) hold.release();
      h.controlled.release();
      await Promise.all([running, queued, ...refusals]);
      await h.layer.stop();
    }
    expect(h.controlled.finished).toEqual(['hang', 'work']);
    expect(refusalDisconnects(h.logs())).toEqual([]);
    const failures = h
      .logs()
      .filter((line) => line.code === 'TRANSPORT_SEND_FAILED');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      level: 'warn',
      connectionId: 'c1',
      stage: 'send',
      reason: 'refusal write failed',
    });
  });

  test('refusal writes that settle free their place under the bound', async () => {
    const h = sessionHarness({ maxQueuedPerConnection: 1 });
    await h.layer.start();
    h.transport.connect('c1');
    const running = h.transport.receive('c1', '{"id":"run","method":"hang"}');
    await h.executing;
    const queued = h.transport.receive('c1', '{"id":"wait","method":"work"}');

    for (let i = 0; i <= MAX_REFUSALS_IN_FLIGHT; i += 1) {
      await h.transport.receive('c1', `{"id":"r${i}","method":"work"}`);
    }

    expect(h.transport.closedWith('c1')).toBeUndefined();
    expect(h.transport.sentTo('c1')).toHaveLength(MAX_REFUSALS_IN_FLIGHT + 1);
    expect(refusalDisconnects(h.logs())).toEqual([]);
    h.controlled.release();
    await Promise.all([running, queued]);
    await h.layer.stop();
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
