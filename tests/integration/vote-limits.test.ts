import { expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';

import { read } from '@fokink/mud-core';
import type { ExecutorOutcome, WorkOutcome } from '@fokink/mud-core';
import { recordingLogger } from '@fokink/mud-test-support';

import { openVoteBackend } from '../../examples/vote/backend.ts';
import { VOTE_WORK_LIMITS, voteExtension } from '../../examples/vote/vote.ts';
import { requestOutcome } from '../../packages/core/src/server/request-runner.ts';
import { ServerStartup } from '../../packages/core/src/server/server-startup.ts';

test('vote signal shutdown reports both stop failures without leaking rejections', async () => {
  // Isolate signal handlers and the real entry point's process.exitCode.
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      '-e',
      `
      import { ConnectionLayer } from '@fokink/mud-core';
      import { WsTransport } from '@fokink/mud-connector-ws';
      Bun.serve = () => ({ port: 123, stop: async () => { throw new Error('first'); } });
      Object.defineProperty(WsTransport.prototype, 'port', { get: () => 456 });
      ConnectionLayer.prototype.start = async () => {
        setImmediate(() => process.emit('SIGTERM', 'SIGTERM'));
      };
      ConnectionLayer.prototype.stop = async () => { throw new Error('second'); };
      process.on('unhandledRejection', () => console.error('unhandled rejection'));
      await import(process.argv[1]);
    `,
      join(import.meta.dir, '../../examples/vote/portal.ts'),
    ],
    env: { VOTE_DATABASE_PATH: ':memory:' },
    stdout: 'ignore',
    stderr: 'pipe',
    timeout: 2000,
    killSignal: 'SIGKILL',
  });
  const [code, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  expect(stderr).toBe(
    'vote portal: control shutdown failed: first\nvote portal: layer shutdown failed: second\n',
  );
  expect(code).toBe(1);
});

const MAX = Number.MAX_SAFE_INTEGER;
const NOW = 1_800_000_000_000;
const voter = { kind: 'session', sessionId: 'anonymous:a' } as const;

async function startVote(resources: AsyncDisposableStack) {
  const clock = spyOn(Date, 'now').mockReturnValue(NOW);
  resources.defer(() => clock.mockRestore());
  const db = await openVoteBackend(':memory:');
  const { logger, lines } = recordingLogger();
  const vote = voteExtension('v1');
  const startup = new ServerStartup({
    logger,
    onFailure: () => undefined,
    options: {
      createBackend: () => db,
      extensions: [vote],
      allowWork: (extension) => extension === vote,
      ...VOTE_WORK_LIMITS,
      timeoutMs: 5000,
    },
  });
  resources.defer(() => startup.resources.close(5000));
  const { runtime } = await startup.run();
  const { execution, dispatcher } = runtime;
  // Invoke just this Server's registered callback, not every process listener.
  const before = new Set(process.listeners('SIGUSR2'));
  let pending: Promise<WorkOutcome> | undefined;
  runtime.triggers[0].start({
    stopping: execution.workStopping,
    run(handler, options) {
      pending = execution.runWork(vote.name, handler, options);
      return pending;
    },
  });
  const signal = process.listeners('SIGUSR2').find((fn) => !before.has(fn));
  if (!signal) throw new Error('missing vote snapshot trigger');
  let id = 0;
  return {
    clock,
    db,
    lines,
    join: (connectionId = 'a', sessionId?: string) =>
      requestOutcome(dispatcher, {
        method: 'vote.join',
        payload: null,
        connectionId,
        sessionId,
        attemptId: 1,
        requestId: String(++id),
      }),
    submit: (value: number) =>
      requestOutcome(dispatcher, {
        method: 'vote.submit',
        payload: { value },
        connectionId: 'a',
        sessionId: voter.sessionId,
        attemptId: 1,
        requestId: String(++id),
      }),
    snapshot(): Promise<WorkOutcome> {
      pending = undefined;
      signal('SIGUSR2');
      if (!pending) throw new Error('missing vote snapshot work');
      return pending;
    },
    totals: () =>
      db.transaction((tx) =>
        tx.read(
          read(
            'SELECT CAST(count AS TEXT) AS count, CAST(total AS TEXT) AS total FROM vote_totals',
          ),
        ),
      ),
  };
}

