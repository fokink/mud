import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';

import { rejectionOf } from 'mud-framework-test-support';

import { ServerChannelClosedError } from '../../src/server/server-process.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { flushMicrotasks } from '../support/ipc-messages.ts';
import {
  activate,
  activationHarness,
  hello,
  types,
} from '../support/server-process.activation.ts';
import { fieldsOf } from '../support/server-process.ts';

describe('parent liveness before ready', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('rejects within a bounded time when the parent disappears while prepared', async () => {
    let parentPid = 1000;
    const h = activationHarness({
      parentCheckIntervalMs: 5,
      readParentPid: () => parentPid,
    });

    hello(h);
    expect(h.created()).toBe(0);

    parentPid = 2000;
    vi.advanceTimersByTime(5);
    const error = await rejectionOf(h.done);

    if (!(error instanceof ServerChannelClosedError)) {
      throw new Error(`expected ServerChannelClosedError, got ${error.name}`);
    }
    expect(error.message).toContain('parent process is gone');
    // Prepare holds no storage, so a parent that vanished cannot
    // leave a writer behind — and the process must not keep running either.
    expect(h.created()).toBe(0);
    const logged = h.logs().filter((line) => line.code === 'IPC_PARENT_GONE');
    expect(logged).toHaveLength(1);
  });

  test('still rejects when the parent disappears while prepared and closing the link throws', async () => {
    let parentPid = 1000;
    const h = activationHarness({
      parentCheckIntervalMs: 5,
      readParentPid: () => parentPid,
      wrapChannel: (channel) => ({
        ...channel,
        close: (reason) => {
          channel.close(reason);
          throw new Error('the portal link refused to close');
        },
      }),
    });

    hello(h);
    parentPid = 2000;
    vi.advanceTimersByTime(5);
    const error = await rejectionOf(h.done);

    expect(error).toBeInstanceOf(ServerChannelClosedError);
    expect(error.message).toContain('parent process is gone');
    // Recorded, not thrown: the poll runs in a timer, where a throw escapes as
    // an uncaught exception. One line: the run's own cleanup does not close
    // the link a second time.
    const failures = h
      .logs()
      .filter((line) => line.code === 'IPC_CLOSE_FAILED');
    expect(failures).toEqual([
      expect.objectContaining({ level: 'error', stage: 'abort' }),
    ]);
    expect(fieldsOf(failures[0])).toEqual(['code', 'reason', 'stage']);
    expect(failures[0]?.reason).toContain('refused to close');
  });

  test('closes the backend it just opened when the parent disappears during the start', async () => {
    let parentPid = 1000;
    const gate = Promise.withResolvers<void>();
    const backend = new MemoryStorageBackend();
    const h = activationHarness({
      createBackend: async () => {
        await gate.promise;
        return backend;
      },
      parentCheckIntervalMs: 5,
      readParentPid: () => parentPid,
    });

    hello(h);
    activate(h);
    await flushMicrotasks();
    parentPid = 2000;
    // The poll must fire before the backend finishes opening.
    vi.advanceTimersByTime(5);
    expect(h.logs().some((line) => line.code === 'IPC_PARENT_GONE')).toBe(true);
    gate.resolve();

    const error = await rejectionOf(h.done);
    expect(error).toBeInstanceOf(ServerChannelClosedError);
    // No `ready`: there is no Portal left to announce it to.
    expect(types(h)).toEqual(['prepared']);
    expect(() => backend.transaction(() => Promise.resolve())).toThrow(
      /storage backend is closed/,
    );
  });

  test('takes the parent baseline before buffered handshake messages are replayed', async () => {
    // A `hello` that arrived before the Server registered its handler is
    // replayed during registration; a Portal answering `prepared` at once
    // activates the start inside that replay, and the parent changes while
    // the backend is still being created.
    let parentPid = 1000;
    const gate = Promise.withResolvers<void>();
    const backend = new MemoryStorageBackend();
    const h = activationHarness({
      buffered: [{ type: 'hello' }],
      respond: (message, portal) => {
        if (message.type === 'prepared') {
          portal.send({ type: 'activate' });
        }
      },
      createBackend: async () => {
        parentPid = 2000;
        await gate.promise;
        return backend;
      },
      parentCheckIntervalMs: 5,
      readParentPid: () => parentPid,
    });

    try {
      await flushMicrotasks();
      vi.advanceTimersByTime(5);
      expect(h.logs().some((line) => line.code === 'IPC_PARENT_GONE')).toBe(
        true,
      );
    } finally {
      gate.resolve();
    }

    const error = await rejectionOf(h.done);
    expect(error).toBeInstanceOf(ServerChannelClosedError);
    expect(types(h)).toEqual(['prepared']);
    expect(() => backend.transaction(() => Promise.resolve())).toThrow(
      /storage backend is closed/,
    );
  });
});
