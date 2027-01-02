import { describe, expect, test } from 'bun:test';

import { silentLogger } from '@fokink/mud-test-support';

import { SessionRouter } from '../../src/portal/session-router.ts';
import type { UnbindResult } from '../../src/portal/session-router.ts';

/**
 * `RoutingModel` mirrors the implementation's two-map design (session →
 * connection and connection → session). It is a regression oracle for that
 * implementation, not an independent spec oracle: a wrong design repeated in
 * both would still match. The barrier checks here and the hand-written
 * scenarios in `session-router.test.ts` are the independent assertions.
 */

const CONNECTIONS = ['c1', 'c2', 'c3', 'c4'] as const;
const SESSIONS = ['s1', 's2', 's3'] as const;

type Event =
  | { kind: 'bind'; connectionId: string; sessionId: string }
  | { kind: 'unbind'; connectionId: string; sessionId?: string }
  | { kind: 'release'; connectionId: string };

/** Deterministic PRNG; no dependency and no shared state between sequences. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(values: readonly T[], random: () => number): T {
  return values[Math.floor(random() * values.length)];
}

/** The routing table the implementation must match, written from the spec. */
class RoutingModel {
  private readonly routes = new Map<string, string>();
  private readonly heldBy = new Map<string, string>();

  bind(connectionId: string, sessionId: string): void {
    const previousConnectionId = this.routes.get(sessionId);
    if (previousConnectionId === connectionId) {
      return;
    }
    this.release(connectionId);
    if (previousConnectionId !== undefined) {
      this.heldBy.delete(previousConnectionId);
    }
    this.routes.set(sessionId, connectionId);
    this.heldBy.set(connectionId, sessionId);
  }

  release(connectionId: string): void {
    const sessionId = this.heldBy.get(connectionId);
    if (sessionId === undefined) {
      return;
    }
    this.heldBy.delete(connectionId);
    if (this.routes.get(sessionId) === connectionId) {
      this.routes.delete(sessionId);
    }
  }

  unbind(connectionId: string, sessionId?: string): UnbindResult {
    if (this.heldBy.has(connectionId)) {
      this.release(connectionId);
      return 'unbound';
    }
    if (sessionId !== undefined && this.routes.has(sessionId)) {
      return 'held-by-other';
    }
    return 'not-held';
  }

  sessionOf(connectionId: string): string | undefined {
    return this.heldBy.get(connectionId);
  }

  connectionOf(sessionId: string): string | undefined {
    return this.routes.get(sessionId);
  }
}

function createRouter(): SessionRouter {
  return new SessionRouter({
    logger: silentLogger(),
  });
}

function randomEvent(random: () => number): Event {
  const connectionId = pick(CONNECTIONS, random);
  const roll = random();
  if (roll < 0.45) {
    return { kind: 'bind', connectionId, sessionId: pick(SESSIONS, random) };
  }
  if (roll < 0.75) {
    return random() < 0.6
      ? { kind: 'unbind', connectionId, sessionId: pick(SESSIONS, random) }
      : { kind: 'unbind', connectionId };
  }
  return { kind: 'release', connectionId };
}

function describeEvent(event: Event): string {
  if (event.kind === 'bind') {
    return `bind ${event.connectionId} ${event.sessionId}`;
  }
  if (event.kind === 'unbind') {
    return `unbind ${event.connectionId} ${event.sessionId ?? '-'}`;
  }
  return `release ${event.connectionId}`;
}

function applyEvent(
  router: SessionRouter,
  model: RoutingModel,
  event: Event,
): void {
  switch (event.kind) {
    case 'bind':
      router.bind(event.connectionId, event.sessionId, Promise.resolve());
      model.bind(event.connectionId, event.sessionId);
      return;
    case 'unbind': {
      const expected = model.unbind(event.connectionId, event.sessionId);
      const actual = router.unbind(event.connectionId, event.sessionId);
      if (actual !== expected) {
        throw new Error(
          `unbind ${event.connectionId} ${event.sessionId ?? '-'} returned ${actual}, model expected ${expected}`,
        );
      }
      return;
    }
    case 'release':
      router.release(event.connectionId);
      model.release(event.connectionId);
  }
}

function assertMatches(router: SessionRouter, model: RoutingModel): void {
  for (const connectionId of CONNECTIONS) {
    const actual = router.sessionOf(connectionId);
    const expected = model.sessionOf(connectionId);
    if (actual !== expected) {
      throw new Error(
        `connection -> session mismatch for ${connectionId}: actual ${actual}, model ${expected}`,
      );
    }
  }
  for (const sessionId of SESSIONS) {
    const actual = router.connectionOf(sessionId);
    const expected = model.connectionOf(sessionId);
    if (actual !== expected) {
      throw new Error(
        `session -> connection mismatch for ${sessionId}: actual ${actual}, model ${expected}`,
      );
    }
  }
}

