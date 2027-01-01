import { mock, vi } from 'bun:test';
import { closeSync, writeSync } from 'node:fs';

import * as orchestrator from '../../../game/load/orchestrator.ts';
import type { GeneratorPlan } from '../../../game/load/orchestrator.ts';

// Only the generator is synthetic. The CLI still owns the scratch tree and
// runs the actual TERM/KILL waits and both Portal cleanup paths.
await mock.module('../../../game/load/orchestrator.ts', () => ({
  ...orchestrator,
  spawnGenerator(plan: GeneratorPlan) {
    vi.useFakeTimers();
    // Break the child's real stdout before a chosen cleanup progress write.
    const closeAfter = process.argv[2];
    if (closeAfter === 'spawn') closeSync(1);
    return {
      plan,
      child: {
        pid: 9876,
        kill(signal: string) {
          setImmediate(() => {
            if (closeAfter === signal) closeSync(1);
            vi.advanceTimersByTime(3000);
            if (closeAfter) writeSync(2, `waited for ${signal}\n`);
            if (signal === 'SIGKILL') vi.useRealTimers();
          });
        },
      },
      ready: Promise.reject(new Error('injected generator setup failure')),
      exited: new Promise<number>(() => undefined),
      status: { exited: false },
    };
  },
}));
