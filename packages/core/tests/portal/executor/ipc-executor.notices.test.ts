import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';
import { advanceTimersByTime, rejectionOf } from '@fokink/mud-test-support';
import { IpcChannelClosedError } from '../../../src/ipc/channel.ts';
import {
  flushMicrotasks,
  flushUntil,
  harness,
  messagesOf,
  readyMessage,
  request,
  requestIds,
  serverAt,
  started,
  successMessage,
} from '../../support/ipc-executor.ts';
import { messagesTo } from '../../support/version-switch.ts';

function notice(workId: string) {
  return {
    type: 'notice',
    workId,
    events: [
      {
        targets: [{ kind: 'session', sessionId: 's' }],
        event: 'tick',
        payload: 1,
      },
    ],
  } as const;
}

describe('IpcExecutor notice ingress', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('requires a live receiver and positive safe window before spawn', async () => {
    for (const maxPendingNotices of [
      0,
      -1,
      1.1,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => harness({ maxPendingNotices })).toThrow(/maxPendingNotices/);
    }
    const h = harness();
    expect(
      (await rejectionOf(h.executor.start(h.receive, AbortSignal.abort())))
        .message,
    ).toContain('receiver');
    expect(h.servers).toHaveLength(0);
  });

  test('a rejected receiver leaves no stop listener that can revoke a retry', async () => {
    const h = harness({ readyOnActivate: true });
    const old = new AbortController();
    // @ts-expect-error Exercise a JavaScript caller passing an invalid receiver.
    const error = await rejectionOf(h.executor.start(null, old.signal));
    expect(error.message).toContain('receiver');
    expect(h.servers).toHaveLength(0);
    await h.executor.start(h.receive);
    const server = serverAt(h, 0);
    old.abort();
    server.send(notice('current'));
    expect(h.notices.map((batch) => batch.workId)).toEqual(['current']);
    expect(messagesTo(server)).toEqual([
      'hello',
      'activate',
      'grant',
      'credit',
    ]);
    await h.executor.close();
  });

  test.each(['ready', 'granted'] as const)(
    'an earlier abort listener cannot complete startup with %s or release a request',
    async (phase) => {
      const h = harness({ confirmGrant: phase === 'ready' });
      const stopping = new AbortController();
      stopping.signal.addEventListener('abort', () => {
        const server = serverAt(h, 0);
        if (phase === 'ready') server.send(readyMessage());
        else server.send({ type: 'granted', generation: 1 });
        server.send(notice('interrupted'));
      });
      const start = h.executor.start(h.receive, stopping.signal);
      const server = serverAt(h, 0);
      const result = h.executor.execute(request());
      if (phase === 'granted') server.send(readyMessage());
      stopping.abort();
      const [startup] = await Promise.allSettled([start]);
      expect({
        startup: startup?.status,
        ready: h.executor.health().ready,
        messages: messagesTo(server),
        notices: h.notices,
      }).toEqual({
        startup: 'rejected',
        ready: false,
        messages:
          phase === 'ready'
            ? ['hello', 'activate', 'shutdown']
            : ['hello', 'activate', 'grant', 'revoke', 'shutdown'],
        notices: [],
      });
      expect(await result).toMatchObject({
        ok: false,
        error: { code: 'FRAMEWORK_SHUTDOWN' },
      });
      await h.executor.close();
    },
  );

  test('an earlier abort listener cannot deliver a notice on a serving generation', async () => {
    const h = harness({ readyOnActivate: true });
    const stopping = new AbortController();
    stopping.signal.addEventListener('abort', () =>
      serverAt(h, 0).send(notice('late')),
    );
    await h.executor.start(h.receive, stopping.signal);
    stopping.abort();
    expect(h.notices).toEqual([]);
    expect(
      h.logs().filter((line) => line.code === 'EVENTS_DROPPED'),
    ).toMatchObject([
      { workId: 'late', reason: 'shutdown', count: 1, generation: 1 },
    ]);
    expect(messagesTo(serverAt(h, 0))).toEqual([
      'hello',
      'activate',
      'grant',
      'credit',
      'revoke',
    ]);
    await h.executor.close();
  });

  test('abort after synchronous acknowledgement but before start returns rejects startup', async () => {
    const h = harness({ readyOnActivate: true });
    const stopping = new AbortController();
    const start = h.executor.start(h.receive, stopping.signal);
    stopping.abort();
    await rejectionOf(start);
    expect(h.executor.health().ready).toBe(false);
    await h.executor.close();
  });

  test('an earlier listener cannot suppress revocation when the receiver stops', async () => {
    const h = harness({ readyOnActivate: true });
    const stopping = new AbortController();
    stopping.signal.addEventListener('abort', (event) =>
      event.stopImmediatePropagation(),
    );
    await h.executor.start(h.receive, stopping.signal);
    const server = serverAt(h, 0);
    stopping.abort();
    server.send(notice('late'));
    expect(h.notices).toEqual([]);
    expect(messagesTo(server)).toEqual([
      'hello',
      'activate',
      'grant',
      'revoke',
      'credit',
    ]);
    await h.executor.close();
  });

  test('ready alone grants no delivery; requires acknowledgement on the selected channel in each generation', async () => {
    const h = harness({ confirmGrant: false, maxPendingNotices: 2 });
    const start = h.executor.start(h.receive);
    const first = serverAt(h, 0);
    const result = h.executor.execute(request());
    first.send({ type: 'granted', generation: 1 });
    first.send(readyMessage());
    first.send(readyMessage());
    first.send(notice('before'));
    first.send({ type: 'granted', generation: 2 });
    first.send(successMessage('req-1', 1, 'unselected'));
    expect(messagesOf(first)).toEqual([
      { type: 'hello' },
      { type: 'activate' },
      { type: 'grant', generation: 1, credits: 2 },
    ]);
    expect(h.executor.health().ready).toBe(false);
    expect(h.notices).toEqual([]);
    first.send({ type: 'granted', generation: 1 });
    await start;
    expect(requestIds(first)).toEqual(['req-1']);
    first.crash();
    await advanceTimersByTime(1);
    const second = serverAt(h, 1);
    second.send(readyMessage());
    second.send(notice('before-recovery'));
    expect(requestIds(second)).toEqual([]);
    expect(messagesOf(second).at(-1)).toEqual({
      type: 'grant',
      generation: 2,
      credits: 2,
    });
    first.send({ type: 'granted', generation: 2 });
    expect(h.executor.health().ready).toBe(false);
    second.send({ type: 'granted', generation: 2 });
    second.send(notice('selected'));
    first.sendRaw({ ...notice('retired'), generation: 2 });
    second.send(successMessage('req-1', 1, 'confirmed'));
    expect(await result).toEqual({ ok: true, result: 'confirmed' });
    expect(h.notices).toEqual([
      { workId: 'selected', events: notice('selected').events },
    ]);
    expect(messagesOf(second).at(-1)).toEqual({
      type: 'credit',
      generation: 2,
      workId: 'selected',
    });
    await h.executor.close();
  });

  test('drain accepts old notices and matching results, then seals on closed before observing exit', async () => {
    const h = harness({
      autoClose: false,
      timeoutMs: 10000,
      startTimeoutMs: 1000,
    });
    const old = await started(h);
    const sent = h.executor.execute(request());
    const switched = h.executor.switchTo({
      spawn: () => h.makeServer({ autoCloseOnShutdown: true }),
    });
    const next = serverAt(h, 1);
    await flushUntil(() => messagesTo(old).includes('shutdown'));
    next.send(readyMessage());
    next.send(notice('unselected'));
    old.send(notice('draining'));
    old.send({
      type: 'result',
      requestId: 'req-1',
      attemptId: 1,
      ok: true,
      result: 'drained',
      events: notice('r').events,
    });
    expect(await sent).toMatchObject({
      ok: true,
      result: 'drained',
      events: notice('r').events,
    });
    old.send({ type: 'closed', reason: 'shutdown' });
    old.send(notice('after-closed'));
    await flushMicrotasks();
    expect(messagesTo(next)).toEqual(['hello']);
    expect(h.notices.map((batch) => batch.workId)).toEqual(['draining']);
    old.crash(0);
    await flushUntil(() => messagesTo(next).includes('activate'));
    next.send(readyMessage());
    expect(messagesTo(next)).toEqual(['hello', 'activate']);
    next.send(notice('ready-not-selected'));
    await switched;
    expect(messagesTo(next)).toEqual(['hello', 'activate', 'grant']);
    next.send(notice('current'));
    expect(h.notices.map((batch) => batch.workId)).toEqual([
      'draining',
      'current',
    ]);
    expect(
      h
        .logs()
        .filter((line) => line.reason === 'notice-not-permitted')
        .map((line) => line.workId),
    ).toEqual(['unselected', 'after-closed', 'ready-not-selected']);
    await h.executor.close();
  });

  test('an unobserved writer exit blocks both activation and permission', async () => {
    const h = harness({
      exitOnShutdown: false,
      killExits: false,
      timeoutMs: 10000,
    });
    const old = await started(h);
    const failure = rejectionOf(
      h.executor.switchTo({
        spawn: () => h.makeServer({ readyOnActivate: true, killExits: true }),
      }),
    );
    await flushUntil(() => messagesTo(old).includes('shutdown'));
    old.send(notice('too-late'));
    old.unobservableExit();
    expect((await failure).message).toContain('did not exit');
    await flushMicrotasks();
    expect(h.executor.health()).toEqual({ state: 'blocked', ready: false });
    expect(messagesTo(serverAt(h, 1))).toEqual(['hello']);
    expect(h.notices).toEqual([]);
    expect(h.servers).toHaveLength(2);
    expect((await rejectionOf(h.executor.close())).message).toContain(
      'could not confirm',
    );
  });

  test.each(['success', 'throw'])(
    'holds a synchronous notice behind grant send (%s), bounded by the window',
    async (mode) => {
      const h = harness({ maxPendingNotices: 1 });
      await started(h);
      let deliveredDuringSend = false;
      const switching = h.executor.switchTo({
        spawn: () => {
          const handle = h.makeServer({ readyOnActivate: true });
          const candidate = serverAt(h, 1);
          const send = handle.channel.send.bind(handle.channel);
          handle.channel.send = (message) => {
            send(message);
            if (message.type !== 'grant') return;
            candidate.send(notice('first'));
            candidate.send(notice('overflow'));
            deliveredDuringSend =
              h.notices.length > 0 || messagesTo(candidate).includes('credit');
            if (mode === 'throw') throw new Error('uncertain grant');
          };
          return handle;
        },
      });
      const next = serverAt(h, 1);
      if (mode === 'throw') {
        await rejectionOf(switching);
        expect(h.notices).toEqual([]);
        expect(messagesTo(next)).not.toContain('credit');
        expect(h.logs()).toContainEqual(
          expect.objectContaining({
            code: 'EVENTS_DROPPED',
            reason: 'notice-not-permitted',
            workId: 'first',
          }),
        );
      } else {
        await switching;
        expect(h.notices.map((batch) => batch.workId)).toEqual(['first']);
        expect(messagesOf(next).filter((m) => m.type === 'credit')).toEqual([
          { type: 'credit', generation: 2, workId: 'first' },
        ]);
      }
      expect(deliveredDuringSend).toBe(false);
      await h.executor.close();
    },
  );

  test('malformed work with another id cannot gain credit while the window is full', async () => {
    const h = harness({ readyOnActivate: true, maxPendingNotices: 1 });
    const release = Promise.withResolvers<void>();
    await h.executor.start(() => release.promise);
    const server = serverAt(h, 0);
    server.send(notice('held'));
    server.sendRaw({ type: 'notice', workId: 'overflow', events: [] });
    expect(messagesTo(server)).not.toContain('credit');
    release.resolve();
    await flushMicrotasks();
    expect(messagesOf(server).filter((m) => m.type === 'credit')).toEqual([
      { type: 'credit', generation: 1, workId: 'held' },
    ]);
    await h.executor.close();
  });

  test('a grant send throwing after acknowledgement cannot release requests and retries only after exit', async () => {
    const h = harness({ killExits: false, startTimeoutMs: 10000 });
    const start = h.executor.start(h.receive);
    const result = h.executor.execute(request());
    const first = serverAt(h, 0);
    const send = first.handle.channel.send.bind(first.handle.channel);
    first.handle.channel.send = (message) => {
      send(message);
      if (message.type === 'grant') throw new Error('uncertain');
    };
    first.send(readyMessage());
    await advanceTimersByTime(1);
    expect(h.executor.health().ready).toBe(false);
    expect(h.servers).toHaveLength(1);
    expect(first.killCount).toBe(1);
    expect(requestIds(first)).toEqual([]);
    first.crash();
    await advanceTimersByTime(1);
    const second = serverAt(h, 1);
    second.send(readyMessage());
    await start;
    second.send(successMessage('req-1', 1, 'ok'));
    expect(await result).toEqual({ ok: true, result: 'ok' });
    expect(
      h.logs().some((line) => line.reason === 'grant failed: uncertain'),
    ).toBe(true);
    await h.executor.close();
  });

  test('missing confirmation is bounded on first start and after promotion', async () => {
    const h = harness({
      confirmGrant: false,
      startTimeoutMs: 25,
      readyOnActivate: true,
    });
    const initial = rejectionOf(h.executor.start(h.receive));
    await advanceTimersByTime(26);
    expect((await initial).message).toContain('failed to start');
    expect(h.executor.health().ready).toBe(false);
    await h.executor.close();

    const s = harness({ startTimeoutMs: 25 });
    await started(s);
    let confirmed = false;
    const failure = rejectionOf(
      s.executor.switchTo({
        spawn: () =>
          s.makeServer({
            readyOnActivate: true,
            confirmGrant: confirmed,
            killExits: false,
          }),
      }),
    );
    await flushUntil(() => messagesTo(serverAt(s, 1)).includes('grant'));
    expect(s.executor.health().ready).toBe(false);
    confirmed = true;
    await advanceTimersByTime(26);
    const promoted = serverAt(s, 1);
    expect(promoted.killCount).toBe(1);
    expect(() => promoted.send({ type: 'granted', generation: 2 })).toThrow(
      IpcChannelClosedError,
    );
    await advanceTimersByTime(1);
    expect(s.servers).toHaveLength(2);
    promoted.crash();
    expect(await failure).toMatchObject({
      details: { promoted: true, rolledBack: false },
    });
    await advanceTimersByTime(1);
    expect(messagesOf(serverAt(s, 2)).at(-1)).toMatchObject({
      type: 'grant',
      generation: 3,
    });
    expect(s.executor.health().ready).toBe(true);
    await s.executor.close();
  });

  test('closing an initialized writer still revokes and drains a grant awaiting acknowledgement', async () => {
    const h = harness({ readyOnActivate: true, confirmGrant: false });
    const start = rejectionOf(h.executor.start(h.receive));
    const server = serverAt(h, 0);
    const closing = h.executor.close();
    server.send({ type: 'granted', generation: 1 });
    server.send(notice('late'));
    await closing;
    expect((await start).message).toContain('closed');
    expect(messagesTo(server)).toEqual([
      'hello',
      'activate',
      'grant',
      'revoke',
      'shutdown',
    ]);
    expect(server.killCount).toBe(0);
    expect(h.notices).toEqual([]);
  });

  test('a failed revoke disconnects the writer and never restarts after stop', async () => {
    const h = harness({ readyOnActivate: true, killExits: false });
    const stopping = new AbortController();
    await h.executor.start(h.receive, stopping.signal);
    const server = serverAt(h, 0);
    const channel = server.handle.channel;
    const send = channel.send.bind(channel);
    channel.send = (message) => {
      if (message.type === 'revoke') throw new Error('revoke lost');
      send(message);
    };
    stopping.abort();
    expect(server.killCount).toBe(1);
    expect(() => server.send(notice('late'))).toThrow(IpcChannelClosedError);
    server.crash();
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(1);
    expect(h.executor.health()).toEqual({ state: 'closed', ready: false });
    await h.executor.close();
  });

  test('returning a credit on a broken channel waits for its writer to exit before a new grant', async () => {
    const h = harness({ killExits: false, maxPendingNotices: 1 });
    const first = await started(h);
    const channel = first.handle.channel;
    const send = channel.send.bind(channel);
    channel.send = (message) => {
      if (message.type === 'credit') throw new Error('credit lost');
      send(message);
    };
    // Even a failed disconnect must not suppress kill, allow late notices or
    // release the exit barrier. The Server suite covers a working disconnect.
    let closes = 0;
    channel.close = () => {
      closes++;
      throw new Error('cannot disconnect');
    };
    first.send(notice('committed'));
    expect(closes).toBe(1);
    expect(first.killCount).toBe(1);
    first.send(notice('late'));
    await advanceTimersByTime(1);
    expect(h.notices.map((batch) => batch.workId)).toEqual(['committed']);
    expect(h.servers).toHaveLength(1);
    expect(h.executor.health().ready).toBe(false);
    first.crash();
    await advanceTimersByTime(1);
    const second = serverAt(h, 1);
    second.send(readyMessage());
    expect(messagesOf(second).at(-1)).toEqual({
      type: 'grant',
      generation: 2,
      credits: 1,
    });
    second.send(notice('current'));
    expect(messagesOf(second).at(-1)).toEqual({
      type: 'credit',
      generation: 2,
      workId: 'current',
    });
    await h.executor.close();
  });

  test('a malformed list returns the identifiable charge, but cannot free a live batch twice', async () => {
    const h = harness({ maxPendingNotices: 1, readyOnActivate: true });
    const release = Promise.withResolvers<void>();
    await h.executor.start((batch) => {
      h.receive(batch);
      return release.promise;
    });
    const server = serverAt(h, 0);
    server.sendRaw({ type: 'notice', workId: 'rejected', events: [] });
    server.sendRaw({
      type: 'notice',
      workId: 'unreadable',
      get events() {
        throw new Error('cannot read event list');
      },
    });
    server.send(notice('held'));
    server.sendRaw({ type: 'notice', workId: 'held', events: [] });
    expect(messagesOf(server).filter((m) => m.type === 'credit')).toEqual([
      { type: 'credit', generation: 1, workId: 'rejected' },
      { type: 'credit', generation: 1, workId: 'unreadable' },
    ]);
    expect(h.notices.map((batch) => batch.workId)).toEqual(['held']);
    expect(
      h.logs().filter((line) => line.msg === 'ipc message rejected'),
    ).toHaveLength(3);
    release.resolve();
    await flushMicrotasks();
    expect(messagesOf(server).at(-1)).toEqual({
      type: 'credit',
      generation: 1,
      workId: 'held',
    });
    await h.executor.close();
  });

  test('a malformed duplicate cannot return a pending credit while the window has room', async () => {
    const h = harness({ maxPendingNotices: 2, readyOnActivate: true });
    const release = Promise.withResolvers<void>();
    try {
      await h.executor.start(() => release.promise);
      const server = serverAt(h, 0);
      const credits = () =>
        messagesOf(server).filter((m) => m.type === 'credit');

      server.send(notice('held'));
      server.sendRaw({ type: 'notice', workId: 'held', events: [] });
      // A different id can still be credited: the window itself is not full.
      server.sendRaw({ type: 'notice', workId: 'other', events: [] });
      expect(
        h.logs().filter((line) => line.msg === 'ipc message rejected'),
      ).toHaveLength(2);
      expect(credits()).toEqual([
        { type: 'credit', generation: 1, workId: 'other' },
      ]);

      release.resolve();
      await flushMicrotasks();
      expect(credits()).toEqual([
        { type: 'credit', generation: 1, workId: 'other' },
        { type: 'credit', generation: 1, workId: 'held' },
      ]);
    } finally {
      release.resolve();
      await h.executor.close();
    }
  });

  test('a recovery grant timeout retires only that generation before retrying', async () => {
    const h = harness({
      startTimeoutMs: 50,
      restartBackoffMs: 5,
      confirmGrant: false,
    });
    const start = h.executor.start(h.receive);
    const first = serverAt(h, 0);
    first.send(readyMessage());
    first.send({ type: 'granted', generation: 1 });
    await start;
    first.crash();
    await advanceTimersByTime(1);
    const stuck = serverAt(h, 1);
    stuck.send(readyMessage());
    const result = h.executor.execute(request());
    await advanceTimersByTime(51);
    expect(stuck.killCount).toBe(1);
    expect(() => stuck.send({ type: 'granted', generation: 2 })).toThrow(
      IpcChannelClosedError,
    );
    expect(h.executor.health().ready).toBe(false);
    await advanceTimersByTime(10);
    const third = serverAt(h, 2);
    third.send(readyMessage());
    third.send({ type: 'granted', generation: 3 });
    expect(requestIds(third)).toEqual(['req-1']);
    third.send(successMessage('req-1', 1, 'ok'));
    expect(await result).toEqual({ ok: true, result: 'ok' });
    await h.executor.close();
  });

  test('close takes over between candidate readiness and selection without granting the candidate', async () => {
    const h = harness();
    await started(h);
    const failure = rejectionOf(
      h.executor.switchTo({ spawn: () => h.makeServer() }),
    );
    const candidate = serverAt(h, 1);
    await flushUntil(() => messagesTo(candidate).includes('activate'));
    candidate.send(readyMessage());
    const closing = h.executor.close();
    expect(await failure).toMatchObject({
      details: { closeAborted: true, promoted: false },
    });
    await closing;
    expect(messagesTo(candidate)).toEqual(['hello', 'activate']);
    expect(h.servers).toHaveLength(2);
  });

  test('credits follow processing or discard, not receipt; a pending return cannot credit the next generation', async () => {
    const h = harness({ maxPendingNotices: 1, readyOnActivate: true });
    const blocked = Promise.withResolvers<void>();
    await h.executor.start(async (batch) => {
      h.receive(batch);
      if (batch.workId === 'bad') throw new Error('receiver refused');
      if (batch.workId === 'slow') await blocked.promise;
    });
    const old = serverAt(h, 0);
    old.send(notice('bad'));
    await flushMicrotasks();
    expect(messagesOf(old).at(-1)).toEqual({
      type: 'credit',
      workId: 'bad',
      generation: 1,
    });
    old.send(notice('slow'));
    old.send(notice('overflow'));
    expect(messagesTo(old).filter((type) => type === 'credit')).toHaveLength(1);
    await h.executor.switchTo({ spawn: () => h.makeServer() });
    const second = serverAt(h, 1);
    blocked.resolve();
    await flushMicrotasks();
    expect(messagesTo(second)).toEqual(['hello', 'activate', 'grant']);
    second.send(notice('new'));
    await flushMicrotasks();
    expect(messagesOf(second).at(-1)).toEqual({
      type: 'credit',
      generation: 2,
      workId: 'new',
    });
    expect(h.notices.map((batch) => batch.workId)).toEqual([
      'bad',
      'slow',
      'new',
    ]);
    expect(
      h.logs().filter((line) => line.code === 'EVENTS_DROPPED'),
    ).toMatchObject([
      { generation: 1, reason: 'notice-receiver-failed', workId: 'bad' },
      { generation: 1, reason: 'notice-no-credit', workId: 'overflow' },
    ]);
    await h.executor.close();
  });
});