function refusal(code: string): ExecutorOutcome {
  return { ok: false, error: { code, message: expect.any(String) } };
}

test('total can reach MAX, refuses another unit, but still accepts zero', async () => {
  await using resources = new AsyncDisposableStack();
  const vote = await startVote(resources);
  expect((await vote.join()).ok).toBe(true);
  for (const count of [1, 2]) {
    const payload = { version: 'v1', count, total: MAX };
    expect(await vote.submit(count === 1 ? MAX : 0)).toEqual({
      ok: true,
      result: payload,
      events: [{ event: 'vote.total', targets: [voter], payload }],
    });
    expect(await vote.submit(1)).toEqual(refusal('VOTE_OVERFLOW'));
    expect(await vote.totals()).toEqual([
      { count: String(count), total: String(MAX) },
    ]);
    expect(await vote.snapshot()).toMatchObject({
      ok: true,
      events: [{ event: 'vote.snapshot', targets: [voter], payload }],
    });
  }
});

test('count can reach MAX and then refuses even zero; invalid input stays BAD_REQUEST', async () => {
  await using resources = new AsyncDisposableStack();
  const vote = await startVote(resources);
  await vote.db.transaction((tx) =>
    tx.execute('UPDATE vote_totals SET count = ?', [MAX - 1]),
  );
  expect((await vote.join()).ok).toBe(true);
  const payload = { version: 'v1', count: MAX, total: 3 };
  expect(await vote.submit(3)).toEqual({
    ok: true,
    result: payload,
    events: [{ event: 'vote.total', targets: [voter], payload }],
  });
  expect(await vote.submit(0)).toEqual(refusal('VOTE_OVERFLOW'));
  for (const bad of [-1, 0.5, MAX + 1]) {
    expect(await vote.submit(bad)).toEqual(refusal('BAD_REQUEST'));
  }
  expect(await vote.totals()).toEqual([{ count: String(MAX), total: '3' }]);
  expect(await vote.snapshot()).toMatchObject({
    ok: true,
    events: [{ event: 'vote.snapshot', targets: [voter], payload }],
  });
});

test.each([
  ['-1', '0'],
  ['0', '1.5'],
  ['9007199254740993', '0'],
  ['0', '9007199254740993'],
])(
  'invalid stored count=%s total=%s is diagnosed, never rounded, updated or announced',
  async (count, total) => {
    await using resources = new AsyncDisposableStack();
    const vote = await startVote(resources);
    expect((await vote.join()).ok).toBe(true);
    await vote.db.transaction((tx) =>
      tx.execute('UPDATE vote_totals SET count = ?, total = ?', [count, total]),
    );
    expect(await vote.submit(1)).toEqual(refusal('VOTE_INVALID_TOTALS'));
    expect(vote.lines).toContainEqual(
      expect.objectContaining({
        level: 'error',
        fields: expect.objectContaining({ code: 'VOTE_INVALID_TOTALS' }),
      }),
    );
    const snapshot = await vote.snapshot();
    expect(snapshot).toMatchObject({ ok: false, code: 'WORK_FAILED' });
    expect(snapshot).not.toHaveProperty('events');
    expect(await vote.totals()).toEqual([{ count, total }]);
  },
);

function joined(sessionId: string): ExecutorOutcome {
  return {
    ok: true,
    result: { sessionId },
    sessionChange: { type: 'bind', sessionId },
  };
}

