import { describe, expect, test, vi } from 'bun:test';

import {
  withDeadline,
  advanceTimersByTime,
  isRecord,
  rejectionOf,
  throwingLogger,
  tick,
} from 'mud-framework-test-support';

import { createProcessChannel } from '../../src/ipc/bun-child.ts';
import type { IpcChannel } from '../../src/ipc/channel.ts';
import { createJsonLogger } from '../../src/logging/json-logger.ts';
import { ServerChannelClosedError } from '../../src/server/server-process.ts';
import { BusinessError } from '../../src/shared/wire-codes.ts';
import { createInMemoryChannelPair } from '../fixtures/in-memory-channel.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { flushMicrotasks, flushUntil } from '../support/ipc-messages.ts';
import { runServerProcessWithTestOptions } from '../support/run-server-process.ts';
import {
  echoRegistration,
  fieldsOf,
  parseLine,
  received,
  requestMessage,
  results,
  sendRaw,
  startServer,
  startStuckServer,
} from '../support/server-process.ts';

describe('createProcessChannel singleton', () => {
  test('refuses a second channel in the same process', () => {
    // `process.send` and the `message`/`disconnect` events are process-global,
    // so a second channel would add a second listener and deliver every inbound
    // message to both — two Servers executing the same request.
    //
    // `bun test` has no `process.send`, so construction logs `IPC_UNAVAILABLE`;
    // a throwing logger proves that warn cannot change the singleton result.
    createProcessChannel({ logger: throwingLogger() });

    expect(() => createProcessChannel({ logger: throwingLogger() })).toThrow(
      /already exists/,
    );
  });
});

/**
 * A running Server whose link close always throws, as an injected channel
 * may. `readParentPid` turns on the parent-liveness poll.
 */
function serverWithRefusingClose(readParentPid?: () => number) {
  const [portal, serverChannel] = createInMemoryChannelPair();
  portal.onMessage((raw) => {
    if (isRecord(raw) && raw.type === 'prepared') {
      portal.send({ type: 'activate' });
    }
  });
  const lines: string[] = [];
  let closes = 0;
  const channel: IpcChannel = {
    send: (message) => serverChannel.send(message),
    onMessage: (handler) => serverChannel.onMessage(handler),
    onClose: (handler) => serverChannel.onClose(handler),
    close: (reason) => {
      closes += 1;
      serverChannel.close(reason);
      throw new Error('the portal link refused to close');
    },
  };
  const done = runServerProcessWithTestOptions({
    createBackend: () => new MemoryStorageBackend(),
    extensions: [{ name: 'echo', register: echoRegistration }],
    timeoutMs: 1000,
    logger: createJsonLogger({ sink: (line) => lines.push(line) }),
    channel,
    parentCheckIntervalMs: readParentPid === undefined ? 0 : 5,
    readParentPid,
  });
  portal.send({ type: 'hello' });
  return {
    portal,
    done,
    logs: () => lines.map(parseLine),
    closes: () => closes,
  };
}

