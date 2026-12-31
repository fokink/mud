import { describe, expect, test } from 'bun:test';

import {
  openClient,
  tempDatabase,
  withDeadline,
} from 'mud-framework-test-support';

import {
  startVotePortal,
  SWITCH_KEEPS_SERVING,
  SWITCH_PREVIOUS_LOST,
  SWITCH_PREVIOUS_RETIRED,
  SWITCH_CANDIDATE_HELLO_HELD,
  SWITCH_STARTED,
  VoteServerTracker,
} from './support/no-room-vote.ts';
import { frameReader } from './support/ws-frames.ts';
import type { FrameReader } from './support/ws-frames.ts';

const REQUEST_TIMEOUT_MS = 10_000;
const EVENT_TIMEOUT_MS = 10_000;
const SWITCH_TIMEOUT_MS = 20_000;

async function nextWithin(
  reader: FrameReader,
  description: string,
): Promise<Record<string, unknown>> {
  return withDeadline(reader.next(), EVENT_TIMEOUT_MS, description);
}

async function join(
  socket: WebSocket,
  reader: FrameReader,
  id: string,
): Promise<Record<string, unknown>> {
  socket.send(JSON.stringify({ id, method: 'vote.join' }));
  return withDeadline(reader.next(), REQUEST_TIMEOUT_MS, `${id} response`);
}

test('tracks every current-Server invalidation without clearing a serving rollback', async () => {
  const servers = new VoteServerTracker();
  const log = (msg: string, pid?: number) => {
    servers.track(JSON.stringify(pid === undefined ? { msg } : { msg, pid }));
    return servers.currentServerPid;
  };

  expect(log('server ready', 101)).toBe(101);
  // This failure is recoverable without a rollback: the previous process still
  // serves and must remain signalable.
  expect(log(SWITCH_KEEPS_SERVING)).toBe(101);
  expect(log('server process lost', 101)).toBeUndefined();
  expect(log('server process ready', 202)).toBeUndefined();
  expect(log('server ready', 202)).toBe(202);
  expect(
    log('server channel lost while the process was alive; killing it', 202),
  ).toBeUndefined();
  expect(log('server process ready', 303)).toBeUndefined();
  expect(log('replacement server ready', 303)).toBe(303);
  expect(log('previous server retired', 202)).toBe(303);
  expect(log('previous server retired', 303)).toBeUndefined();
  expect(log('server process ready', 404)).toBeUndefined();
  expect(log('server ready', 404)).toBe(404);
  const atRollback = servers.observeNextLog(
    SWITCH_PREVIOUS_LOST,
    () => servers.currentServerPid,
  );
  expect(log(SWITCH_PREVIOUS_LOST)).toBeUndefined();
  expect(log('server process ready', 505)).toBeUndefined();
  expect(log('server ready', 505)).toBe(505);
  expect(await atRollback).toBeUndefined();
  expect(log(SWITCH_PREVIOUS_RETIRED)).toBeUndefined();
  expect(log('server process ready', 606)).toBeUndefined();
  expect(log('server ready', 606)).toBe(606);

  const reason = 'server lost during shutdown';
  servers.track(
    JSON.stringify({ msg: SWITCH_KEEPS_SERVING, pid: 606, reason }),
  );
  expect(servers.currentServerPid).toBe(606);
  servers.track(
    JSON.stringify({
      msg: 'pending request failed',
      reason: 'executor closed',
    }),
  );
  expect(servers.currentServerPid).toBe(606);
  const lost = servers.waitForLog(reason);
  servers.track(JSON.stringify({ msg: 'pending request failed', reason }));
  expect(servers.currentServerPid).toBeUndefined();
  await lost;
  expect(servers.serverPids).toEqual([101, 202, 303, 404, 505, 606]);
});

