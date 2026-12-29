import type { ServerRuntimeOptions } from '../../src/server/server-process-options.ts';
import { runServerProcess } from '../../src/server/server-process.ts';

// Exercise the production entry without exposing internal overrides to callers.
// Real child processes load this module too, so keep it independent of bun:test.
export const runServerProcessWithTestOptions: (
  options: ServerRuntimeOptions,
) => Promise<void> = runServerProcess;