function assertInverse(
  name: string,
  routes: RoutingModel | SessionRouter,
): void {
  for (const connectionId of CONNECTIONS) {
    const sessionId = routes.sessionOf(connectionId);
    if (
      sessionId !== undefined &&
      routes.connectionOf(sessionId) !== connectionId
    ) {
      throw new Error(`${name} is not inverse around ${connectionId}`);
    }
  }
  for (const sessionId of SESSIONS) {
    const connectionId = routes.connectionOf(sessionId);
    if (
      connectionId !== undefined &&
      routes.sessionOf(connectionId) !== sessionId
    ) {
      throw new Error(`${name} is not inverse around ${sessionId}`);
    }
  }
}

function assertInvariants(router: SessionRouter, model: RoutingModel): void {
  assertInverse('router', router);
  assertInverse('model', model);

  // One holder per connection and one connection per Session.
  const heldSessions = CONNECTIONS.map((id) => router.sessionOf(id)).filter(
    (id): id is string => id !== undefined,
  );
  expect(new Set(heldSessions).size).toBe(heldSessions.length);
  const routedConnections = SESSIONS.map((id) =>
    router.connectionOf(id),
  ).filter((id): id is string => id !== undefined);
  expect(new Set(routedConnections).size).toBe(routedConnections.length);
}

function assertPendingCounts(
  router: SessionRouter,
  expected?: ReadonlyMap<string, number>,
): void {
  for (const sessionId of SESSIONS) {
    expect(router.pendingCount(sessionId), `barriers for ${sessionId}`).toBe(
      expected?.get(sessionId) ?? 0,
    );
  }
}

function failWithSequence(
  error: unknown,
  seed: number,
  events: readonly string[],
): never {
  const detail = error instanceof Error ? error.message : String(error);
  throw new Error(
    `SessionRouter model mismatch (seed=${seed})\nevents:\n${events.join('\n')}\n${detail}`,
    { cause: error },
  );
}

describe('SessionRouter model', () => {
  test('100 random bind/unbind/release sequences match the inverse maps', async () => {
    const completed = [];
    for (let sequence = 0; sequence < 100; sequence += 1) {
      const seed = Math.imul(sequence + 1, 0x9e3779b1) >>> 0;
      const random = mulberry32(seed);
      const router = createRouter();
      const model = new RoutingModel();
      const events: Event[] = [];
      const pending = new Map<string, number>();
      // Each bind adds a distinct terminal. Yielding here would clear it before the next event.
      try {
        for (let step = 0; step < 200; step += 1) {
          const event = randomEvent(random);
          events.push(event);
          applyEvent(router, model, event);
          assertMatches(router, model);
          assertInvariants(router, model);
          if (event.kind === 'bind') {
            const { sessionId } = event;
            pending.set(sessionId, (pending.get(sessionId) ?? 0) + 1);
          }
          assertPendingCounts(router, pending);
        }
      } catch (error) {
        failWithSequence(error, seed, events.map(describeEvent));
      }
      completed.push({ router, seed, events });
    }

    await Promise.resolve();
    for (const { router, seed, events } of completed) {
      try {
        assertPendingCounts(router);
      } catch (error) {
        failWithSequence(error, seed, events.map(describeEvent));
      }
    }

    // Replay separately so per-step cleanup cannot mask overlapping terminals.
    for (const { seed, events } of completed) {
      const replay = createRouter();
      const model = new RoutingModel();
      const trace: string[] = [];
      try {
        for (const event of events) {
          trace.push(describeEvent(event));
          applyEvent(replay, model, event);
          assertMatches(replay, model);
          assertInvariants(replay, model);
          await Promise.resolve();
          assertPendingCounts(replay);
        }
      } catch (error) {
        failWithSequence(error, seed, trace);
      }
    }
  });

  test('200 random route changes never drop an unfinished barrier', async () => {
    for (let sequence = 0; sequence < 200; sequence += 1) {
      const seed = Math.imul(sequence + 1, 0x85ebca6b) >>> 0;
      const random = mulberry32(seed);
      const router = createRouter();
      const model = new RoutingModel();
      const target = pick(CONNECTIONS, random);
      const sessionId = pick(SESSIONS, random);
      const events: string[] = [`start run ${target} ${sessionId}`];
      router.bind(target, sessionId, Promise.resolve());
      model.bind(target, sessionId);
      await Promise.resolve();
      await Promise.resolve();

      const runningBarrier = new Map([[sessionId, 1]]);
      const gate = Promise.withResolvers<void>();
      let startedSession: string | undefined;
      const running = router.run(
        target,
        new AbortController().signal,
        async (session) => {
          startedSession = session;
          await gate.promise;
        },
      );

      try {
        expect(startedSession).toBe(sessionId);
        assertPendingCounts(router, runningBarrier);
        for (let step = 0; step < 80; step += 1) {
          const event = randomEvent(random);
          events.push(describeEvent(event));
          applyEvent(router, model, event);
          await Promise.resolve();
          await Promise.resolve();
          assertMatches(router, model);
          assertInvariants(router, model);
          assertPendingCounts(router, runningBarrier);
        }
        gate.resolve();
        await running;
        await Promise.resolve();
        await Promise.resolve();
        // Finishing a request does not change the route.
        assertMatches(router, model);
        assertInvariants(router, model);
        assertPendingCounts(router);
      } catch (error) {
        gate.resolve();
        await running;
        failWithSequence(error, seed, events);
      }
    }
  });
});
