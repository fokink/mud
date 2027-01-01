import { isRecord } from './json.ts';

/**
 * A bind retry must reclaim the same port after its owner stops. On Linux the
 * whole 127/8 is loopback, so encode the worker PID outside 127.0/16 to keep
 * other workers' port-zero listeners from taking it during that gap.
 */
export function rebindHostname(): string {
  if (process.platform !== 'linux') return '127.0.0.1';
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
