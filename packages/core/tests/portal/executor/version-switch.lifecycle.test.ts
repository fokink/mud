import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';
import {
  advanceTimersByTime,
  nextTurn,
  rejectionOf,
  silentLogger,
} from '@fokink/mud-test-support';
import type {
  ServerExitStatus,
  SpawnedServer,
} from '../../../src/ipc/spawn-port.ts';
import { IpcExecutor } from '../../../src/portal/executor/ipc-executor.ts';
import { EXIT_WAIT_TIMEOUT_MS } from '../../../src/shared/budget.ts';
import {
  expectHandshake,
  failureOf,
  flushMicrotasks,
  flushUntil,
  harness,
  request,
  requestIds,
  requestMessages,
  serverAt,
  successMessage,
} from '../../support/ipc-executor.ts';
import type { FakeServerOptions, Harness } from '../../support/ipc-executor.ts';
import { messagesTo, SWITCH_FAILED } from '../../support/version-switch.ts';

const DRAIN_MS = 40;
const factoryFailure = {
  spawn(): never {
    throw new Error('factory unavailable');
  },
};

function lifecycleHarness(
  adapt: (handle: SpawnedServer) => void,
  options: Partial<FakeServerOptions> = {},
  maxReplays?: number,
  onWarning?: () => void,
): Harness {
  const h = harness({ readyOnActivate: true });
  const executor = new IpcExecutor({
    timeoutMs: 5000,
    maxReplays,
    logger: {
      ...silentLogger(),
      warn(_, message) {
        if (message === SWITCH_FAILED) onWarning?.();
      },
    },
    spawn() {
      if (h.servers.length > 0) return h.makeServer();
      const handle = h.makeServer(options);
      adapt(handle);
      return handle;
    },
  });
  return { ...h, executor };
}

function overrideRegistration(register: () => unknown) {
  return (handle: SpawnedServer) =>
    Reflect.set(handle, 'onExitRecorded', register);
}

const shapes = ['native', 'subclass', 'proxy', 'thenable', 'delayed'] as const;
type Shape = (typeof shapes)[number];

function forwarded(
  source: Promise<ServerExitStatus>,
  shape: Shape,
  release: Promise<void>,
): Promise<ServerExitStatus> {
  if (shape === 'native') return source;
  if (shape === 'subclass') {
    class Exit extends Promise<ServerExitStatus> {}
    return new Exit((resolve) => resolve(source));
  }
  if (shape === 'thenable') {
    return {
      // oxlint-disable-next-line unicorn/no-thenable -- exercise a structural Promise with no native state
      then: source.then.bind(source),
      catch: source.catch.bind(source),
      finally: source.finally.bind(source),
      [Symbol.toStringTag]: 'Forwarded',
    };
  }
  return new Proxy(source, {
    get(target, key): unknown {
      if (key !== 'then') return Reflect.get(target, key);
      if (shape === 'proxy') return target.then.bind(target);
      // Forward the callback, but hold the returned chain until after recovery.
      const then: typeof target.then = (ok, err) =>
        target.then(ok, err).finally(() => release);
      return then;
    },
  });
}

async function expectBlocked(
  h: Harness,
  queued: ReturnType<IpcExecutor['execute']>,
) {
  const old = serverAt(h, 0);
  expect(requestIds(old)).toEqual([]);
  expect(h.executor.health().ready).toBe(false);
  expect(old.killCount).toBe(1);
  await advanceTimersByTime(EXIT_WAIT_TIMEOUT_MS + 1);
  expect(h.executor.health()).toEqual({ state: 'blocked', ready: false });
  expect(failureOf(await queued).code).toBe('INTERNAL_ERROR');
  expect(failureOf(await h.executor.execute(request())).code).toBe(
    'INTERNAL_ERROR',
  );
  const retry = vi.fn(() => h.makeServer());
  expect(
    (await rejectionOf(h.executor.switchTo({ spawn: retry }))).message,
  ).toMatch(/cannot switch while starting/);
  expect(retry).not.toHaveBeenCalled();
  expect(h.servers).toHaveLength(1);
}

