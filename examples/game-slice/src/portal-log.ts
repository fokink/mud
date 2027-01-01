/**
 * Parsing for the Portal's own stdout lines. Shared by the Portal (which taps
 * its executor log to learn the Server pid) and the hot-switch drill (which
 * reads the addresses and pids), so the two cannot drift on the message names.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type PortalLine =
  | { readonly kind: 'listening'; readonly url: string }
  | { readonly kind: 'control'; readonly url: string }
  | {
      readonly kind: 'server-pid';
      readonly pid: number;
      readonly granted: boolean;
    };

/** Only the executor's post-grant lines identify the serving generation. */
export function serverPidOf(line: string): number | undefined {
  const parsed = parsePortalLine(line);
  return parsed?.kind === 'server-pid' && parsed.granted
    ? parsed.pid
    : undefined;
}

export function parsePortalLine(line: string): PortalLine | undefined {
  const listening = /^portal: listening on (ws:\/\/\S+)$/.exec(line);
  if (listening !== null) {
    return { kind: 'listening', url: listening[1] };
  }
  const control = /^portal: control on (http:\/\/\S+)$/.exec(line);
  if (control !== null) {
    return { kind: 'control', url: control[1] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) {
    return undefined;
  }
  const granted =
    parsed.msg === 'server ready' || parsed.msg === 'replacement server ready';
  // The Server's own line may arrive before permission or even after the
  // executor's line. It identifies a process to reap, not a change of route.
  if (!granted && parsed.msg !== 'server process ready') return undefined;
  const pid = parsed.pid;
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0
    ? { kind: 'server-pid', pid, granted }
    : undefined;
}
