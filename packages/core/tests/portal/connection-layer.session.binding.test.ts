import { describe, expect, vi, test } from 'bun:test';

import { withFakeTimers } from '@fokink/mud-test-support';

import { harness, lastFrame } from '../support/connection-layer.ts';
import { registerSessionBinding } from '../support/dispatcher.ts';

const failureModes = ['failed', 'timed-out'] as const;

function protectedAfterFailedChange(
  method: 'login' | 'logout',
  mode: (typeof failureModes)[number],
) {
  const unbind = method === 'logout';
  return withFakeTimers(async () => {
    const timeoutMs = 20;
    const { transport, dispatcher, layer } = await harness(
      mode === 'timed-out' ? { timeoutMs } : {},
    );
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const handlerDone = Promise.withResolvers<void>();
    try {
      if (unbind) registerSessionBinding(dispatcher, 'login', 's1');
      dispatcher.register(
        method,
        async (ctx) => {
          if (unbind) ctx.unbindSession();
          else ctx.bindSession(mode === 'failed' ? 'half-made' : 'too-late');
          if (mode === 'failed') throw new Error(`${method} refused`);
          entered.resolve();
          await release.promise;
          handlerDone.resolve();
          return unbind ? 'bye' : 'late';
        },
        { access: 'public', mayChangeSession: true },
      );
      dispatcher.register('protected', async (ctx) => ctx.sessionId ?? null);
      transport.connect('c1');

      if (unbind) {
        await transport.receive('c1', '{"id":"1","method":"login"}');
      }
      const id = unbind ? '2' : '1';
      const change = transport.receive('c1', JSON.stringify({ id, method }));
      if (mode === 'timed-out') {
        await entered.promise;
        vi.advanceTimersByTime(timeoutMs);
      }
      await change;
      if (mode === 'timed-out') {
        // Check the route only after the handler has returned past its deadline.
        release.resolve();
        await handlerDone.promise;
      }
      expect(lastFrame(transport, 'c1')).toMatchObject({
        id,
        ok: false,
        error: {
          code: mode === 'failed' ? 'INTERNAL_ERROR' : 'FRAMEWORK_TIMEOUT',
        },
      });

      const protectedId = unbind ? '3' : '2';
      await transport.receive(
        'c1',
        JSON.stringify({ id: protectedId, method: 'protected' }),
      );
      return lastFrame(transport, 'c1');
    } finally {
      release.resolve();
      await layer.stop();
    }
  });
}

describe('ConnectionLayer session routing', () => {
  test('a successful unbind removes the route before the next request', async () => {
    const { transport, dispatcher, layer } = await harness();
    registerSessionBinding(dispatcher, 'login', 's1');
    dispatcher.register(
      'logout',
      async (ctx) => {
        ctx.unbindSession();
        return 'bye';
      },
      { access: 'public', mayChangeSession: true },
    );
    // A default-access handler: it proves the route rather than the handler
    // decides whether a later request carries a Session.
    dispatcher.register('protected', async (ctx) => ctx.sessionId ?? null);
    transport.connect('c1');

    await transport.receive('c1', '{"id":"1","method":"login"}');
    await transport.receive('c1', '{"id":"2","method":"protected"}');
    expect(lastFrame(transport, 'c1')).toEqual({
      id: '2',
      ok: true,
      result: 's1',
    });

    await transport.receive('c1', '{"id":"3","method":"logout"}');
    expect(lastFrame(transport, 'c1')).toEqual({
      id: '3',
      ok: true,
      result: 'bye',
    });

    await transport.receive('c1', '{"id":"4","method":"protected"}');
    expect(lastFrame(transport, 'c1')).toMatchObject({
      id: '4',
      ok: false,
      error: { code: 'AUTH_REQUIRED' },
    });
    await layer.stop();
  });

  test.each(failureModes)('a %s unbind keeps the route', async (mode) => {
    expect(await protectedAfterFailedChange('logout', mode)).toEqual({
      id: '3',
      ok: true,
      result: 's1',
    });
  });

  test.each(failureModes)(
    'a %s bind leaves the connection unbound',
    async (mode) => {
      expect(await protectedAfterFailedChange('login', mode)).toMatchObject({
        id: '2',
        ok: false,
        error: { code: 'AUTH_REQUIRED' },
      });
    },
  );

  test('a handler that swallows the mayChangeSession error succeeds without changing the route', async () => {
    const { transport, dispatcher, layer, logs } = await harness();
    const swallowed: string[] = [];
    const capture = (error: unknown): void => {
      swallowed.push(error instanceof Error ? error.message : String(error));
    };
    registerSessionBinding(dispatcher, 'login', 's1');
    dispatcher.register(
      'sneaky-bind',
      async (ctx) => {
        try {
          ctx.bindSession('s2');
        } catch (error) {
          capture(error);
        }
        return 'swallowed';
      },
      { access: 'public' },
    );
    dispatcher.register(
      'sneaky-unbind',
      async (ctx) => {
        try {
          ctx.unbindSession();
        } catch (error) {
          capture(error);
        }
        return 'swallowed';
      },
      { access: 'public' },
    );
    dispatcher.register('protected', async (ctx) => ctx.sessionId ?? null);
    transport.connect('c1');

    await transport.receive('c1', '{"id":"1","method":"login"}');
    await transport.receive('c1', '{"id":"2","method":"sneaky-bind"}');
    expect(lastFrame(transport, 'c1')).toEqual({
      id: '2',
      ok: true,
      result: 'swallowed',
    });
    await transport.receive('c1', '{"id":"3","method":"protected"}');
    expect(lastFrame(transport, 'c1')).toEqual({
      id: '3',
      ok: true,
      result: 's1',
    });

    await transport.receive('c1', '{"id":"4","method":"sneaky-unbind"}');
    expect(lastFrame(transport, 'c1')).toEqual({
      id: '4',
      ok: true,
      result: 'swallowed',
    });
    await transport.receive('c1', '{"id":"5","method":"protected"}');
    expect(lastFrame(transport, 'c1')).toEqual({
      id: '5',
      ok: true,
      result: 's1',
    });

    expect(swallowed).toHaveLength(2);
    for (const message of swallowed) {
      expect(message).toMatch(/mayChangeSession/);
    }
    expect(
      logs().filter((entry) => entry.msg === 'session unbound'),
    ).toHaveLength(0);
    await layer.stop();
  });

  test('an unbind from a request without an entry session leaves the routing table untouched', async () => {
    const { transport, dispatcher, layer, logs } = await harness();
    dispatcher.register(
      'logout',
      async (ctx) => {
        ctx.unbindSession();
        return 'bye';
      },
      { access: 'public', mayChangeSession: true },
    );
    dispatcher.register('protected', async (ctx) => ctx.sessionId ?? null);
    transport.connect('c1');

    await transport.receive('c1', '{"id":"1","method":"logout"}');
    expect(lastFrame(transport, 'c1')).toEqual({
      id: '1',
      ok: true,
      result: 'bye',
    });
    // A repeat is still a successful no-op: the router cannot tell "never
    // bound" from "already unbound".
    await transport.receive('c1', '{"id":"2","method":"logout"}');
    expect(lastFrame(transport, 'c1')).toEqual({
      id: '2',
      ok: true,
      result: 'bye',
    });
    await transport.receive('c1', '{"id":"3","method":"protected"}');
    expect(lastFrame(transport, 'c1')).toMatchObject({
      id: '3',
      ok: false,
      error: { code: 'AUTH_REQUIRED' },
    });
    expect(
      logs().filter((entry) => entry.msg === 'session unbound'),
    ).toHaveLength(0);
    await layer.stop();
  });
});
