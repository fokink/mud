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
    expect(await stopping).toEqual({ leftovers: [789], progressFailures: [] });
  });
});

const loadTimeoutMs = portalStopBudgetMs() + 35_000;

test.each([
  { external: false, keep: false, closeAfter: '' },
  { external: true, keep: false, closeAfter: '' },
  { external: true, keep: true, closeAfter: '' },
  { external: false, keep: false, closeAfter: 'spawn' },
  { external: true, keep: false, closeAfter: 'SIGTERM' },
  { external: true, keep: false, closeAfter: 'SIGKILL' },
])(
  'load retains scratch and reports setup and surviving generator failures (external=$external, keep=$keep, closeAfter=$closeAfter)',
  ({ external, keep, closeAfter }) => {
    const sandbox = tempDatabase();
    try {
      const child = Bun.spawnSync({
        cmd: [
          process.execPath,
          '--no-env-file',
          '--preload',
          join(import.meta.dir, '../fixtures/load-stuck-generator.ts'),
          join(import.meta.dir, '../../../game/load/index.ts'),
          closeAfter,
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
      const diagnostic = `load benchmark failed: injected generator setup failure; load benchmark cleanup failed: ${reason}`;
      const stderr = child.stderr.toString();
      if (closeAfter) {
        expect(stderr).toContain('waited for SIGTERM\nwaited for SIGKILL\n');
        expect(stderr).toContain(diagnostic);
        expect(stderr).toContain('EBADF');
      } else {
        expect(stderr).toBe(`${diagnostic}\n`);
      }
      const retained = readdirSync(sandbox.directory);
      expect(retained).toHaveLength(1);
      const scratch = join(sandbox.directory, retained[0]);
      if (!closeAfter) {
        expect(output).toContain(
          `cleanup: kept ${scratch} (${keep ? 'LOAD_KEEP=1; ' : ''}${reason})`,
        );
      }
      expect(existsSync(join(scratch, 'results'))).toBe(true);
      expect(existsSync(join(scratch, 'data'))).toBe(!external);
      expect(output).not.toContain('summary:');
    } finally {
      sandbox.remove();
    }
  },
  loadTimeoutMs + 1000,
);