test('4096 targets fit; the next join is refused, but renewal and admission after expiry succeed', async () => {
  await using resources = new AsyncDisposableStack();
  const vote = await startVote(resources);
  await vote.db.transaction((tx) =>
    tx.execute(
      `WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM ids WHERE n < 4095)
     INSERT INTO vote_subscribers (session_id, expires_at_ms) SELECT 'old:' || n, ? FROM ids`,
      [NOW + 60_000],
    ),
  );
  expect(await vote.join()).toEqual(joined(voter.sessionId));
  // A migrated row makes 4097 stored rows, but neither consumes a target
  // nor entitles its former subscriber to bypass admission as a renewal.
  await vote.db.transaction((tx) =>
    tx.execute(
      "INSERT INTO vote_subscribers (session_id) VALUES ('anonymous:b')",
    ),
  );
  const full = await vote.snapshot();
  if (!full.ok) throw new Error(full.reason);
  expect(full.events).toHaveLength(1);
  expect(full.events?.[0].targets).toHaveLength(4096);
  expect(full.events?.[0].targets).toContainEqual(voter);
  expect(await vote.join('b')).toEqual(refusal('VOTE_SUBSCRIPTION_FULL'));
  vote.clock.mockReturnValue(NOW + 20_000);
  expect(await vote.join('a', voter.sessionId)).toEqual(
    joined(voter.sessionId),
  );
  const renewed = await vote.snapshot();
  if (!renewed.ok) throw new Error(renewed.reason);
  expect(renewed.events).toEqual(full.events);

  vote.clock.mockReturnValue(NOW + 60_000);
  expect(await vote.snapshot()).toMatchObject({
    ok: true,
    events: [{ event: 'vote.snapshot', targets: [voter] }],
  });
  // The snapshot ignored expired rows without deleting them or renewing anyone.
  const subscribers = () =>
    vote.db.transaction((tx) =>
      tx.read(
        read(
          'SELECT count(*) AS count, max(expires_at_ms) AS latest FROM vote_subscribers',
        ),
      ),
    );
  expect(await subscribers()).toEqual([{ count: 4096, latest: NOW + 80_000 }]);
  expect(await vote.join('b')).toEqual(joined('anonymous:b'));
  expect(await subscribers()).toEqual([{ count: 2, latest: NOW + 120_000 }]);
  expect(await vote.snapshot()).toMatchObject({
    ok: true,
    events: [
      { targets: [voter, { kind: 'session', sessionId: 'anonymous:b' }] },
    ],
  });
});

test('expiry excludes both broadcasts, not a bound submission; rejoining restores snapshots', async () => {
  await using resources = new AsyncDisposableStack();
  const vote = await startVote(resources);
  expect(await vote.join()).toEqual(joined(voter.sessionId));
  vote.clock.mockReturnValue(NOW + 60_000);
  expect(await vote.snapshot()).toEqual({
    ok: true,
    workId: expect.any(String),
  });
  const payload = { version: 'v1', count: 1, total: 2 };
  expect(await vote.submit(2)).toEqual({ ok: true, result: payload });
  expect(
    await vote.db.transaction((tx) =>
      tx.read(read('SELECT * FROM vote_subscribers')),
    ),
  ).toEqual([]);
  expect(await vote.join('a', voter.sessionId)).toEqual(
    joined(voter.sessionId),
  );
  expect(await vote.snapshot()).toMatchObject({
    ok: true,
    events: [{ event: 'vote.snapshot', targets: [voter], payload }],
  });
});

test('reserves exactly one MiB of UTF-8 snapshot JSON including escaping and future total growth', async () => {
  await using resources = new AsyncDisposableStack();
  const vote = await startVote(resources);
  const limit = 1_048_576;
  const prefix = '旧订阅"\\';
  const payload = { version: 'v1', count: MAX, total: MAX };
  const bytes = Buffer.byteLength(
    JSON.stringify([
      {
        targets: [voter, { kind: 'session', sessionId: prefix }],
        event: 'vote.snapshot',
        payload,
      },
    ]),
  );
  const longId = prefix + 'x'.repeat(limit - bytes);
  await vote.db.transaction((tx) =>
    tx.execute(
      'INSERT INTO vote_subscribers (session_id, expires_at_ms) VALUES (?, ?)',
      [longId, NOW + 60_000],
    ),
  );
  // While both totals are still zero, one extra ASCII byte would fit only today.
  expect(await vote.join('aa')).toEqual(refusal('VOTE_SUBSCRIPTION_FULL'));
  expect(await vote.join()).toEqual(joined(voter.sessionId));
  expect(await vote.join('a', voter.sessionId)).toEqual(
    joined(voter.sessionId),
  );
  await vote.db.transaction((tx) =>
    tx.execute('UPDATE vote_totals SET count = ?, total = ?', [MAX, MAX]),
  );
  const snapshot = await vote.snapshot();
  if (!snapshot.ok) throw new Error(snapshot.reason);
  expect(snapshot.events?.[0].targets).toHaveLength(2);
  expect(snapshot.events?.[0].payload).toEqual(payload);
  expect(Buffer.byteLength(JSON.stringify(snapshot.events))).toBe(limit);
});
