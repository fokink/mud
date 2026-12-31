import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { WsTransport } from 'mud-framework-connector-ws';
import {
  ConnectionLayer,
  IpcExecutor,
  spawnBunServer,
} from 'mud-framework-core';
import {
  openClient,
  parseJsonLine,
  recordingLogger,
  tempDatabase,
  withDeadline,
} from 'mud-framework-test-support';

import {
  cleanupPortalBudgetMs,
  startPortal,
  startPortalBudgetMs,
  stopBudgetMs,
} from './support/game-slice-harness.ts';
import {
  startVotePortal,
  VOTE_PORTAL_BUDGET_MS,
} from './support/no-room-vote.ts';
import {
  holdHandshake,
  realProcessTestTimeout,
  waitForFile,
} from './support/two-process-harness.ts';
import { frameReader } from './support/ws-frames.ts';

const TIMEOUT_MS = 10_000;

async function connect(resources: AsyncDisposableStack, url: string) {
  const socket = await openClient(url, { timeoutMs: TIMEOUT_MS });
  resources.defer(() => socket.close());
  const frames = frameReader(socket);
  // Never filter by id or kind: an extra response or a misrouted notification
  // must fail the next assertion, not disappear behind a matching frame.
  const next = (label: string) =>
    withDeadline(frames.next(), TIMEOUT_MS, label);
  return {
    socket,
    next,
    call(id: string, method: string, payload?: unknown) {
      socket.send(JSON.stringify({ id, method, payload }));
      return next(`${method} response`);
    },
  };
}

