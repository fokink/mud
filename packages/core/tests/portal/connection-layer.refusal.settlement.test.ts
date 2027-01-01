import { describe, expect, vi, test } from 'bun:test';

import { nextTurn, parseFrame } from '@fokink/mud-test-support';

import { MAX_REFUSALS_IN_FLIGHT } from '../../src/portal/connection-admission.ts';
import type { HeldSends } from '../fixtures/fake-transport.ts';
import { lastFrame } from '../support/connection-layer.ts';
import { sessionHarness } from './connection-layer.queue.support.ts';
import {
  holdRefusals,
  refusalDisconnects,
} from './connection-layer.refusal.support.ts';

describe('ConnectionLayer refusal writes', () => {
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

      // send() has returned the pending raw promise, so the layer subscribed first.
      // Re-entering onMessage in resolve()'s stack still sees a full bound; await
      // that original promise, not the reply diagnostic chain.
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
});
