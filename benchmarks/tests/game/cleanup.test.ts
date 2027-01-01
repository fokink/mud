import { describe, expect, test } from 'bun:test';

import { sleep, withDeadline } from '@fokink/mud-test-support';

import { portalStopFailed, shouldRemoveDataDir } from '../../game/cleanup.ts';
import { createPortalStop, serverReadyFromLine } from '../../game/support.ts';

describe('Server pids tracked for cleanup', () => {
  test.each([
    { msg: 'server process ready', pid: 42, authorized: false },
    { msg: 'server ready', pid: 42, authorized: true },
    { msg: 'replacement server ready', pid: 1234, authorized: true },
  ])('tracks a positive integer pid from $msg', ({ msg, pid, authorized }) => {
    expect(serverReadyFromLine(JSON.stringify({ msg, pid }))).toEqual({
      pid,
      authorized,
    });
  });

  test('ignores unrelated logs, malformed lines and invalid pids', () => {
    for (const line of [
      '{"msg":"server exited","pid":42}',
      '{"msg":"server ready","pid":42',
      '{"msg":"server ready"}',
      '{"msg":"server ready","pid":"42"}',
      '{"msg":"server ready","pid":0}',
      '{"msg":"server ready","pid":-1}',
      '{"msg":"server ready","pid":1.5}',
    ]) {
      expect(serverReadyFromLine(line)).toBeUndefined();
    }
  });
});

describe('benchmark data directory cleanup', () => {
  test('removes only after a confirmed clean stop with no survivors', () => {
    expect(
      shouldRemoveDataDir({
        stopFailed: false,
        survivors: [],
        keep: false,
      }),
    ).toBe(true);
  });

  test('keeps the directory when the stop was not confirmed', () => {
    expect(
      shouldRemoveDataDir({
        stopFailed: true,
        survivors: [],
        keep: false,
      }),
    ).toBe(false);
  });

  test('keeps the directory while any child pid survives', () => {
    expect(
      shouldRemoveDataDir({
        stopFailed: false,
        survivors: [1234],
        keep: false,
      }),
    ).toBe(false);
  });

  test('keeps the directory when the user asked to keep it', () => {
    expect(
      shouldRemoveDataDir({
        stopFailed: false,
        survivors: [],
        keep: true,
      }),
    ).toBe(false);
  });
});

describe('benchmark Portal stop classification', () => {
  test('a clean zero exit with no survivors is not a failure', () => {
    expect(
      portalStopFailed({ exitCode: 0, forced: false, survivors: [] }),
    ).toBe(false);
  });

  test('a non-zero exit keeps the directory', () => {
    expect(
      portalStopFailed({ exitCode: 1, forced: false, survivors: [] }),
    ).toBe(true);
  });

  test('an exit the bounded wait never observed keeps the directory', () => {
    expect(
      portalStopFailed({ exitCode: undefined, forced: false, survivors: [] }),
    ).toBe(true);
  });

  test('a signal exit with no survivors still keeps the directory', () => {
    const stopFailed = portalStopFailed({
      exitCode: null,
      forced: false,
      survivors: [],
    });
    expect(stopFailed).toBe(true);
    expect(
      shouldRemoveDataDir({ stopFailed, survivors: [], keep: false }),
    ).toBe(false);
  });

  test('a forced stop is non-graceful even when nothing survived', () => {
    expect(
      portalStopFailed({ exitCode: null, forced: true, survivors: [] }),
    ).toBe(true);
  });

  test('a survivor keeps the directory', () => {
    expect(
      portalStopFailed({ exitCode: 0, forced: false, survivors: [1234] }),
    ).toBe(true);
  });
});

test('the final PID from stdout is reaped before survivors are classified', async () => {
  const orphan = Bun.spawn([
    process.execPath,
    '-e',
    'setInterval(() => {}, 1000)',
  ]);
  const seen = new Set<number>();
  const stdout = sleep(20).then(() => {
    seen.add(orphan.pid);
    return undefined;
  });
  try {
    const stop = createPortalStop(
      { kill: () => undefined, exited: Promise.resolve(0) },
      seen,
      stdout,
    );
    expect(await stop()).toEqual({
      exitCode: 0,
      forced: true,
      serverPids: [orphan.pid],
      survivors: [],
    });
  } finally {
    if (orphan.exitCode === null) orphan.kill('SIGKILL');
    await orphan.exited;
  }
});

test('an immediate stop cancels the pending 2s drain timeout, allowing process exit', async () => {
  const child = Bun.spawn([
    process.execPath,
    '-e',
    `
    import {createPortalStop} from './benchmarks/game/support.ts';
    const stop = createPortalStop({kill(){}, exited:Promise.resolve(0)}, new Set(), Promise.resolve());
    await stop();
  `,
  ]);
  try {
    expect(
      await withDeadline(
        child.exited,
        1500,
        'process exit after immediate drain',
      ),
    ).toBe(0);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
});