test(
  'independent room and vote Portals serve named players and anonymous voters concurrently',
  async () => {
    await using resources = new AsyncDisposableStack();
    const world = tempDatabase({ prefix: 'mud-neutral-world-' });
    const game = await startPortal(world.directory, {
      remove: () => world.remove(),
    });
    resources.defer(() => game.cleanup());
    const ballot = tempDatabase({ prefix: 'mud-neutral-ballot-' });
    resources.defer(() => ballot.remove());
    const vote = await startVotePortal(ballot.path);
    resources.defer(vote.stop);
    expect(new URL(game.url).port).not.toBe(new URL(vote.url).port);
    expect(game.process.pid).not.toBe(vote.child.pid);

    const player = await connect(resources, game.url);
    const voter = await connect(resources, vote.url);
    expect(
      await player.call('join', 'game.login', { name: 'alice' }),
    ).toMatchObject({
      id: 'join',
      ok: true,
      result: {
        sessionId: 'player:alice',
        room: { id: 'square', you: 'alice' },
      },
    });
    expect(
      await voter.call('early', 'vote.submit', { value: 99 }),
    ).toMatchObject({
      ok: false,
      error: { code: 'AUTH_REQUIRED' },
    });
    expect(await voter.call('join', 'vote.join')).toEqual({
      id: 'join',
      ok: true,
      result: { sessionId: expect.stringMatching(/^anonymous:.+$/) },
    });

    const [moved, submitted] = await Promise.all([
      player.call('action', 'game.move', { direction: 'north' }),
      voter.call('action', 'vote.submit', { value: 3 }),
    ]);
    expect(moved).toMatchObject({
      id: 'action',
      ok: true,
      result: { moved: true, room: { id: 'market' } },
    });
    const first = { version: 'v1', count: 1, total: 3 };
    expect(submitted).toEqual({ id: 'action', ok: true, result: first });
    expect(await voter.next('first total')).toEqual({
      kind: 'event',
      event: 'vote.total',
      eventId: expect.stringMatching(/:0$/),
      payload: first,
    });
    expect(await player.call('wrong', 'vote.join')).toMatchObject({
      ok: false,
      error: { code: 'UNKNOWN_METHOD' },
    });
    expect(await voter.call('wrong', 'game.look')).toMatchObject({
      ok: false,
      error: { code: 'UNKNOWN_METHOD' },
    });

    // No outstanding calls on either connection. Only the vote Server has
    // this trigger; the room game need not implement a clock or a vote phase.
    const votePid = vote.currentServerPid;
    if (!votePid) throw new Error('missing current vote Server pid');
    expect(game.serverPids).not.toContain(votePid);
    process.kill(votePid, 'SIGUSR2');
    expect(await voter.next('idle vote snapshot')).toEqual({
      kind: 'event',
      event: 'vote.snapshot',
      eventId: expect.stringMatching(/^work:.+#0$/),
      payload: first,
    });
    expect(
      await player.call('take', 'game.take', { item: 'bread' }),
    ).toMatchObject({
      ok: true,
      result: { item: { id: 'bread' }, alreadyOwned: false },
    });
    const second = { version: 'v1', count: 2, total: 8 };
    expect(await voter.call('again', 'vote.submit', { value: 5 })).toEqual({
      id: 'again',
      ok: true,
      result: second,
    });
    expect(await voter.next('second total')).toEqual({
      kind: 'event',
      event: 'vote.total',
      eventId: expect.stringMatching(/:0$/),
      payload: second,
    });
    await vote.stop();
    expect(await player.call('look', 'game.look')).toMatchObject({
      ok: true,
      result: { room: { id: 'market', you: 'alice' } },
    });
    expect(await player.call('items', 'game.inventory')).toMatchObject({
      ok: true,
      result: { items: [{ id: 'bread' }] },
    });
  },
  realProcessTestTimeout({
    waitsMs: [startPortalBudgetMs(), VOTE_PORTAL_BUDGET_MS, 15 * TIMEOUT_MS],
    cleanupMs: stopBudgetMs() + cleanupPortalBudgetMs(),
  }),
);

const postgres = process.env.MUD_TEST_POSTGRES_URL?.trim();
if ((process.env.CI === 'true' || process.env.CI === '1') && !postgres) {
  throw new Error('MUD_TEST_POSTGRES_URL is required in CI');
}

async function startSignalPortal(
  resources: AsyncDisposableStack,
  database: 'SQLite' | 'PostgreSQL',
  maxQueuedEventBytes?: number,
) {
  const trace = tempDatabase({ prefix: 'mud-neutral-signal-' });
  resources.defer(() => trace.remove());
  const entry = join(import.meta.dir, 'fixtures', 'type-neutral-server.ts');
  const { logger, lines } = recordingLogger();
  const spawn = () =>
    spawnBunServer({
      command: [process.execPath, 'run', entry, database, trace.path],
      logger,
    });
  // Hold only the first real credit, not a socket write: the default receiver
  // returns credit on bounded enqueue, before the client receives the frame.
  const first = holdHandshake(spawn, 'credit');
  const executor = new IpcExecutor({
    spawn: first.spawn,
    logger,
    timeoutMs: TIMEOUT_MS,
    maxPendingNotices: 1,
  });
  const transport = new WsTransport({ port: 0, hostname: '127.0.0.1', logger });
  const layer = new ConnectionLayer({
    transport,
    executor,
    logger,
    maxQueuedEventBytes,
  });
  resources.defer(() => layer.stop());
  await layer.start();
  const records = () =>
    readFileSync(trace.path, 'utf8')
      .trim()
      .split('\n')
      .map((line) => parseJsonLine(line, 'signal Server'));
  const startup = records();
  const pid = startup.find((m) => m.type === 'ready')?.pid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1)
    throw new Error('missing active Server pid');
  const grant = startup.find((m) => m.type === 'grant');
  expect(grant).toMatchObject({ generation: expect.any(Number), credits: 1 });
  const generation = grant?.generation;
  expect(startup.at(-1)).toEqual({ type: 'granted', generation });
  const url = `ws://127.0.0.1:${transport.port}/`;
  const target = await connect(resources, url);
  const other = await connect(resources, url);
  expect(await target.call('a', 'join', 'target')).toEqual({
    id: 'a',
    ok: true,
    result: 'target',
  });
  expect(await other.call('b', 'join', 'other')).toEqual({
    id: 'b',
    ok: true,
    result: 'other',
  });
  return {
    target,
    other,
    signal: () => process.kill(pid, 'SIGUSR2'),
    generation,
    records,
    lines,
    layer,
    release: first.release,
    trace: trace.path,
  };
}

