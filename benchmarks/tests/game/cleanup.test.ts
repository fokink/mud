import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { sleep, tempDatabase, withDeadline } from '@fokink/mud-test-support';

import {
  combineCleanupFailures,
  portalData,
  portalStopFailed,
} from '../../game/cleanup.ts';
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
  const clean = { exitCode: 0, forced: false, survivors: [], keep: undefined };
  test.each([
    { ...clean, removed: true },
    { ...clean, exitCode: undefined, removed: false },
    { ...clean, exitCode: null, removed: false },
    { ...clean, exitCode: 1, removed: false },
    { ...clean, forced: true, removed: false },
    { ...clean, survivors: [1234], removed: false },
    { ...clean, keep: 'BENCH_KEEP=1', removed: false },
  ])(
    'classifies the stop before touching data: %j',
    ({ keep, removed, ...stop }) => {
      const database = tempDatabase();
      try {
        const data = portalData(database.directory, { keepReason: () => keep });
        const disposition = data.cleanup(stop);
        expect(disposition).toContain(
          `${removed ? 'removed' : 'kept'} data dir ${database.directory}`,
        );
        expect(existsSync(database.directory)).toBe(!removed);
        if (keep !== undefined) expect(disposition).toContain(keep);
      } finally {
        database.remove();
      }
    },
  );
});

test('a cleanup failure reports the retained directory', () => {
  const database = tempDatabase();
  try {
    const data = portalData(database.directory, {
      afterStop() {
        throw new Error('counter read failed');
      },
    });
    expect(() =>
      data.cleanup({ exitCode: 0, forced: false, survivors: [] }),
    ).toThrow(
      `cleanup failed for data dir ${database.directory}: counter read failed; kept data dir ${database.directory}`,
    );
  } finally {
    database.remove();
  }
});

test('keeps both the run and unclaimed cleanup failures', () => {
  const runFailure = new Error('sender-sessions write failed');
  const cleanupFailure = new Error(
    'cleanup failed for data dir fixture-data: permission denied; kept data dir fixture-data',
  );
  const combined = combineCleanupFailures(runFailure, [cleanupFailure]);
  expect(combined).toBeInstanceOf(AggregateError);
  if (!(combined instanceof AggregateError)) return;
  expect(combined.message).toContain(runFailure.message);
  expect(combined.message).toContain(cleanupFailure.message);
  expect(combined.message).toContain('kept data dir fixture-data');
  expect(combined.errors).toEqual([runFailure, cleanupFailure]);
  expect(combineCleanupFailures(undefined, [cleanupFailure])).toBe(
    cleanupFailure,
  );
});

test('only the aggregate message flattens line breaks, preserving the original errors', () => {
  const primary = new TypeError('write\u2028failed');
  const cleanup = new Error('cleanup\u2029failed');
  expect(combineCleanupFailures(primary, [])).toBe(primary);
  const combined = combineCleanupFailures(primary, [cleanup]);
  expect(combined).toBeInstanceOf(AggregateError);
  if (!(combined instanceof AggregateError)) return;
  expect(combined.message).toBe('write failed; cleanup failed');
  expect(combined.errors).toHaveLength(2);
  expect(combined.errors[0]).toBe(primary);
  expect(combined.errors[1]).toBe(cleanup);
  expect(primary.message).toBe('write\u2028failed');
  expect(cleanup.message).toBe('cleanup\u2029failed');
});

test('a caught undefined remains the first cause, unlike an absent failure', () => {
  const cleanup = new Error('cleanup failed');
  const combined = combineCleanupFailures(undefined, [cleanup], true);
  expect(combined).toBeInstanceOf(AggregateError);
  if (!(combined instanceof AggregateError)) return;
  expect(combined.errors).toHaveLength(2);
  expect(combined.errors[0]).toBeUndefined();
  expect(combined.errors[1]).toBe(cleanup);
});

test.each([
  ['Error', 'sender-sessions.txt write failed'],
  ['undefined', 'undefined'],
])(
  'load reports a sender list write throwing %s and unclaimed scratch cleanup on one line',
  (reason, expected) => {
    const sandbox = tempDatabase();
    try {
      const child = Bun.spawnSync({
        cmd: [
          process.execPath,
          '--no-env-file',
          '--preload',
          join(import.meta.dir, 'fixtures/load-cleanup-failures.ts'),
          join(import.meta.dir, '../../game/load/index.ts'),
          reason,
        ],
        env: { TMPDIR: sandbox.directory, LOAD_SERVER_STATS: '1' },
        timeout: 3000,
      });
      expect(child.exitCode).toBe(1);
      const retained = readdirSync(sandbox.directory);
      expect(retained).toHaveLength(1);
      const scratch = join(sandbox.directory, retained[0]);
      expect(existsSync(join(scratch, 'data'))).toBe(true);
      expect(child.stderr.toString().replaceAll(scratch, '<scratch>')).toBe(
        `load benchmark failed: ${expected}; cleanup failed for <scratch>: cannot remove <scratch>; kept <scratch>\n`,
      );
    } finally {
      sandbox.remove();
    }
  },
);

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

test('a failed stdout drain keeps the scene even with a zero exit, once', async () => {
  const database = tempDatabase();
  try {
    const stop = createPortalStop(
      { kill: () => undefined, exited: Promise.resolve(0) },
      new Set(),
      Promise.reject(new Error('stdout failed')),
      portalData(database.directory),
    );
    const stopping = stop();
    expect(stop()).toBe(stopping);
    const result = await stopping;
    expect(result).toMatchObject({ exitCode: 0, forced: true, survivors: [] });
    expect(result.dataCleanup).toContain(`kept data dir ${database.directory}`);
    expect(result.dataCleanup).toContain('stdout drain');
    expect(existsSync(database.directory)).toBe(true);
  } finally {
    database.remove();
  }
});

test('the final PID from stdout is reaped before survivors are classified', async () => {
  const orphan = Bun.spawn([
    process.execPath,
    '-e',
    'setInterval(() => {}, 1000)',
  ]);
  const database = tempDatabase();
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
      portalData(database.directory),
    );
    expect(await stop()).toEqual({
      exitCode: 0,
      forced: true,
      serverPids: [orphan.pid],
      dataCleanup: `kept data dir ${database.directory} (forced stop or incomplete stdout drain)`,
      survivors: [],
    });
  } finally {
    if (orphan.exitCode === null) orphan.kill('SIGKILL');
    await orphan.exited;
    database.remove();
  }
});

test('an immediate stop cancels the pending 2s drain timeout, allowing process exit', async () => {
  const child = Bun.spawn([
    process.execPath,
    '-e',
    `
    import {createPortalStop} from './benchmarks/game/support.ts';
    import {portalData} from './benchmarks/game/cleanup.ts';
    const stop = createPortalStop(
      {kill(){}, exited:Promise.resolve(0)}, new Set(), Promise.resolve(),
      portalData('fixture-data', {keepReason: () => 'test'}),
    );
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
