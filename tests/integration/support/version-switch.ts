import { callOnSocket } from './two-process-harness.ts';
import type { LogCapture } from './two-process-harness.ts';

/** Probe the original connection, not a new connection to the same Portal. */
export function echoOnSocket(socket: WebSocket, id: string, timeoutMs: number) {
  return callOnSocket(socket, { id, method: 'echo', payload: id }, timeoutMs);
}

/** Match the exact message and keep every occurrence in emission order. */
export function pidsOf(logs: LogCapture, msg: string): number[] {
  const pids: number[] = [];
  for (const line of logs.lines) {
    const pid = line.pid;
    if (line.msg === msg && typeof pid === 'number') {
      pids.push(pid);
    }
  }
  return pids;
}

export function lastPid(logs: LogCapture, msg: string): number {
  const pid = pidsOf(logs, msg).at(-1);
  if (pid === undefined) {
    throw new Error(`no "${msg}" log line carried a pid`);
  }
  return pid;
}

/** A missing or repeated diagnostic is a test failure. */
export function lineOf(logs: LogCapture, msg: string): Record<string, unknown> {
  const found = logs.lines.filter((line) => line.msg === msg);
  const [only] = found;
  if (found.length !== 1 || only === undefined) {
    throw new Error(`expected exactly one "${msg}" line, got ${found.length}`);
  }
  return only;
}