for (const database of ['SQLite', 'PostgreSQL'] as const) {
  test.skipIf(database === 'PostgreSQL' && !postgres)(
    `${database}: idle SIGUSR2 commits before Session notification and drops only the batch without credit`,
    async () => {
      await using resources = new AsyncDisposableStack();
      const portal = await startSignalPortal(resources, database);
      const { target, other } = portal;

      // The trace is taken in one process, at the real transaction and IPC
      // boundaries. No request, result or attempt can hide between these marks.
      const idle = portal.records();
      expect(idle.slice(-6).map((m) => m.type)).toEqual([
        'request',
        'commit',
        'result',
        'request',
        'commit',
        'result',
      ]);
      portal.signal();
      const frame = await target.next('first committed signal');
      const release = await withDeadline(
        portal.release,
        TIMEOUT_MS,
        'first credit',
      );
      const first = portal.records().slice(idle.length);
      const workId = first[1]?.workId;
      expect(workId).toEqual(expect.stringMatching(/.+/));
      expect(first).toEqual([
        { type: 'commit' },
        {
          type: 'notice',
          workId,
          events: [
            {
              targets: [{ kind: 'session', sessionId: 'target' }],
              event: 'signal',
              payload: [{ id: 1 }],
            },
          ],
        },
      ]);
      expect(frame).toEqual({
        kind: 'event',
        event: 'signal',
        eventId: `work:${String(workId)}#0`,
        payload: [{ id: 1 }],
      });

      portal.signal();
      await waitForFile(
        portal.trace,
        TIMEOUT_MS,
        'out-of-credit diagnostic',
        (text) => text.includes('notice-no-credit'),
      );
      const second = portal.records().slice(idle.length + first.length);
      expect(second).toEqual([
        { type: 'commit' },
        {
          level: 'warn',
          time: expect.any(String),
          msg: expect.any(String),
          code: 'EVENTS_DROPPED',
          reason: 'notice-no-credit',
          extension: 'signals',
          workId: expect.stringMatching(/.+/),
          generation: portal.generation,
          count: 1,
          limit: 1,
        },
      ]);
      expect(second[1]?.workId).not.toBe(workId);

      // The probe travels behind the released credit on the ordered IPC link.
      // It also fences any stray frames on the non-target socket.
      release();
      expect(await other.call('read', 'probe')).toEqual({
        id: 'read',
        ok: true,
        result: { session: 'other', rows: [{ id: 1 }, { id: 2 }] },
      });
      expect(portal.records().filter((m) => m.type === 'credit')).toEqual([
        { type: 'credit', generation: portal.generation, workId },
      ]);
      portal.signal();
      const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
      const resumed = await target.next('new work after credit, not a retry');
      expect(resumed).toEqual({
        kind: 'event',
        event: 'signal',
        eventId: expect.stringMatching(/^work:.+#0$/),
        payload: rows,
      });
      expect(resumed.eventId).not.toBe(frame.eventId);
      expect(await target.call('final', 'probe')).toEqual({
        id: 'final',
        ok: true,
        result: { session: 'target', rows },
      });
      expect(await other.call('final-other', 'probe')).toEqual({
        id: 'final-other',
        ok: true,
        result: { session: 'other', rows },
      });
    },
    150_000,
  );
}

test('a work event over the Portal byte limit closes only its Session holder without undoing the commit', async () => {
  await using resources = new AsyncDisposableStack();
  const portal = await startSignalPortal(resources, 'SQLite', 1);
  const closed = new Promise<CloseEvent>((resolve) => {
    portal.target.socket.addEventListener('close', resolve, { once: true });
  });
  portal.signal();
  const close = await withDeadline(
    closed,
    TIMEOUT_MS,
    'over-budget event disconnect',
  );
  expect(close.code).toBe(1013);
  expect(close.reason).toBe('event-backlog');
  expect(portal.layer.health().eventBacklog.backlogDisconnects).toBe(1);
  expect(
    portal.lines.filter(
      (line) => line.fields.code === 'EVENT_BACKLOG_DISCONNECTED',
    ),
  ).toMatchObject([
    {
      level: 'warn',
      fields: {
        event: 'signal',
        eventId: expect.stringMatching(/^work:.+#0$/),
        buffer: 'session',
        sessionId: 'target',
        closeReason: 'event-backlog',
        maxQueuedEventBytes: 1,
      },
    },
  ]);
  const release = await withDeadline(
    portal.release,
    TIMEOUT_MS,
    'credit for the over-budget batch',
  );
  release();
  expect(await portal.other.call('after', 'probe')).toEqual({
    id: 'after',
    ok: true,
    result: { session: 'other', rows: [{ id: 1 }] },
  });
}, 120_000);
