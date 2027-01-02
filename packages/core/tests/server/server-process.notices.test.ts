import { describe, expect, test } from 'bun:test';
import { nextTurn, rejectionOf, silentLogger } from '@fokink/mud-test-support';
import { IpcExecutor } from '../../src/index.ts';
import type { Extension, WorkSource } from '../../src/index.ts';
import {
  activate,
  activationHarness,
  hello,
  linkedServer,
  types,
} from '../support/server-process.activation.ts';
import type { ActivationHarnessOptions } from '../support/server-process.activation.ts';
import {
  received,
  requestMessage,
  results,
} from '../support/server-process.ts';

const grant = { type: 'grant', generation: 4, credits: 1 } as const;
function candidate(options: ActivationHarnessOptions = {}) {
  const stages: string[] = [];
  const issued = Promise.withResolvers<WorkSource>();
  const tick: Extension = {
    name: 'clock',
    register(registrar, context) {
      stages.push('register');
      expect(context).not.toHaveProperty('run');
      expect(registrar).not.toHaveProperty('run');
      registrar.register(
        'echo',
        (ctx) => Promise.resolve({ work: 'workId' in ctx, run: 'run' in ctx }),
        { access: 'public' },
      );
      context.onDispose(() => {
        stages.push('dispose');
      });
    },
    startWork(source) {
      stages.push('start');
      issued.resolve(source);
      source.stopping.addEventListener('abort', () => stages.push('stop'));
    },
  };
  const h = activationHarness({
    extensions: [tick],
    allowWork: (extension) => extension === tick,
    ...options,
  });
  hello(h);
  return { ...h, stages, source: issued.promise };
}

async function running(options?: ActivationHarnessOptions) {
  const h = candidate(options);
  activate(h);
  await nextTurn();
  h.portal.send(grant);
  const { run } = await h.source;
  return { ...h, run };
}

