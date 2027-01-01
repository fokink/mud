import { isRecord } from './json.ts';

/**
 * Bind-retry tests require Linux's 127/8 loopback routing. Encode the worker
 * PID outside 127.0/16 so port-zero listeners on 127.0.0.1 and other workers
 * cannot claim the released address and port before the retry.
 */
export function rebindHostname(): string {
  const { pid } = process;
  return `127.${1 + (pid >>> 16)}.${(pid >>> 8) & 255}.${pid & 255}`;
}

/**
 * `process.kill(pid, 0)` is the only portable liveness probe: it throws ESRCH
 * for a reaped process. Anything else (EPERM included) means it still exists.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = isRecord(error) ? error.code : undefined;
    return code !== 'ESRCH';
  }
}
