import { describe, expect, vi, spyOn, test } from 'bun:test';

import { advanceTimersByTime } from '@fokink/mud-test-support';

import type { ResultMessage } from '../../../src/ipc/protocol.ts';
import {
  failureOf,
  flushMicrotasks,
  flushUntil,
  harness,
  messagesOf,
  readyMessage,
  request,
  requestMessages,
  serverAt,
  started,
  successMessage,
} from '../../support/ipc-executor.ts';

interface Clock {
  monotonic: number;
  wall: number;
}

async function withClocks(run: (clock: Clock) => Promise<void>): Promise<void> {
  vi.useFakeTimers();
  const clock = { monotonic: 1000, wall: 1_700_000_000_000 };
  const monotonic = spyOn(performance, 'now').mockImplementation(
    () => clock.monotonic,
  );
  const wall = spyOn(Date, 'now').mockImplementation(() => clock.wall);
  try {
    await run(clock);
  } finally {
    wall.mockRestore();
    monotonic.mockRestore();
    vi.useRealTimers();
  }
}

const events = [
  {
    targets: [{ kind: 'connection' as const, connectionId: 'c1' }],
    event: 'done',
    payload: null,
  },
];

describe('IpcExecutor monotonic deadlines', () => {
  test('a stale attempt cannot expire its successor before the delayed timer runs', async () => {
    await withClocks(async (clock) => {
      const h = harness({ timeoutMs: 100 });
      const server = await started(h);
      const first = h.executor.execute(request());
      server.send(successMessage('req-1', 1, 'first'));
      expect(await first).toEqual({ ok: true, result: 'first' });
      const second = h.executor.execute(request());
      clock.monotonic += 100;
      const result = {
        type: 'result',
        requestId: 'req-1',
        ok: true,
        result: 'late',
        events,
      } as const;
      server.send({ ...result, attemptId: 1 });
      expect(
        h.logs().filter((line) => line.msg === 'request timed out'),
      ).toEqual([]);
      expect(
        messagesOf(server).filter((message) => message.type === 'cancel'),
      ).toEqual([]);
      server.send({ ...result, attemptId: 2 });
      expect(failureOf(await second).code).toBe('FRAMEWORK_TIMEOUT');
      expect(
        h.logs().filter((line) => line.code === 'EVENTS_DROPPED'),
      ).toMatchObject([
        { reason: 'request-not-buffered', count: 1 },
        { reason: 'deadline-expired', count: 1 },
      ]);
      // The matching result proves the Server has finished. The delayed timer
      // must not send a redundant cancel or log a second timeout.
      vi.advanceTimersByTime(100);
      expect(
        h.logs().filter((line) => line.msg === 'request timed out'),
      ).toHaveLength(1);
      expect(
        messagesOf(server).filter((message) => message.type === 'cancel'),
      ).toEqual([]);
      await h.executor.close();
    });
  });

  test('an untagged result leaves the original deadline and cancel target intact', async () => {
    await withClocks(async (clock) => {
      const h = harness({ timeoutMs: 100 });
      const server = await started(h);
      const pending = h.executor.execute(request());
      clock.monotonic += 75;
      vi.advanceTimersByTime(75);
      server.sendRaw({
        type: 'result',
        requestId: 'req-1',
        ok: true,
        result: 'ignored',
      });
      expect(
        h.logs().filter((line) => line.msg === 'ipc message rejected'),
      ).toHaveLength(1);
      clock.monotonic += 25;
      vi.advanceTimersByTime(25);
      expect(messagesOf(server)).toContainEqual({
        type: 'cancel',
        requestId: 'req-1',
        attemptId: 1,
        code: 'FRAMEWORK_TIMEOUT',
      });
      expect(failureOf(await pending).code).toBe('FRAMEWORK_TIMEOUT');
      await h.executor.close();
    });
  });

  test.each([
    ['Portal', 0.5, 5000, undefined, 0.5],
    ['backend', 5000, 0.5, undefined, 0.5],
    ['request override', 5000, 5000, 0.5, 0.5],
    ['1ms Portal', 1, 5000, undefined, 1],
    ['decimal Portal', 0.1, 5000, undefined, 0.1],
  ] as const)(
    'sends and enforces the %s ceiling after ready',
    async (_source, timeoutMs, cap, override, budget) => {
      await withClocks(async (clock) => {
        const h = harness({ timeoutMs });
        const server = await started(h, cap);
        const pending = h.executor.execute(request({ timeoutMs: override }));

        // The result beats the 1ms timer, but only the 1ms control is on time.
        clock.monotonic += 0.75;
        server.send({
          type: 'result',
          requestId: 'req-1',
          attemptId: 1,
          ok: true,
          result: 'done',
          events,
        });
        const outcome = await pending;
        expect(requestMessages(server)[0]?.timeoutMs).toBe(budget);
        if (budget === 1) {
          expect(outcome).toEqual({ ok: true, result: 'done', events });
        } else {
          expect(failureOf(outcome).code).toBe('FRAMEWORK_TIMEOUT');
          expect(outcome).not.toHaveProperty('events');
          expect(
            h.logs().find((line) => line.code === 'EVENTS_DROPPED'),
          ).toMatchObject({
            reason: 'deadline-expired',
            count: 1,
          });
        }
        await h.executor.close();
      });
    },
  );

  test.each([
    [0.2, 5000],
    [5000, 0.2],
  ])(
    'deducts time buffered before ready from a %dms Portal and %dms backend ceiling',
    async (timeoutMs, cap) => {
      await withClocks(async (clock) => {
        const h = harness({ timeoutMs });
        const starting = h.executor.start(h.receive);
        const server = serverAt(h, 0);
        const pending = h.executor.execute(request());

        clock.monotonic += 0.0625;
        server.send(readyMessage(cap));
        await starting;
        expect(requestMessages(server)[0]?.timeoutMs).toBe(0.1375);

        clock.monotonic = 1000.25;
        server.send(successMessage('req-1', 1, 'late'));
        expect(failureOf(await pending).code).toBe('FRAMEWORK_TIMEOUT');
        await h.executor.close();
      });
    },
  );

  test('does not revive an expired buffered request when its deadline rounds down', async () => {
    await withClocks(async (clock) => {
      const h = harness({ timeoutMs: 5000 });
      const starting = h.executor.start(h.receive);
      const server = serverAt(h, 0);
      const pending = h.executor.execute(request());

      // 1000.3 - 1000 is slightly less than 0.3, but now equals the deadline.
      clock.monotonic = 1000.3;
      server.send(readyMessage(0.3));
      await starting;
      expect(requestMessages(server)).toHaveLength(0);
      expect(failureOf(await pending).code).toBe('FRAMEWORK_TIMEOUT');
      await h.executor.close();
    });
  });

  test('applies a replacement ceiling to both buffered and new requests at promotion', async () => {
    await withClocks(async (clock) => {
      const h = harness({ timeoutMs: 5000 });
      await started(h);
      const switching = h.executor.switchTo({ spawn: h.makeServer });
      const buffered = h.executor.execute(request());
      const next = serverAt(h, 1);
      await flushUntil(() =>
        messagesOf(next).some((m) => m.type === 'activate'),
      );

      clock.monotonic += 0.25;
      next.send(readyMessage(0.5));
      await switching;
      const fresh = h.executor.execute(request({ requestId: 'fresh' }));
      expect(requestMessages(next)).toMatchObject([
        { requestId: 'req-1', timeoutMs: 0.25, replayCount: 0 },
        { requestId: 'fresh', timeoutMs: 0.5, replayCount: 0 },
      ]);

      // Only the request admitted before promotion has reached its deadline.
      clock.monotonic += 0.25;
      next.send(successMessage('req-1', 1, 'late'));
      next.send(successMessage('fresh', 2, 'done'));
      expect(failureOf(await buffered).code).toBe('FRAMEWORK_TIMEOUT');
      expect(await fresh).toEqual({ ok: true, result: 'done' });
      await h.executor.close();
    });
  });

  test.each([
    [5000, 0.5],
    [0.5, 5000],
  ])(
    'recovery from %dms to %dms replays and cancels at the tighter deadline',
    async (firstCap, nextCap) => {
      await withClocks(async (clock) => {
        const h = harness({ timeoutMs: 5000 });
        const first = await started(h, firstCap);
        const pending = h.executor.execute(request());
        first.crash();
        await advanceTimersByTime(1);

        clock.monotonic += 0.25;
        const next = serverAt(h, 1);
        next.send(readyMessage(nextCap));
        expect(requestMessages(next)[0]).toMatchObject({
          timeoutMs: 0.25,
          replayCount: 1,
          attemptId: 1,
        });

        clock.monotonic += 0.25;
        vi.advanceTimersByTime(1);
        expect(messagesOf(next)).toContainEqual({
          type: 'cancel',
          requestId: 'req-1',
          attemptId: 1,
          code: 'FRAMEWORK_TIMEOUT',
        });
        expect(failureOf(await pending).code).toBe('FRAMEWORK_TIMEOUT');
        await h.executor.close();
      });
    },
  );

  test('rounds a 999.75ms timer delay up without changing the transmitted budget', async () => {
    await withClocks(async (clock) => {
      const h = harness({ timeoutMs: 5000 });
      const startPromise = h.executor.start(h.receive);
      const server = serverAt(h, 0);
      const outcome = h.executor.execute(request());
      let settled = false;
      void outcome.then((value) => {
        settled = true;
        return value;
      });

      clock.monotonic = 1000.25;
      server.send(readyMessage(1000));
      await startPromise;
      expect(requestMessages(server)[0]?.timeoutMs).toBe(999.75);

      clock.monotonic = 1999.25;
      vi.advanceTimersByTime(999);
      await flushMicrotasks();
      expect(settled).toBe(false);
      expect(
        h.logs().filter((line) => line.msg === 'request timed out'),
      ).toHaveLength(0);

      clock.monotonic = 2000;
      vi.advanceTimersByTime(1);
      expect(failureOf(await outcome).code).toBe('FRAMEWORK_TIMEOUT');
      await h.executor.close();
    });
  });

  test.each([
    [1000, 999.75],
    [0.25, 0.125],
  ])(
    'rearms an early timer for a %dms budget and settles only at the monotonic deadline',
    async (budget, earlyElapsed) => {
      await withClocks(async (clock) => {
        const h = harness({ timeoutMs: 1000 });
        const server = await started(h);
        const outcome = h.executor.execute(request({ timeoutMs: budget }));
        let settled = false;
        void outcome.then((value) => {
          settled = true;
          return value;
        });
        expect(requestMessages(server)[0]?.timeoutMs).toBe(budget);

        clock.monotonic = 1000 + earlyElapsed;
        vi.advanceTimersByTime(Math.ceil(budget));
        await flushMicrotasks();
        expect(settled).toBe(false);
        expect(
          h.logs().filter((line) => line.msg === 'request timed out'),
        ).toHaveLength(0);
        expect(
          messagesOf(server).filter((message) => message.type === 'cancel'),
        ).toHaveLength(0);

        clock.monotonic = 1000 + budget;
        vi.advanceTimersByTime(1);
        expect(failureOf(await outcome).code).toBe('FRAMEWORK_TIMEOUT');
        expect(
          h.logs().filter((line) => line.msg === 'request timed out'),
        ).toHaveLength(1);
        expect(messagesOf(server)).toContainEqual({
          type: 'cancel',
          requestId: 'req-1',
          attemptId: 1,
          code: 'FRAMEWORK_TIMEOUT',
        });
        await h.executor.close();
      });
    },
  );

  test.each([3_600_000, -3_600_000])(
    'keeps the buffered budget and accepts a timely result across a %dms wall-clock jump',
    async (jump) => {
      await withClocks(async (clock) => {
        const h = harness({ timeoutMs: 1000 });
        const startPromise = h.executor.start(h.receive);
        const server = serverAt(h, 0);
        clock.monotonic = 1500;
        const outcome = h.executor.execute(request());

        clock.monotonic = 1750;
        clock.wall += jump;
        server.send(readyMessage(1000));
        await startPromise;

        expect(requestMessages(server)[0]?.timeoutMs).toBe(750);
        server.send(successMessage('req-1', 1, 'done'));
        expect(await outcome).toEqual({ ok: true, result: 'done' });
        await h.executor.close();
      });
    },
  );

  test.each([3_600_000, -3_600_000])(
    'keeps durationMs as elapsed whole milliseconds across a %dms wall-clock jump',
    async (jump) => {
      await withClocks(async (clock) => {
        const h = harness({ timeoutMs: 1000 });
        const server = await started(h);
        const outcome = h.executor.execute(request());

        clock.monotonic = 1250.4;
        clock.wall += jump;
        server.send(successMessage('req-1', 1, 'done'));

        expect(await outcome).toEqual({ ok: true, result: 'done' });
        expect(
          h.logs().find((line) => line.msg === 'result received'),
        ).toMatchObject({ durationMs: 250 });
        await h.executor.close();
      });
    },
  );

  test.each([3_600_000, -3_600_000])(
    'does not inflate a sub-millisecond budget across a %dms wall-clock jump',
    async (jump) => {
      await withClocks(async (clock) => {
        const h = harness({ timeoutMs: 1000 });
        const startPromise = h.executor.start(h.receive);
        const server = serverAt(h, 0);
        const outcome = h.executor.execute(request({ timeoutMs: 0.5 }));

        clock.monotonic = 1000.25;
        clock.wall += jump;
        server.send(readyMessage(1000));
        await startPromise;

        expect(requestMessages(server)[0]?.timeoutMs).toBe(0.25);
        server.send(successMessage('req-1', 1, 'done'));
        expect(await outcome).toEqual({ ok: true, result: 'done' });
        await h.executor.close();
      });
    },
  );

  describe.each([3_600_000, -3_600_000])('wall-clock jump of %dms', (jump) => {
    // Both result kinds must be accepted before the deadline and discarded
    // from it onwards. Rotate the two expired times across jump directions so
    // each boundary still sees both kinds and both directions.
    test.each([
      [999, 'success'],
      [999, 'failure'],
      [1000, jump > 0 ? 'success' : 'failure'],
      [1001, jump > 0 ? 'failure' : 'success'],
    ] as const)(
      'checks a result after %dms against the deadline before its timer runs (%s)',
      async (elapsed, kind) => {
        const ok = kind === 'success';
        await withClocks(async (clock) => {
          const h = harness({ timeoutMs: 1000 });
          const server = await started(h);
          const outcome = h.executor.execute(request({ sessionId: 's1' }));
          const message: ResultMessage = ok
            ? {
                type: 'result',
                requestId: 'req-1',
                attemptId: 1,
                requestSessionId: 's1',
                ok: true,
                result: 'done',
                sessionChange: { type: 'bind', sessionId: 's2' },
                events,
              }
            : {
                type: 'result',
                requestId: 'req-1',
                attemptId: 1,
                requestSessionId: 's1',
                ok: false,
                error: { code: 'INTERNAL_ERROR', message: 'handler failed' },
              };

          // Advance only the clock: the overdue timer cannot decide the outcome.
          clock.monotonic = 1000 + elapsed;
          clock.wall += jump;
          server.send(message);
          const result = await outcome;

          if (elapsed < 1000) {
            expect(result).toEqual(
              ok
                ? {
                    ok: true,
                    result: 'done',
                    sessionChange: { type: 'bind', sessionId: 's2' },
                    events,
                  }
                : {
                    ok: false,
                    error: {
                      code: 'INTERNAL_ERROR',
                      message: 'handler failed',
                    },
                  },
            );
          } else {
            expect(failureOf(result).code).toBe('FRAMEWORK_TIMEOUT');
            expect(result).not.toHaveProperty('events');
            expect(result).not.toHaveProperty('sessionChange');
            expect(
              h.logs().find((line) => line.reason === 'deadline-expired'),
            ).toMatchObject({ requestId: 'req-1', sessionId: 's1' });
            expect(
              h.logs().filter((line) => line.code === 'EVENTS_DROPPED'),
            ).toHaveLength(ok ? 1 : 0);
          }
          vi.advanceTimersByTime(2000);
          await flushMicrotasks();
          expect(
            h.logs().filter((line) => line.msg === 'request timed out'),
          ).toHaveLength(elapsed < 1000 ? 0 : 1);
          expect(
            messagesOf(server).filter((sent) => sent.type === 'cancel'),
          ).toHaveLength(0);
          await h.executor.close();
        });
      },
    );

    test('does not deliver an expired buffered request even when its timer is delayed', async () => {
      await withClocks(async (clock) => {
        const h = harness({ timeoutMs: 5000 });
        const startPromise = h.executor.start(h.receive);
        const server = serverAt(h, 0);
        const outcome = h.executor.execute(request());

        clock.monotonic = 2000;
        clock.wall += jump;
        server.send(readyMessage(1000));
        await startPromise;

        expect(failureOf(await outcome).code).toBe('FRAMEWORK_TIMEOUT');
        expect(requestMessages(server)).toHaveLength(0);
        expect(
          h.logs().filter((line) => line.msg === 'request timed out'),
        ).toHaveLength(1);
        await h.executor.close();
      });
    });

    test('replays only the tightened remaining budget and expires on the rearmed timer', async () => {
      await withClocks(async (clock) => {
        const h = harness({ timeoutMs: 5000 });
        const first = await started(h, 1000);
        const outcome = h.executor.execute(request({ timeoutMs: 800 }));
        let settled = false;
        void outcome.then((value) => {
          settled = true;
          return value;
        });
        expect(requestMessages(first)[0]?.timeoutMs).toBe(800);

        clock.monotonic = 1100;
        clock.wall += jump;
        first.crash();
        await advanceTimersByTime(1);
        const second = serverAt(h, 1);
        second.send(readyMessage(400));

        expect(requestMessages(second)[0]).toMatchObject({
          replayCount: 1,
          timeoutMs: 300,
        });
        expect(
          h.logs().find((line) => line.msg === 'request replayed'),
        ).toMatchObject({ receivedAt: 1_700_000_000_000, durationMs: 100 });

        clock.monotonic = 1399;
        vi.advanceTimersByTime(299);
        await flushMicrotasks();
        expect(settled).toBe(false);

        clock.monotonic = 1400;
        vi.advanceTimersByTime(1);
        expect(failureOf(await outcome).code).toBe('FRAMEWORK_TIMEOUT');
        expect(messagesOf(second)).toContainEqual({
          type: 'cancel',
          requestId: 'req-1',
          attemptId: 1,
          code: 'FRAMEWORK_TIMEOUT',
        });
        expect(
          h.logs().find((line) => line.msg === 'request timed out'),
        ).toMatchObject({ durationMs: 400 });
        await h.executor.close();
      });
    });
  });
});