describe('runServerProcess lifecycle', () => {
  test('rejects when the link closes without shutdown', async () => {
    const harness = startServer({
      extensions: [{ name: 'echo', register: echoRegistration }],
    });
    await tick();

    harness.portal.close('portal gone');

    const error = await rejectionOf(harness.done);
    if (!(error instanceof ServerChannelClosedError)) {
      throw new Error(`expected ServerChannelClosedError, got ${error.name}`);
    }
    expect(error.reason).toBe('portal gone');
  });

  test('logs a warning for an invalid message and keeps running', async () => {
    const harness = startServer({
      extensions: [{ name: 'echo', register: echoRegistration }],
    });
    await tick();

    sendRaw(harness.portal, { type: 'nonsense' });
    sendRaw(harness.portal, { type: 'request' });
    harness.portal.send(requestMessage());
    await tick();

    expect(results(harness.messages)).toEqual([
      {
        type: 'result',
        requestId: 'req-1',
        attemptId: 1,
        ok: true,
        result: 'hi',
      },
    ]);
    const rejected = harness
      .logs()
      .filter((line) => line.code === 'INVALID_IPC_MESSAGE');
    expect(rejected).toHaveLength(2);
    expect(rejected[0]?.reason).toContain('nonsense');
    await harness.stop();
  });

  test('logs a business refusal at warn and a framework failure at error', async () => {
    const harness = startServer({
      extensions: [
        {
          name: 'failures',
          register: (dispatcher) => {
            dispatcher.register(
              'denied',
              () =>
                Promise.reject(
                  new BusinessError('PLAYER_NOT_FOUND', 'no such player'),
                ),
              { access: 'public' },
            );
            dispatcher.register(
              'explode',
              () => Promise.reject(new Error('internal boom')),
              { access: 'public' },
            );
          },
        },
      ],
    });
    await tick();

    harness.portal.send(requestMessage({ method: 'denied' }));
    harness.portal.send(
      requestMessage({ requestId: 'req-2', attemptId: 2, method: 'explode' }),
    );
    await tick();

    // An expected business refusal must not be recorded at error
    // level. `PLAYER_NOT_FOUND` is not a framework code, so it is a refusal.
    const failures = harness
      .logs()
      .filter((line) => line.msg === 'request failed');
    expect(failures.map((line) => [line.code, line.level])).toEqual([
      ['PLAYER_NOT_FOUND', 'warn'],
      ['INTERNAL_ERROR', 'error'],
    ]);
    await harness.stop();
  });

  test('aborts within a fixed short budget when the channel closes with a stuck handler', async () => {
    // The bug this covers: the abort budget was `2 * timeoutMs`, which is four
    // minutes at `timeoutMs = 60s`. A Portal that died is not waiting for this
    // process, and every extra second is a second of two writers.
    vi.useFakeTimers();
    try {
      const { harness, release } = startStuckServer({
        timeoutMs: 60_000,
        abortTimeoutMs: 20,
      });
      await flushUntil(
        () => received(harness.messages).at(-1)?.type === 'ready',
      );

      harness.portal.send(requestMessage({ method: 'stuck' }));
      await flushMicrotasks();
      harness.portal.close('portal died');

      const failure = rejectionOf(harness.done);
      await advanceTimersByTime(20);
      const error = await failure;

      expect(error).toBeInstanceOf(ServerChannelClosedError);
      const drainTimeouts = harness
        .logs()
        .filter((line) => line.code === 'SHUTDOWN_DRAIN_TIMEOUT');
      expect(drainTimeouts).toHaveLength(1);
      expect(drainTimeouts[0]?.timeoutMs).toBe(20);
      release.resolve();
      await flushMicrotasks();
    } finally {
      vi.useRealTimers();
    }
  });

  test('a throwing channel close during abort still rejects run() instead of hanging', async () => {
    // The parent is gone but the link is still open, so the abort's own close
    // is the one that has to end the process.
    let parentPid = 1000;
    vi.useFakeTimers();
    try {
      const server = serverWithRefusingClose(() => parentPid);
      await flushMicrotasks();
      parentPid = 2000;
      const failure = rejectionOf(server.done);
      vi.advanceTimersByTime(5);
      const error = await failure;

      expect(error).toBeInstanceOf(ServerChannelClosedError);
      const logged = server
        .logs()
        .filter((line) => line.code === 'IPC_CLOSE_FAILED');
      expect(logged).toEqual([
        expect.objectContaining({ level: 'error', stage: 'abort' }),
      ]);
      expect(fieldsOf(logged[0])).toEqual(['code', 'reason', 'stage']);
      expect(logged[0]?.reason).toContain('refused to close');
    } finally {
      vi.useRealTimers();
    }
  });

  test('does not close a link Portal closed before the abort', async () => {
    const server = serverWithRefusingClose();
    await tick();

    server.portal.close('portal died');
    const error = await withDeadline(
      rejectionOf(server.done),
      1000,
      'run() did not settle after the link closed',
    );

    expect(error).toBeInstanceOf(ServerChannelClosedError);
    // Closing it again could only report a failure that did not happen.
    expect(server.closes()).toBe(0);
    expect(
      server.logs().filter((line) => line.code === 'IPC_CLOSE_FAILED'),
    ).toEqual([]);
  });

  test('a throwing channel close at the end of a shutdown still resolves run()', async () => {
    const server = serverWithRefusingClose();
    await tick();

    server.portal.send({ type: 'shutdown', timeoutMs: 1000 });
    await withDeadline(
      server.done,
      1000,
      'run() did not resolve after a throwing channel close',
    );

    const logs = server.logs();
    const failures = logs.filter((line) => line.code === 'IPC_CLOSE_FAILED');
    expect(failures).toEqual([
      expect.objectContaining({ level: 'error', stage: 'shutdown' }),
    ]);
    expect(fieldsOf(failures[0])).toEqual(['code', 'reason', 'stage']);
    // A link that would not close is not the shutdown flow failing: the flow
    // still ends the way an orderly shutdown does.
    expect(logs.filter((line) => line.code === 'SHUTDOWN_FAILED')).toEqual([]);
    expect(
      logs.filter((line) => line.msg === 'server process stopped'),
    ).toHaveLength(1);
  });

  test('aborts when the parent process is gone', async () => {
    // `disconnect` does not fire for an abrupt parent death, so the poll is the
    // only signal an orphan gets; without it the process keeps writing.
    let parentPid = 1000;
    vi.useFakeTimers();
    try {
      const harness = startServer({
        extensions: [{ name: 'echo', register: echoRegistration }],
        parentCheckIntervalMs: 10,
        readParentPid: () => parentPid,
      });
      await flushUntil(
        () => received(harness.messages).at(-1)?.type === 'ready',
      );
      parentPid = 2000;
      const failure = rejectionOf(harness.done);
      vi.advanceTimersByTime(10);
      const error = await failure;

      expect(error).toBeInstanceOf(ServerChannelClosedError);
      expect(error.message).toContain('parent process is gone');
      const logged = harness
        .logs()
        .filter((line) => line.code === 'IPC_PARENT_GONE');
      expect(logged).toHaveLength(1);
      expect(logged[0]?.level).toBe('error');
    } finally {
      vi.useRealTimers();
    }
  });
});