test('invalidates the current PID when a v1-to-v1 switch loses its previous Server while preparing', async () => {
  const database = tempDatabase({ prefix: 'mud-no-room-vote-rollback-' });
  let stopPortal: (() => Promise<void>) | undefined;
  let failure: unknown;
  try {
    const portal = await startVotePortal(database.path, {
      holdCandidate: 'hello',
    });
    stopPortal = portal.stop;
    const started = portal.waitForLog(SWITCH_STARTED);
    const candidateHeld = portal.waitForLog(SWITCH_CANDIDATE_HELLO_HELD);
    // Recovery can grant a new Server before the HTTP response is consumed.
    const rolledBack = portal.observeNextLog(SWITCH_PREVIOUS_LOST, () => ({
      currentServerPid: portal.currentServerPid,
      signalSent: portal.signalCurrentServer(),
    }));
    const responsePromise = fetch(portal.controlUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 'v1' }),
    });
    await withDeadline(started, SWITCH_TIMEOUT_MS, 'v1-to-v1 switch start');
    await withDeadline(
      candidateHeld,
      SWITCH_TIMEOUT_MS,
      'candidate hello hold',
    );
    const previousPid = portal.currentServerPid;
    if (previousPid === undefined) {
      throw new Error('missing current vote Server while switch is preparing');
    }
    process.kill(previousPid, 'SIGKILL');

    const response = await withDeadline(
      responsePromise,
      SWITCH_TIMEOUT_MS,
      'v1-to-v1 rollback response',
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: 'switch failed',
    });
    const atRollback = await withDeadline(
      rolledBack,
      SWITCH_TIMEOUT_MS,
      'v1-to-v1 rollback',
    );
    expect(atRollback.currentServerPid).toBeUndefined();
    expect(atRollback.signalSent).toBe(false);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await stopPortal?.().catch((error: unknown) => {
      if (failure === undefined) throw error;
    });
    database.remove();
  }
}, 120_000);

test('seals the current PID when a Portal stops with no pending requests', async () => {
  const database = tempDatabase({ prefix: 'mud-no-room-vote-stop-' });
  let portal: Awaited<ReturnType<typeof startVotePortal>> | undefined;
  let failure: unknown;
  try {
    portal = await startVotePortal(database.path);
    expect(portal.currentServerPid).toEqual(expect.any(Number));
    await portal.stop();
    expect(portal.currentServerPid).toBeUndefined();
    expect(portal.signalCurrentServer()).toBe(false);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await portal?.stop().catch((error: unknown) => {
      if (failure === undefined) throw error;
    });
    database.remove();
  }
}, 120_000);

test('seals the current PID when the Portal exits before its output pump observes loss', async () => {
  const database = tempDatabase({ prefix: 'mud-no-room-vote-exit-' });
  let portal: Awaited<ReturnType<typeof startVotePortal>> | undefined;
  let failure: unknown;
  try {
    portal = await startVotePortal(database.path);
    expect(portal.currentServerPid).toEqual(expect.any(Number));
    portal.child.kill('SIGKILL');
    await withDeadline(
      portal.child.exited,
      SWITCH_TIMEOUT_MS,
      'vote Portal forced exit',
    );
    expect(portal.currentServerPid).toBeUndefined();
    expect(portal.signalCurrentServer()).toBe(false);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await portal?.stop().catch((error: unknown) => {
      if (failure === undefined) throw error;
    });
    database.remove();
  }
}, 120_000);

