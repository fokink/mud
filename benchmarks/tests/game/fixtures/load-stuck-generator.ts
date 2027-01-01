import { mock, vi } from 'bun:test';

import * as orchestrator from '../../../game/load/orchestrator.ts';
import type { GeneratorPlan } from '../../../game/load/orchestrator.ts';

// Only the generator is synthetic. The CLI still owns the scratch tree and
// runs the actual TERM/KILL waits and both Portal cleanup paths.
await mock.module('../../../game/load/orchestrator.ts', () => ({
  ...orchestrator,
  spawnGenerator(plan: GeneratorPlan) {
    vi.useFakeTimers();
    return {
      plan,
      child: {
        pid: 9876,
        kill(signal: string) {
          setImmediate(() => {
            vi.advanceTimersByTime(3000);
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
