import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { rejectionOf } from '@fokink/mud-test-support';

import { GameClient } from '../../../../examples/game-slice/src/client-lib.ts';
import { roomSay } from '../../../game/say.ts';
import { startPortal } from '../../../game/support.ts';
import { stopSwitchPortal } from '../../../game/switch/shutdown.ts';
import { requestSwitch } from '../../../game/switch/support.ts';

test('control shutdown failure does not skip the layer or hide either failure', async () => {
  const order: string[] = [];
  const failure = await rejectionOf(
    stopSwitchPortal(
      () => {
        order.push('control');
        throw new Error('control failed');
      },
      () => {
        order.push('layer');
        return Promise.reject(new Error('layer failed'));
      },
    ),
  );
  expect(order).toEqual(['control', 'layer']);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.message).toContain('control failed');
  expect(failure.message).toContain('layer failed');
});

test('control requires a successful HTTP status, boolean ok and a finite non-negative duration', async () => {
  let reply = Response.json({ ok: true, durationMs: 53 }, { status: 503 });
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => reply,
  });
  const call = () => requestSwitch(new URL('/switch', server.url).href);
  try {
    expect((await rejectionOf(call())).message).toContain('503');
    reply = Response.json({ ok: 'true', durationNs: 1 });
    expect((await rejectionOf(call())).message).toContain('status');
    for (const fields of [
      {},
      { durationNs: -1 },
      { durationMs: -2 },
      { durationNs: null },
      { durationMs: '53' },
      { durationMs: Number.MAX_VALUE },
    ]) {
      reply = Response.json({ ok: true, ...fields });
      expect((await rejectionOf(call())).message).toContain('duration');
    }
    reply = Response.json({ ok: true, durationMs: 53.5 });
    expect((await call()).durationNs).toBe(53_500_000);
    reply = Response.json({ ok: false, durationNs: 0, error: 'rejected' });
    expect(await call()).toEqual({
      ok: false,
      durationNs: 0,
      error: 'rejected',
    });
  } finally {
    await server.stop(true);
  }
});

// Each entry gets its own Portal process tree, OS-assigned ports and data
// directory. These are protocol checks, not timed benchmark windows.
test.concurrent.each([
  'benchmarks/game/switch/portal.ts',
  'examples/game-slice/src/portal.ts',
])(
  '%s upgrades v1 to v2 with a live game-slice client and reports an authorised replacement',
  async (entry) => {
    const dataDirectory = mkdtempSync(join(tmpdir(), 'mud-bench-protocol-'));
    const portal = await startPortal({
      entry,
      dataDirectory,
      requestTimeoutMs: 5000,
      readyTimeoutMs: 10000,
      extraEnv: { GAME_SLICE_CONTROL: '1', GAME_SLICE_SERVER_ENTRY: '' },
    });
    const clients: GameClient[] = [];
    try {
      if (portal.controlUrl === undefined)
        throw new Error('missing control URL');
      const sender = await GameClient.connect({ url: portal.url });
      clients.push(sender);
      const receiver = await GameClient.connect({ url: portal.url });
      clients.push(receiver);
      await sender.call('game.login', { name: 'sender' });
      await receiver.call('game.login', { name: 'receiver' });
      const probe = async (expected: string) => {
        await sender.call('game.say', { text: 'probe' });
        const event = await receiver.nextEvent(
          (frame) => frame.event === 'room.say',
        );
        expect(event.payload).toEqual({ from: 'sender', text: expected });
        expect(roomSay(event.payload)).toEqual({
          from: 'sender',
          text: 'probe',
        });
      };
      await probe('probe');
      const initial = portal.liveServerPid();
      expect(initial).toBeDefined();
      const invalid = await fetch(portal.controlUrl, {
        method: 'POST',
        body: JSON.stringify({ version: 'unknown' }),
      });
      expect(invalid.status).toBe(400);
      const reply = await requestSwitch(portal.controlUrl);
      expect(reply.ok).toBe(true);
      expect(reply.durationNs).toBeGreaterThanOrEqual(0);
      await probe('[v2] probe');
      expect(portal.liveServerPid()).toBeDefined();
      expect(portal.liveServerPid()).not.toBe(initial);
    } finally {
      await Promise.allSettled(clients.map((client) => client.close()));
      const stopped = await portal.stop();
      expect(stopped).toMatchObject({
        exitCode: 0,
        forced: false,
        survivors: [],
      });
      rmSync(dataDirectory, { recursive: true, force: true });
    }
  },
  30_000,
);
