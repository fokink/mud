import { expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  isProcessAlive,
  rebindHostname,
  rejectionOf,
  tempDatabase,
} from '@fokink/mud-test-support';

import { portalData } from '../../game/cleanup.ts';
import { portalStopBudgetMs, startPortal } from '../../game/support.ts';
import { startSwitchPortal } from '../../game/switch/support.ts';

const entry = join(import.meta.dir, 'fixtures', 'unready-portal.ts');

test('a rejected spawn has no writer and releases the temporary directory', async () => {
  const database = tempDatabase();
  try {
    const error = await rejectionOf(
      startPortal({
        entry: 'invalid\0entry',
        data: portalData(database.directory),
        requestTimeoutMs: 5000,
        readyTimeoutMs: 1000,
      }),
    );
    expect(error.cause).toBeInstanceOf(TypeError);
    expect(error.message).toContain(`removed data dir ${database.directory}`);
    expect(existsSync(database.directory)).toBe(false);
  } finally {
    database.remove();
  }
});

test('a failed switch run keeps its scene even after an unforced zero exit', async () => {
  const database = tempDatabase();
  const empty = join(database.directory, 'empty.ts');
  try {
    writeFileSync(empty, '');
    const error = await rejectionOf(
      startSwitchPortal({
        entry: empty,
        data: portalData(database.directory, {
          keepReason: () => 'the run failed',
        }),
        requestTimeoutMs: 5000,
      }),
    );
    expect(error.message).toContain('stdout closed before readiness');
    expect(error.message).toContain(
      `kept data dir ${database.directory} (the run failed)`,
    );
    expect(existsSync(empty)).toBe(true);
  } finally {
    database.remove();
  }
});

test('a cleanup failure reports both causes and keeps the directory', async () => {
  const database = tempDatabase();
  const empty = join(database.directory, 'empty.ts');
  const failure = new Error('cannot finish cleanup');
  try {
    writeFileSync(empty, '');
    const error = await rejectionOf(
      startPortal({
        entry: empty,
        data: portalData(database.directory, {
          afterStop() {
            throw failure;
          },
        }),
        requestTimeoutMs: 5000,
        readyTimeoutMs: 1000,
      }),
    );
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.message).toContain('stdout closed before readiness');
    expect(error.message).toContain(failure.message);
    expect(error.message).toContain(`kept data dir ${database.directory}`);
    expect(existsSync(empty)).toBe(true);
  } finally {
    database.remove();
  }
});

test.each(['clean', 'orphan'])(
  '%s shutdown after a missing control line',
  async (mode) => {
    const root = mkdtempSync(join(tmpdir(), 'mud-portal-start-'));
    const dataDirectory = mkdtempSync(join(root, 'data-'));
    const hostname = rebindHostname();
    const probe = join(root, 'probe');
    // Own the orphan here so we can reap it even when the regression returns.
    const orphan =
      mode === 'orphan'
        ? Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'])
        : undefined;
    try {
      let portal: Awaited<ReturnType<typeof startPortal>> | undefined;
      let failure: unknown;
      try {
        portal = await startPortal({
          entry,
          data: portalData(dataDirectory),
          requestTimeoutMs: 5000,
          readyTimeoutMs: 1000,
          extraEnv: {
            GAME_SLICE_CONTROL: 'health',
            PROBE_FILE: probe,
            PROBE_HOST: hostname,
            ORPHAN_PID: orphan?.pid.toString() ?? '',
          },
        });
      } catch (error) {
        failure = error;
      }
      if (portal !== undefined) {
        // Keep an unexpected successful handle so this test cannot leak the
        // Portal or Server when the fixture starts emitting a control line.
        const stopped = await portal.stop();
        expect(stopped.dataCleanup).toContain(
          `${mode === 'clean' ? 'removed' : 'kept'} data dir ${dataDirectory}`,
        );
        expect(existsSync(dataDirectory)).toBe(mode !== 'clean');
        throw new Error('expected startPortal to reject after missing control');
      }
      if (!(failure instanceof Error)) {
        throw new Error(`non-Error rejection: ${String(failure)}`);
      }
      const error = failure;
      expect(error.message).toContain(
        'portal listening and control lines within 1000ms',
      );
      const [portalPid, serverPid, port] = readFileSync(probe, 'utf8')
        .split(' ')
        .map(Number);
      expect(isProcessAlive(portalPid)).toBe(false);
      expect(isProcessAlive(serverPid)).toBe(false);
      const rebound = Bun.serve({
        hostname,
        port,
        fetch: () => new Response(),
      });
      try {
        expect(rebound.port).toBe(port);
      } finally {
        await rebound.stop(true);
      }
      if (mode === 'clean') {
        expect(existsSync(dataDirectory)).toBe(false);
        expect(error.message).toContain(`removed data dir ${dataDirectory}`);
      } else {
        expect(existsSync(dataDirectory)).toBe(true);
        expect(error.message).toContain(`kept data dir ${dataDirectory}`);
        expect(error.message).toContain('forced');
      }
    } finally {
      if (orphan) {
        orphan.kill('SIGKILL');
        await orphan.exited;
      }
      rmSync(root, { recursive: true, force: true });
    }
  },
  // A graceful Portal stop may consume the full close/drain budget.
  portalStopBudgetMs() + 5_000,
);