describe('no-room vote across a real Portal and Server switch', () => {
  test('keeps both sockets and unexpired leases, accumulates one SQLite total, and broadcasts one event id', async () => {
    const database = tempDatabase({ prefix: 'mud-no-room-vote-' });
    let portal: Awaited<ReturnType<typeof startVotePortal>> | undefined;
    let alice: WebSocket | undefined;
    let bob: WebSocket | undefined;
    let failure: unknown;
    try {
      portal = await startVotePortal(database.path);
      alice = await openClient(portal.url, { timeoutMs: REQUEST_TIMEOUT_MS });
      bob = await openClient(portal.url, { timeoutMs: REQUEST_TIMEOUT_MS });
      const aliceFrames = frameReader(alice);
      const bobFrames = frameReader(bob);

      const aliceJoin = await join(alice, aliceFrames, 'alice-join');
      const bobJoin = await join(bob, bobFrames, 'bob-join');
      expect(aliceJoin).toMatchObject({
        id: 'alice-join',
        ok: true,
        result: { sessionId: expect.any(String) },
      });
      expect(bobJoin).toMatchObject({
        id: 'bob-join',
        ok: true,
        result: { sessionId: expect.any(String) },
      });

      alice.send(
        JSON.stringify({
          id: 'alice-submit',
          method: 'vote.submit',
          payload: { value: 3 },
        }),
      );
      const aliceFirstResponse = await nextWithin(
        aliceFrames,
        'A first vote response',
      );
      const aliceFirstEvent = await nextWithin(
        aliceFrames,
        'A first vote event',
      );
      const bobFirstEvent = await nextWithin(bobFrames, 'B first vote event');
      expect(aliceFirstResponse).toEqual({
        id: 'alice-submit',
        ok: true,
        result: { version: 'v1', count: 1, total: 3 },
      });
      expect(aliceFirstEvent).toMatchObject({
        kind: 'event',
        event: 'vote.total',
        payload: { version: 'v1', count: 1, total: 3 },
      });
      expect(bobFirstEvent).toMatchObject({
        kind: 'event',
        event: 'vote.total',
        payload: { version: 'v1', count: 1, total: 3 },
      });

      const switchResponse = await withDeadline(
        fetch(portal.controlUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ version: 'v2' }),
        }),
        SWITCH_TIMEOUT_MS,
        'Server switch to v2',
      );
      expect(switchResponse.status).toBe(200);
      expect(await switchResponse.json()).toEqual({
        ok: true,
        version: 'v2',
      });
      expect(alice.readyState).toBe(WebSocket.OPEN);
      expect(bob.readyState).toBe(WebSocket.OPEN);

      bob.send(
        JSON.stringify({
          id: 'bob-submit',
          method: 'vote.submit',
          payload: { value: 5 },
        }),
      );
      // Reading B's frames in this order is the wire-level proof that the
      // originating connection gets its response before its event.
      const bobSecondResponse = await nextWithin(
        bobFrames,
        'B second vote response',
      );
      const bobSecondEvent = await nextWithin(bobFrames, 'B second vote event');
      const aliceSecondEvent = await nextWithin(
        aliceFrames,
        'A second vote event',
      );
      expect(bobSecondResponse).toEqual({
        id: 'bob-submit',
        ok: true,
        result: { version: 'v2', count: 2, total: 8 },
      });
      expect(bobSecondEvent).toMatchObject({
        kind: 'event',
        event: 'vote.total',
        payload: { version: 'v2', count: 2, total: 8 },
      });
      expect(aliceSecondEvent).toMatchObject({
        kind: 'event',
        event: 'vote.total',
        payload: { version: 'v2', count: 2, total: 8 },
      });
      expect(bobSecondEvent.eventId).toEqual(aliceSecondEvent.eventId);
      expect(typeof bobSecondEvent.eventId).toBe('string');
      expect(portal.serverPids).toHaveLength(2);
      expect(portal.currentServerPid).toBe(portal.serverPids[1]);
      const snapshots = new Set<string>();
      for (let i = 0; i < 2; i += 1) {
        if (i === 1) {
          // Receiving a WebSocket frame does not mean the Server processed its
          // only credit. A lease renewal travels behind that credit on the
          // same ordered IPC channel, unlike a second OS signal.
          const rejoin = await join(alice, aliceFrames, 'alice-rejoin');
          expect(rejoin).toEqual({ ...aliceJoin, id: 'alice-rejoin' });
        }
        expect(portal.signalCurrentServer()).toBe(true);
        const a = await nextWithin(aliceFrames, 'A autonomous snapshot');
        const b = await nextWithin(bobFrames, 'B autonomous snapshot');
        expect(a).toEqual({
          kind: 'event',
          eventId: expect.stringMatching(/^work:.+#0$/),
          event: 'vote.snapshot',
          payload: { version: 'v2', count: 2, total: 8 },
        });
        expect(b).toEqual(a);
        snapshots.add(String(a.eventId));
      }
      expect(snapshots.size).toBe(2);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      alice?.close();
      bob?.close();
      await portal?.stop().catch((error: unknown) => {
        if (failure === undefined) throw error;
      });
      database.remove();
    }
  }, 120_000);
});