describe('failed switch lifecycle ownership', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  for (const maxReplays of [0, undefined]) {
    test.each(shapes)(
      `%s exit during diagnostics cannot spend the ${maxReplays ?? 'default'} replay budget`,
      async (shape) => {
        const release = Promise.withResolvers<void>();
        const h = lifecycleHarness(
          (handle) => {
            handle.exited = forwarded(handle.exited, shape, release.promise);
          },
          { closeChannelOnExit: false },
          maxReplays,
        );
        await h.executor.start(h.receive);
        const old = serverAt(h, 0);
        using diagnostic = vi
          .spyOn(old.handle, 'lastExit')
          .mockImplementation(() => {
            old.crash();
            throw new Error('unreadable even after exit');
          });
        const switching = h.executor.switchTo(factoryFailure);
        const first = h.executor.execute(request({ requestId: 'first' }));
        // Inspect the very first rejection continuation, before any extra await.
        let failure: unknown;
        try {
          await switching;
        } catch (error) {
          failure = error;
        }
        const second = h.executor.execute(request({ requestId: 'second' }));
        expect(requestIds(old)).toEqual([]);
        expect(h.executor.health().ready).toBe(false);
        expect(failure).toMatchObject({
          message: expect.stringContaining('factory unavailable'),
          details: { previousServing: false, rolledBack: true },
        });
        expect(diagnostic).toHaveBeenCalledTimes(1);
        const spawn = vi.fn(() => h.makeServer());
        expect(
          (await rejectionOf(h.executor.switchTo({ spawn }))).message,
        ).toMatch(/cannot switch while starting/);
        expect(spawn).not.toHaveBeenCalled();
        await advanceTimersByTime(1);
        expect(h.servers).toHaveLength(2);
        const recovered = serverAt(h, 1);
        expect(requestIds(old)).toEqual([]);
        expect(requestMessages(recovered)).toMatchObject([
          { requestId: 'first', replayCount: 0 },
          { requestId: 'second', replayCount: 0 },
        ]);
        recovered.send(successMessage('first', 1, 'one'));
        recovered.send(successMessage('second', 2, 'two'));
        expect(await Promise.all([first, second])).toEqual([
          { ok: true, result: 'one' },
          { ok: true, result: 'two' },
        ]);
        release.resolve();
        await h.executor.switchTo({ spawn: () => h.makeServer() });
        await h.executor.close();
      },
    );
  }

  for (const maxReplays of [0, undefined]) {
    for (const order of [
      'record then close',
      'close then record',
      'exit then close',
    ]) {
      // These are close attempts, not necessarily notifications. In `before`,
      // the owner can close the channel when registration fails; repeats are inert.
      test.each(['before', 'after'])(
        `exit observer %s attach cannot deliver or switch (${order}, replays=${maxReplays ?? 'default'})`,
        async (when) => {
          const before = when === 'before';
          const spawn = vi.fn(() => h.makeServer());
          let observed: boolean | undefined;
          let ready: boolean | undefined;
          let queued: ReturnType<IpcExecutor['execute']> | undefined;
          let rejected: Promise<Error> | undefined;
          const probe = () => {
            observed = old.handle.lastExit()?.observed;
            ready = h.executor.health().ready;
            queued = h.executor.execute(request({ requestId: 'probe' }));
            rejected = rejectionOf(h.executor.switchTo({ spawn }));
          };
          const observer = vi.fn(probe);
          let registered: boolean | undefined;
          const h: Harness = lifecycleHarness(
            (handle) => {
              if (before) registered = handle.onExitRecorded(observer);
            },
            {
              killExits: false,
              closeChannelOnExit: order === 'record then close',
              stderrDrainMs: DRAIN_MS,
              // A rejected observer cannot run. Re-enter instead at the first
              // adapter callback after the owner returns, before close/drain.
              afterExitRecord: before ? undefined : probe,
            },
            maxReplays,
          );
          const start = h.executor.start(h.receive);
          const old = serverAt(h, 0);
          if (!before) {
            await start;
            registered = old.handle.onExitRecorded(observer);
            expect(
              await rejectionOf(h.executor.switchTo(factoryFailure)),
            ).toMatchObject({
              details: { previousServing: true },
            });
            expect(h.executor.health().ready).toBe(true);
          }
          if (order === 'close then record') {
            old.closeChannel();
            await advanceTimersByTime(1);
            expect(h.servers).toHaveLength(1);
          }
          using send = vi.spyOn(old.handle.channel, 'send');
          old.crash();
          expect(observed).toBe(true);
          expect(ready).toBe(false);
          expect(observer).toHaveBeenCalledTimes(before ? 1 : 0);
          expect(registered).toBe(before);
          if (before) {
            expect(messagesTo(old)).toEqual([]);
            expect(old.killCount).toBe(1);
          }
          expect(requestIds(old)).toEqual([]);
          expect(spawn).not.toHaveBeenCalled();
          expect((await rejected)?.message).toMatch(/cannot switch/);
          await advanceTimersByTime(DRAIN_MS - 1);
          expect(h.servers).toHaveLength(1);
          await advanceTimersByTime(1);
          await advanceTimersByTime(1);
          await start;
          if (order === 'exit then close') old.closeChannel();
          expect(h.servers).toHaveLength(2);
          const recovered = serverAt(h, 1);
          expect(h.executor.health().ready).toBe(true);
          expect(send).not.toHaveBeenCalled();
          expect(requestIds(old)).toEqual([]);
          expect(requestMessages(recovered)).toMatchObject([
            { requestId: 'probe', replayCount: 0 },
          ]);
          recovered.send(successMessage('probe', 1, 'new'));
          expect(await queued).toEqual({ ok: true, result: 'new' });
          await h.executor.close();
        },
      );
    }
  }

  const channelModes = [
    ['true', true],
    ['false', false],
  ] as const;
  for (const readNumber of [1, 2]) {
    test.each(channelModes)(
      `lastExit close takes over on read ${readNumber} (closeChannelOnExit=%s)`,
      async (_, closeChannelOnExit) => {
        const h = lifecycleHarness(
          (handle) => {
            if (readNumber === 2)
              handle.exited = forwarded(
                handle.exited,
                'proxy',
                Promise.resolve(),
              );
          },
          { closeChannelOnExit },
        );
        await h.executor.start(h.receive);
        const old = serverAt(h, 0);
        using diagnostic = vi.spyOn(old.handle, 'lastExit');
        if (readNumber === 2) {
          expect(
            await rejectionOf(h.executor.switchTo(factoryFailure)),
          ).toMatchObject({ details: { previousServing: true } });
          expect(diagnostic).toHaveBeenCalledTimes(1);
        }
        diagnostic.mockImplementationOnce(() => {
          void h.executor.close();
          if (closeChannelOnExit) throw new Error('diagnostic failed');
          return undefined;
        });
        const failure = rejectionOf(h.executor.switchTo(factoryFailure));
        const queued = h.executor.execute(request());
        expect(await failure).toMatchObject({
          details: {
            closeAborted: true,
            previousServing: false,
            rolledBack: false,
          },
        });
        expect(failureOf(await queued).code).toBe('FRAMEWORK_SHUTDOWN');
        await h.executor.close();
        expect(diagnostic).toHaveBeenCalledTimes(readNumber);
        expect(failureOf(await h.executor.execute(request())).code).toBe(
          'FRAMEWORK_SHUTDOWN',
        );
        expect(requestIds(old)).toEqual([]);
        expect(h.executor.health()).toEqual({ state: 'closed', ready: false });
        expect(h.servers).toHaveLength(1);
      },
    );
  }

  for (const maxReplays of [0, undefined]) {
    test.each(['returns', 'throws', 'warning', 'after await'])(
      `an exit recorded before stderr drains revokes delivery when the diagnostic %s (replays=${maxReplays ?? 'default'})`,
      async (timing) => {
        const release = Promise.withResolvers<void>();
        const h = lifecycleHarness(
          (handle) => {
            if (maxReplays === undefined)
              handle.exited = forwarded(
                handle.exited,
                'delayed',
                release.promise,
              );
          },
          {
            stderrTail: ['tail'],
            stderrDrainMs: DRAIN_MS,
            closeChannelOnExit: false,
          },
          maxReplays,
          () => {
            if (timing === 'warning') old.crash();
          },
        );
        await h.executor.start(h.receive);
        const old = serverAt(h, 0);
        const read = old.handle.lastExit.bind(old.handle);
        using diagnostic = vi
          .spyOn(old.handle, 'lastExit')
          .mockImplementation(() => {
            if (timing === 'returns' || timing === 'throws') old.crash();
            if (timing === 'throws') throw new Error('exit record unavailable');
            return read();
          });
        const failure = rejectionOf(h.executor.switchTo(factoryFailure));
        const queued = h.executor.execute(request());
        if (timing === 'after await') {
          await Promise.resolve();
          old.crash();
        }
        await failure;
        const second = h.executor.execute(request({ requestId: 'second' }));
        expect(requestIds(old)).toEqual([]);
        expect(read()?.observed).toBe(true);
        expect(diagnostic).toHaveBeenCalledTimes(
          timing === 'after await' ? 0 : 1,
        );
        expect(h.executor.health().ready).toBe(false);
        await advanceTimersByTime(DRAIN_MS - 1);
        expect(h.servers).toHaveLength(1);
        expect(requestIds(old)).toEqual([]);
        await advanceTimersByTime(1);
        await advanceTimersByTime(1);
        const recovered = serverAt(h, 1);
        expect(requestMessages(recovered)).toMatchObject([
          { requestId: 'req-1', replayCount: 0 },
          { requestId: 'second', replayCount: 0 },
        ]);
        release.resolve();
        recovered.send(successMessage('req-1', 1, 'ok'));
        recovered.send(successMessage('second', 2, 'also ok'));
        expect(await queued).toEqual({ ok: true, result: 'ok' });
        expect(await second).toEqual({ ok: true, result: 'also ok' });
        await h.executor.close();
      },
    );
  }

  // An adapter failure no longer gets R2's optimistic retry on the same writer.
  test.each([
    'first throw',
    'always throws',
    'second throw',
    'second crash',
    'contradiction',
  ])(
    'unknown adapter (%s) keeps the writer barrier and settles on budget',
    async (fault) => {
      let reads = 0;
      const h = lifecycleHarness(
        (handle) => {
          handle.lastExit = () => {
            reads++;
            if (fault === 'contradiction')
              return { code: 0, signal: null, observed: true };
            if (fault.startsWith('second') && reads === 1) return undefined;
            if (fault === 'second crash') serverAt(h, 0).crash();
            // `first throw` also hits the shared second-read fault, then
            // returns undefined from the third read onward, unlike `always throws`.
            if (
              fault === 'always throws' ||
              (fault === 'first throw' && reads === 1) ||
              reads === 2
            )
              throw new Error('unavailable');
            return undefined;
          };
        },
        { killExits: false },
        0,
      );
      await h.executor.start(h.receive);
      if (fault.startsWith('second')) {
        expect(
          await rejectionOf(h.executor.switchTo(factoryFailure)),
        ).toMatchObject({ details: { previousServing: true } });
        expect(reads).toBe(1);
      }
      const failure = rejectionOf(h.executor.switchTo(factoryFailure));
      const queued = h.executor.execute(request());
      expect(await failure).toMatchObject({
        details: { previousServing: false, rolledBack: true },
      });
      const old = serverAt(h, 0);
      if (fault !== 'second crash') {
        await expectBlocked(h, queued);
        old.crash();
      }
      await advanceTimersByTime(1);
      expect(h.servers).toHaveLength(2);
      expect(requestIds(old)).toEqual([]);
      const recovered = serverAt(h, 1);
      if (fault === 'second crash') {
        expect(requestMessages(recovered)).toMatchObject([{ replayCount: 0 }]);
        recovered.send(successMessage('req-1', 1, 'recovered'));
        expect(await queued).toEqual({ ok: true, result: 'recovered' });
      } else expect(requestIds(recovered)).toEqual([]);
      expect(h.executor.health().ready).toBe(true);
      await h.executor.close();
    },
  );

  test.each(['undefined', 'unobserved'])(
    'healthy owner resumes after a factory error (diagnostic: %s)',
    async (snapshot) => {
      const h = harness({ readyOnActivate: true });
      await h.executor.start(h.receive);
      const old = serverAt(h, 0);
      using diagnostic = vi
        .spyOn(old.handle, 'lastExit')
        .mockReturnValueOnce(
          snapshot === 'undefined'
            ? undefined
            : { observed: false, code: null, signal: null },
        );
      const failure = rejectionOf(h.executor.switchTo(factoryFailure));
      const queued = h.executor.execute(request());
      expect(await failure).toMatchObject({
        details: { previousServing: true, rolledBack: false },
      });
      expect(diagnostic).toHaveBeenCalledTimes(1);
      expect(requestIds(old)).toEqual(['req-1']);
      old.send(successMessage('req-1', 1, 'old'));
      expect(await queued).toEqual({ ok: true, result: 'old' });
      await h.executor.switchTo({ spawn: () => h.makeServer() });
      await h.executor.close();
    },
  );

  test('a disconnect callback cannot switch from an already revoked generation', async () => {
    const h = harness({ readyOnActivate: true });
    await h.executor.start(h.receive);
    const old = serverAt(h, 0);
    let rejected: Promise<Error> | undefined;
    const spawn = vi.fn(() => h.makeServer());
    using close = vi
      .spyOn(old.handle.channel, 'close')
      .mockImplementationOnce(() => {
        rejected = rejectionOf(h.executor.switchTo({ spawn }));
      });
    old.closeChannel();
    expect(close).toHaveBeenCalledTimes(1);
    expect(spawn).not.toHaveBeenCalled();
    expect((await rejected)?.message).toMatch(/no running server/);
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(2);
    expect(h.executor.health().ready).toBe(true);
    await h.executor.close();
  });

  test('a diagnostic cannot release a live writer on channel loss', async () => {
    const h = harness({
      readyOnActivate: true,
      timeoutMs: 5000,
      killExits: false,
    });
    await h.executor.start(h.receive);
    const old = serverAt(h, 0);
    using diagnostic = vi
      .spyOn(old.handle, 'lastExit')
      .mockReturnValue({ code: 0, signal: null, observed: true });
    old.closeChannel();
    expect(diagnostic).not.toHaveBeenCalled();
    const queued = h.executor.execute(request());
    await expectBlocked(h, queued);
    old.crash();
    await advanceTimersByTime(1);
    expect(h.servers).toHaveLength(2);
    await h.executor.close();
  });

  test.each(['missing', 'throwing', 'unacknowledged', 'async', 'pre-recorded'])(
    'an unavailable exit subscription (%s) cannot reach hello or let another writer activate',
    async (fault) => {
      const h = lifecycleHarness(
        (handle) => {
          if (fault === 'missing')
            Reflect.deleteProperty(handle, 'onExitRecorded');
          if (fault === 'unacknowledged')
            Reflect.set(handle, 'onExitRecorded', () => undefined);
          if (fault === 'async')
            Reflect.set(handle, 'onExitRecorded', async () => true);
          if (fault === 'throwing')
            handle.onExitRecorded = () => {
              throw new Error('cannot observe');
            };
          if (fault === 'pre-recorded') serverAt(h, 0).crash();
        },
        { killExits: false, stderrDrainMs: DRAIN_MS },
      );
      const start = h.executor.start(h.receive);
      const old = serverAt(h, 0);
      const queued = h.executor.execute(request());
      expect(messagesTo(old)).toEqual([]);
      if (fault === 'pre-recorded') {
        expect(old.killCount).toBe(0);
      } else {
        await expectBlocked(h, queued);
        old.crash();
      }
      await advanceTimersByTime(DRAIN_MS);
      await advanceTimersByTime(1);
      await start;
      const recovered = serverAt(h, 1);
      if (fault === 'pre-recorded') {
        expect(requestMessages(recovered)).toMatchObject([{ replayCount: 0 }]);
        recovered.send(successMessage('req-1', 1, 'new'));
        expect(await queued).toEqual({ ok: true, result: 'new' });
      }
      await h.executor.close();
    },
  );

  test.each([
    'exited getter',
    'then getter',
    'then call',
    'async then',
    'rejection',
    'unreadable result',
    'invalid result',
  ])(
    'an invalid exit source (%s) cannot strand startup or authorize another writer',
    async (fault) => {
      const h = lifecycleHarness(
        (handle) => {
          const unavailable = (): never => {
            throw new Error(`${fault} unavailable`);
          };
          if (fault === 'exited getter')
            Object.defineProperty(handle, 'exited', { get: unavailable });
          if (fault === 'then getter' || fault === 'then call') {
            handle.exited = new Proxy(handle.exited, {
              get(target, key): unknown {
                if (key !== 'then') return Reflect.get(target, key);
                return fault === 'then getter' ? unavailable() : unavailable;
              },
            });
          }
          if (fault === 'async then')
            Reflect.set(handle.exited, 'then', async () => unavailable());
          if (fault === 'rejection')
            handle.exited = Promise.reject(new Error('exit rejected'));
          if (fault.endsWith('result')) {
            const result = { code: 0, signal: null, observed: true };
            if (fault === 'unreadable result')
              Object.defineProperty(result, 'code', { get: unavailable });
            else Reflect.set(result, 'observed', 'false');
            handle.exited = Promise.resolve(result);
          }
        },
        { killExits: false, silentOnHello: true },
      );
      const startup = rejectionOf(h.executor.start(h.receive));
      const queued = h.executor.execute(request());
      await flushMicrotasks();
      await expectBlocked(h, queued);
      expect((await rejectionOf(h.executor.close())).message).toMatch(
        /could not confirm/,
      );
      expect((await startup).message).toMatch(/closed before/);
      expect(h.servers).toHaveLength(1);
    },
  );

  test.each([
    ['0', 0],
    ['default', undefined],
  ] as const)(
    'close takes over a pending forwarded exit after a diagnostic fault (replays=%s)',
    async (_, maxReplays) => {
      const release = Promise.withResolvers<void>();
      const h = lifecycleHarness(
        (handle) => {
          handle.exited = forwarded(handle.exited, 'delayed', release.promise);
          handle.lastExit = () => {
            throw new Error('unavailable');
          };
        },
        { killExits: false },
        maxReplays,
      );
      await h.executor.start(h.receive);
      const old = serverAt(h, 0);
      const failure = rejectionOf(h.executor.switchTo(factoryFailure));
      const queued = h.executor.execute(request());
      expect(await failure).toMatchObject({
        details: { previousServing: false, rolledBack: true },
      });
      expect(old.killCount).toBe(1);
      const closing = h.executor.close();
      expect(
        failureOf(await h.executor.execute(request({ requestId: 'late' })))
          .code,
      ).toBe('FRAMEWORK_SHUTDOWN');
      expect(failureOf(await queued).code).toBe('FRAMEWORK_SHUTDOWN');
      old.crash();
      await closing;
      release.resolve();
      expect(requestIds(old)).toEqual([]);
      expect(h.servers).toHaveLength(1);
      expect(h.executor.health()).toEqual({ state: 'closed', ready: false });
    },
  );

  // The owner can close the channel while handling the exit record, before
  // the fake's optional close. A second close does not notify the peer again.
  test.each(channelModes)(
    'an unobserved exit notification revokes service before drain (closeChannelOnExit=%s)',
    async (_, closeChannelOnExit) => {
      const h = lifecycleHarness(
        () => {},
        {
          killExits: false,
          closeChannelOnExit,
          stderrDrainMs: DRAIN_MS,
        },
        0,
        () => old.unobservableExit(),
      );
      await h.executor.start(h.receive);
      const old = serverAt(h, 0);
      const failure = rejectionOf(h.executor.switchTo(factoryFailure));
      const queued = h.executor.execute(request());
      expect(await failure).toMatchObject({
        details: { previousServing: false, rolledBack: true, pendingExits: 1 },
      });
      expect(requestIds(old)).toEqual([]);
      expect(old.killCount).toBe(1);
      await advanceTimersByTime(DRAIN_MS);
      expect(failureOf(await queued).code).toBe('INTERNAL_ERROR');
      expect(h.executor.health()).toEqual({ state: 'blocked', ready: false });
      expect((await rejectionOf(h.executor.close())).message).toMatch(
        /could not confirm/,
      );
      expect(h.servers).toHaveLength(1);
    },
  );

  test('a staged subscription returning synchronous true allows the new writer to serve', async () => {
    const h = harness({ readyOnActivate: true });
    try {
      await h.executor.start(h.receive);
      const handle = h.makeServer();
      using register = vi.spyOn(handle, 'onExitRecorded');
      await h.executor.switchTo({ spawn: () => handle });
      expect(register).toHaveReturnedWith(true);
      expectHandshake(serverAt(h, 1), true);
      expect(h.executor.health().ready).toBe(true);
    } finally {
      await h.executor.close();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  const invalidSubscriptions: [string, (handle: SpawnedServer) => void][] = [
    ['missing', (handle) => Reflect.deleteProperty(handle, 'onExitRecorded')],
    ['already claimed', (handle) => handle.onExitRecorded(() => {})],
    [
      'rejected promise',
      overrideRegistration(() =>
        Promise.reject(new Error('exit registration rejected')),
      ),
    ],
    [
      'pending promise',
      overrideRegistration(() => Promise.withResolvers<boolean>().promise),
    ],
    ['number 1', overrideRegistration(() => 1)],
    ['boxed true', overrideRegistration(() => new Boolean(true))],
  ];
  test.each(invalidSubscriptions)(
    'an invalid staged subscription (%s) cannot handshake or retire the serving writer',
    async (_, adapt) => {
      const h = harness({ readyOnActivate: true });
      try {
        await h.executor.start(h.receive);
        const old = serverAt(h, 0);
        const handle = h.makeServer();
        adapt(handle);
        const failure = rejectionOf(
          h.executor.switchTo({ spawn: () => handle }),
        );
        const queued = h.executor.execute(request());
        const staged = serverAt(h, 1);
        // Kill synchronously, without waiting for registration or process exit.
        expect(staged.killCount).toBe(1);
        // The old generation must not receive the queued request before the
        // failed switch settles; keep this ordering check before any await.
        expect(requestMessages(old)).toEqual([]);
        await flushUntil(() => Bun.peek.status(failure) !== 'pending');
        expect(await failure).toMatchObject({
          details: {
            stage: 'preparing',
            previousServing: true,
            rolledBack: false,
          },
        });
        expect(messagesTo(staged)).toEqual([]);
        expect(staged.killCount).toBe(1);
        expect(Bun.peek.status(staged.handle.exited)).toBe('fulfilled');
        expect(messagesTo(old)).not.toContain('shutdown');
        expect(requestMessages(old)).toMatchObject([
          { requestId: 'req-1', replayCount: 0 },
        ]);
        old.send(successMessage('req-1', 1, 'old'));
        expect(await queued).toEqual({ ok: true, result: 'old' });
      } finally {
        // Under fake timers, close waits on the queued request's settlement.
        // Cancel it first so cleanup cannot mask a failed switch assertion.
        await h.executor.cancel('req-1', 'TRANSPORT_CLOSED');
        await h.executor.close();
      }
      expect(vi.getTimerCount()).toBe(0);
      // Let Bun report an unhandled registration rejection in this test, after cleanup.
      await nextTurn();
    },
  );

  test('a send throwing during resumed delivery stops the flush and preserves later first attempts', async () => {
    const h = harness({ readyOnActivate: true });
    await h.executor.start(h.receive);
    const old = serverAt(h, 0);
    using send = vi
      .spyOn(old.handle.channel, 'send')
      .mockImplementationOnce(() => {
        throw new Error('send failed');
      });
    const failure = rejectionOf(h.executor.switchTo(factoryFailure));
    const first = h.executor.execute(request({ requestId: 'first' }));
    const second = h.executor.execute(request({ requestId: 'second' }));
    await failure;
    await advanceTimersByTime(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(requestIds(old)).toEqual([]);
    const recovered = serverAt(h, 1);
    expect(requestMessages(recovered)).toMatchObject([
      { requestId: 'first', replayCount: 1 },
      { requestId: 'second', replayCount: 0 },
    ]);
    recovered.send(successMessage('first', 1, 'one'));
    recovered.send(successMessage('second', 2, 'two'));
    expect(await Promise.all([first, second])).toEqual([
      { ok: true, result: 'one' },
      { ok: true, result: 'two' },
    ]);
    await h.executor.close();
  });
});