describe('Server notice permission', () => {
  test('prepared opens nothing, ready installs no triggers, and grant is single-use and revocable', async () => {
    const h = candidate();
    h.portal.send(grant);
    await nextTurn();
    expect(types(h)).toEqual(['prepared']);
    expect(h.created()).toBe(0);
    expect(h.stages).toEqual([]);
    activate(h);
    await nextTurn();
    expect(types(h)).toEqual(['prepared', 'ready']);
    expect(h.stages).toEqual(['register']);
    h.portal.send(grant);
    h.portal.send(grant);
    const source = await h.source;
    expect(types(h)).toEqual(['prepared', 'ready', 'granted']);
    h.portal.send({ type: 'revoke', generation: 5 });
    expect(source.stopping.aborted).toBe(false);
    h.portal.send({ type: 'revoke', generation: 4 });
    h.portal.send(grant);
    expect(
      await source.run(() => {
        throw new Error('should not run');
      }),
    ).toMatchObject({ ok: false, code: 'WORK_STOPPED' });
    h.portal.send(requestMessage({ payload: { type: 'grant', workId: 'w' } }));
    await nextTurn();
    expect(results(h.messages)).toMatchObject([
      { ok: true, result: { work: false, run: false } },
    ]);
    h.portal.send({ type: 'shutdown', timeoutMs: 1000 });
    await h.done;
    expect(h.stages).toEqual(['register', 'start', 'stop', 'dispose']);
  });

  test('only matching credits release the bounded window; failures, cancellations and empty commits publish nothing', async () => {
    const h = await running();
    try {
      const emit = () => h.run((ctx) => ctx.emitToSession('s', 'tick', null));
      const cancelled = new AbortController();
      const failed = await h.run((ctx) => {
        ctx.emitToSession('s', 'rollback', null);
        throw new Error('rollback');
      });
      const suppressed = await h.run(
        (ctx) => {
          ctx.emitToSession('s', 'suppressed', null);
          cancelled.abort();
        },
        { signal: cancelled.signal },
      );
      expect(failed).toMatchObject({ ok: false, code: 'WORK_FAILED' });
      expect(suppressed).toMatchObject({ ok: false, code: 'WORK_CANCELLED' });
      expect(await h.run(() => undefined)).toEqual({
        ok: true,
        workId: expect.any(String),
      });
      expect(types(h)).toEqual(['prepared', 'ready', 'granted']);
      const first = await emit();
      const credit = {
        type: 'credit',
        generation: 4,
        workId: first.workId,
      } as const;
      h.portal.send({ ...credit, generation: 3 });
      h.portal.send({ ...credit, workId: 'unknown' });
      h.portal.send({ ...grant, credits: 200 });
      expect(await emit()).toMatchObject({ ok: true });
      h.portal.send(credit);
      const second = await emit();
      h.portal.send(credit);
      expect(await emit()).toMatchObject({ ok: true });
      expect(
        received(h.messages)
          .filter((m) => m.type === 'notice')
          .map((m) => m.workId),
      ).toEqual([first.workId, second.workId]);
      expect(
        h.logs().filter((line) => line.reason === 'notice-no-credit'),
      ).toMatchObject([
        { level: 'warn', code: 'EVENTS_DROPPED', count: 1, limit: 1 },
        { level: 'warn', code: 'EVENTS_DROPPED', count: 1, limit: 1 },
      ]);
    } finally {
      await h.stop();
    }
  });

  test.each(['grant', 'credit', 'revoke'] as const)(
    'a failed %s stops a retained work source even when kill does not confirm exit',
    async (control) => {
      const issued = Promise.withResolvers<WorkSource>();
      const h = activationHarness({
        extensions: [
          {
            name: 'clock',
            register() {},
            startWork(source) {
              issued.resolve(source);
            },
          },
        ],
        allowWork: () => true,
      });
      const disconnected = rejectionOf(h.done);
      const server = linkedServer(h.portal);
      const send = server.channel.send.bind(server.channel);
      server.channel.send = (message) => {
        if (message.type !== control) return send(message);
        // grant may already have installed triggers; revoke may never arrive.
        if (control !== 'revoke') send(message);
        throw new Error('uncertain delivery');
      };
      const executor = new IpcExecutor({
        spawn: () => ({ ...server, kill() {} }),
        timeoutMs: 1000,
        startTimeoutMs: 50,
        logger: silentLogger(),
      });
      const stopping = new AbortController();
      try {
        const start = executor.start(() => {}, stopping.signal);
        const source = await issued.promise;
        if (control === 'grant') {
          expect((await rejectionOf(start)).message).toContain(
            'failed to start',
          );
        } else {
          await start;
          if (control === 'revoke') stopping.abort();
          else
            expect(
              await source.run((ctx) => ctx.emitToSession('s', 'tick', null)),
            ).toMatchObject({ ok: true });
        }
        expect(executor.health().ready).toBe(false);
        if (control === 'grant')
          expect(executor.health().state).toBe('blocked');
        const late = await source.run((ctx) =>
          ctx.storage.execute('INSERT INTO ticks VALUES (1)'),
        );
        expect({ aborted: source.stopping.aborted, late }).toMatchObject({
          aborted: true,
          late: { ok: false, code: 'WORK_STOPPED' },
        });
        expect(await disconnected).toMatchObject({
          code: 'IPC_CHANNEL_CLOSED',
        });
      } finally {
        await h.stop();
        server.kill();
        await executor.close();
      }
    },
  );

  test('a full notice window neither blocks request events nor borrows a credit from their result', async () => {
    const issued = Promise.withResolvers<WorkSource>();
    const extension: Extension = {
      name: 'both',
      register(registrar) {
        registrar.register(
          'echo',
          (ctx) => {
            ctx.emitToSession('s', 'reply', null);
            return Promise.resolve('ok');
          },
          { access: 'public' },
        );
      },
      startWork(source) {
        issued.resolve(source);
      },
    };
    const h = activationHarness({
      extensions: [extension],
      allowWork: (owner) => owner === extension,
    });
    const executor = new IpcExecutor({
      spawn: () => linkedServer(h.portal),
      timeoutMs: 1000,
      maxPendingNotices: 1,
      logger: silentLogger(),
    });
    const processing = Promise.withResolvers<void>();
    const receivedIds: string[] = [];
    try {
      await executor.start(({ workId }) => {
        receivedIds.push(workId);
        return processing.promise;
      });
      const { run } = await issued.promise;
      const emit = () => run((ctx) => ctx.emitToSession('s', 'tick', null));
      const first = await emit();
      expect(receivedIds).toEqual([first.workId]);
      // Deliberately reuse the identifier: a result cannot settle the notice.
      const result = await executor.execute({
        requestId: first.workId,
        connectionId: 'c',
        method: 'echo',
        payload: null,
      });
      expect(result).toEqual({
        ok: true,
        result: 'ok',
        events: [
          {
            event: 'reply',
            payload: null,
            targets: [{ kind: 'session', sessionId: 's' }],
          },
        ],
      });
      const dropped = await emit();
      expect(dropped.ok).toBe(true);
      expect(
        h.logs().filter((line) => line.code === 'EVENTS_DROPPED'),
      ).toMatchObject([{ workId: dropped.workId, reason: 'notice-no-credit' }]);
      processing.resolve();
      await nextTurn();
      const next = await emit();
      expect(receivedIds).toEqual([first.workId, next.workId]);
    } finally {
      processing.resolve();
      await executor.close();
      await h.done;
    }
  });

  // Either event fits on its own; the second has the longer name.
  const singleEventBytes = Buffer.byteLength(
    JSON.stringify([
      {
        targets: [{ kind: 'session', sessionId: 's' }],
        event: 'second',
        payload: null,
      },
    ]),
  );
  test.each([
    ['maxEventsPerWork', 1, 1],
    ['maxEventTargetsPerWork', 1, 1],
    ['maxEventBytesPerWork', 1, 0],
    ['maxEventBytesPerWork', singleEventBytes + 1, 1],
  ] as const)(
    'rejects and records %s = %d without a partial publication (buffered: %d)',
    async (dimension, limit, buffered) => {
      const h = await running({ [dimension]: limit });
      try {
        let accepted = 0;
        const outcome = await h.run((ctx) => {
          ctx.emitToSession('s', 'first', null);
          accepted += 1;
          ctx.emitToSession('s', 'second', null);
          accepted += 1;
        });
        expect(accepted).toBe(buffered);
        expect(outcome).toMatchObject({ ok: false, code: 'WORK_FAILED' });
        expect(types(h)).toEqual(['prepared', 'ready', 'granted']);
        expect(
          h.logs().filter((line) => line.code === 'WORK_EVENT_LIMIT'),
        ).toMatchObject([
          { level: 'warn', dimension, limit, workId: outcome.workId },
        ]);
      } finally {
        await h.stop();
      }
    },
  );

  test('notice send failure diagnoses the drop without undoing a successful outcome', async () => {
    const h = await running({
      wrapChannel(channel) {
        const send = channel.send.bind(channel);
        channel.send = (message) => {
          if (message.type === 'notice') throw new Error('notice unavailable');
          send(message);
        };
        return channel;
      },
    });
    try {
      const outcome = await h.run((ctx) =>
        ctx.emitToSession('s', 'tick', null),
      );
      expect(outcome.ok).toBe(true);
      expect(types(h)).toEqual(['prepared', 'ready', 'granted']);
      expect(
        h.logs().filter((line) => line.code === 'EVENTS_DROPPED'),
      ).toMatchObject([
        { level: 'warn', workId: outcome.workId, reason: 'notice-send-failed' },
      ]);
    } finally {
      await h.stop();
    }
  });

  test('a failing trigger prevents acknowledgement and stops the generation', async () => {
    const h = candidate({
      extensions: [
        {
          name: 'broken',
          register() {},
          startWork() {
            throw new Error('cannot start trigger');
          },
        },
      ],
      allowWork: () => true,
    });
    activate(h);
    await nextTurn();
    h.portal.send(grant);
    expect((await rejectionOf(h.done)).message).toContain(
      'cannot start trigger',
    );
    expect(types(h)).toEqual(['prepared', 'ready']);
    expect(
      h.logs().filter((line) => line.code === 'WORK_GRANT_FAILED'),
    ).toMatchObject([{ level: 'error', generation: 4 }]);
  });

  test('one trigger cannot suppress the stop notification of another extension', async () => {
    const stopped: string[] = [];
    const h = candidate({
      extensions: ['a', 'b'].map((name) => ({
        name,
        register() {},
        startWork({ stopping }) {
          stopping.addEventListener('abort', (event) => {
            event.stopImmediatePropagation();
            stopped.push(name);
          });
        },
      })),
      allowWork: () => true,
    });
    try {
      activate(h);
      await nextTurn();
      h.portal.send(grant);
      expect(types(h)).toEqual(['prepared', 'ready', 'granted']);
      h.portal.send({ type: 'revoke', generation: 4 });
      expect(stopped.toSorted()).toEqual(['a', 'b']);
    } finally {
      await h.stop();
    }
  });

  test('a failed grant acknowledgement revokes the issued source before disposal', async () => {
    const h = candidate({
      wrapChannel(channel) {
        const send = channel.send.bind(channel);
        channel.send = (message) => {
          if (message.type === 'granted')
            throw new Error('acknowledgement lost');
          send(message);
        };
        return channel;
      },
    });
    activate(h);
    await nextTurn();
    h.portal.send(grant);
    expect((await rejectionOf(h.done)).message).toContain(
      'acknowledgement failed',
    );
    const source = await h.source;
    expect(source.stopping.aborted).toBe(true);
    expect(await source.run(() => undefined)).toMatchObject({
      ok: false,
      code: 'WORK_STOPPED',
    });
    expect(h.stages).toEqual(['register', 'start', 'stop', 'dispose']);
    expect(types(h)).toEqual(['prepared', 'ready']);
  });

  test('an unapproved extension cannot take a work capability', async () => {
    const h = candidate({ allowWork: undefined });
    activate(h);
    expect((await rejectionOf(h.done)).message).toContain('not approved');
    expect(types(h)).toEqual(['prepared']);
    expect(h.stages).toEqual(['register', 'dispose']);
  });

  test('shutdown stops admission before draining the committed notice ahead of closed', async () => {
    const h = await running({ maxPendingWork: 1 });
    const release = Promise.withResolvers<void>();
    const work = h.run(async (ctx) => {
      ctx.emitToSession('s', 'tick', ctx.extension);
      await release.promise;
    });
    expect(await h.run(() => undefined)).toMatchObject({
      ok: false,
      code: 'WORK_CAPACITY',
    });
    h.portal.send({ type: 'shutdown', timeoutMs: 1000 });
    expect(await h.run(() => undefined)).toMatchObject({
      ok: false,
      code: 'WORK_STOPPED',
    });
    expect(types(h)).toEqual(['prepared', 'ready', 'granted']);
    expect(h.stages).toEqual(['register', 'start', 'stop']);
    release.resolve();
    const outcome = await work;
    await h.done;
    expect(types(h)).toEqual([
      'prepared',
      'ready',
      'granted',
      'notice',
      'closed',
    ]);
    expect(h.messages[3]).toEqual({
      type: 'notice',
      workId: outcome.workId,
      events: [
        {
          event: 'tick',
          targets: [{ kind: 'session', sessionId: 's' }],
          payload: 'clock',
        },
      ],
    });
    expect(h.stages.at(-1)).toBe('dispose');
  });
});
