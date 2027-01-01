import { expect, test } from 'bun:test';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  advanceTimersByTime,
  tempDatabase,
  withFakeTimers,
} from '@fokink/mud-test-support';

import { stopGenerators } from '../../../game/load/orchestrator.ts';
import { portalStopBudgetMs } from '../../../game/support.ts';

test('generator cleanup reports only PIDs that outlast both signal waits', async () => {
  await withFakeTimers(async () => {
    const signals: string[] = [];
    const generators = [123, 456, 789].map((pid, index) => {
      const status = { exited: false };
      const exit = Promise.withResolvers<number>();
      return {
        plan: { index },
        child: {
          pid,
          kill(signal: string | number = 'SIGTERM') {
            signals.push(`${pid}:${signal}`);
            if (pid === 123 || (pid === 456 && signal === 'SIGKILL')) {
              status.exited = true;
              exit.resolve(0);
            }
          },
        },
        exited: exit.promise,
        status,
      };
    });
    const stopping = stopGenerators(generators);
    await advanceTimersByTime(2999);
    expect(signals).toEqual(['123:SIGTERM', '456:SIGTERM', '789:SIGTERM']);
    await advanceTimersByTime(1);
    expect(signals.slice(3)).toEqual(['456:SIGKILL', '789:SIGKILL']);
    await advanceTimersByTime(3000);
    expect(await stopping).toEqual([789]);
  });
});

const loadTimeoutMs = portalStopBudgetMs() + 35_000;

test.each([
  { external: false, keep: false },
  { external: true, keep: false },
  { external: true, keep: true },
])(
  'load retains scratch and reports setup and surviving generator failures (external=$external, keep=$keep)',
  ({ external, keep }) => {
    const sandbox = tempDatabase();
    try {
      const child = Bun.spawnSync({
        cmd: [
          process.execPath,
          '--no-env-file',
          '--preload',
          join(import.meta.dir, '../fixtures/load-stuck-generator.ts'),
          join(import.meta.dir, '../../../game/load/index.ts'),
        ],
        env: {
          TMPDIR: sandbox.directory,
          LOAD_CLIENTS: '1',
          LOAD_GENERATORS: '1',
          LOAD_KEEP: keep ? '1' : '0',
          LOAD_URL: external ? 'ws://127.0.0.1:1/' : '',
          LOAD_SERVER_STATS: '0',
        },
        timeout: loadTimeoutMs,
      });
      const output = child.stdout.toString();
      const reason = 'generator pid(s) 9876 did not exit';
      expect(child.exitCode).toBe(1);
      expect(child.stderr.toString()).toBe(
        `load benchmark failed: injected generator setup failure; load benchmark cleanup failed: ${reason}\n`,
      );
      const retained = readdirSync(sandbox.directory);
      expect(retained).toHaveLength(1);
      const scratch = join(sandbox.directory, retained[0]);
      expect(output).toContain(
        `cleanup: kept ${scratch} (${keep ? 'LOAD_KEEP=1; ' : ''}${reason})`,
      );
      expect(existsSync(join(scratch, 'results'))).toBe(true);
      expect(existsSync(join(scratch, 'data'))).toBe(!external);
      expect(output).not.toContain('summary:');
    } finally {
      sandbox.remove();
    }
  },
  loadTimeoutMs + 1000,
);
