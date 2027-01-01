import type { Logger } from '@fokink/mud-core';

export interface TelnetTransportOptions {
  /** Integer in [0, 65535]. The default, 0, lets the OS assign a port. */
  port?: number;
  /** Nonempty listen address; defaults to loopback (127.0.0.1). */
  hostname?: string;
  /** Positive payload byte limit in either direction, before IAC escaping. */
  maxMessageBytes?: number;
  /** Seconds without reading or writing bytes; 0 disables the idle timeout. */
  idleTimeoutSeconds?: number;
  /** Per-frame deadline from enqueue, in (0, 2^31−1] ms or Infinity. */
  sendTimeoutMs?: number;
  /** Maximum unsettled frames per connection, including a partially written head. */
  maxQueuedFrames?: number;
  /** Unsettled payload bytes per connection; must cover maxMessageBytes. */
  maxQueuedBytes?: number;
  /** Without a logger the transport emits no diagnostics. */
  logger?: Logger;
}

export type TelnetTransportSettings = Readonly<
  Required<Omit<TelnetTransportOptions, 'logger'>>
>;

// Bun clamps longer setTimeout delays to 1 ms.
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export function resolveTelnetTransportSettings({
  port = 0,
  hostname = '127.0.0.1',
  maxMessageBytes = 1024 * 1024,
  idleTimeoutSeconds = 30,
  sendTimeoutMs = 30_000,
  maxQueuedFrames = 1024,
  maxQueuedBytes = Math.max(4 * 1024 * 1024, maxMessageBytes),
}: TelnetTransportOptions): TelnetTransportSettings {
  checkNumber(
    port,
    'port',
    'an integer between 0 and 65535',
    Number.isInteger(port) && port >= 0 && port <= 65_535,
  );
  if (typeof hostname !== 'string') {
    throw new TypeError(
      `hostname must be a non-empty string, got ${String(hostname)}`,
    );
  }
  if (hostname.length === 0) {
    throw new RangeError('hostname must be a non-empty string, got ""');
  }
  checkNumber(
    idleTimeoutSeconds,
    'idleTimeoutSeconds',
    'a non-negative integer',
    Number.isInteger(idleTimeoutSeconds) && idleTimeoutSeconds >= 0,
  );
  checkNumber(
    sendTimeoutMs,
    'sendTimeoutMs',
    `a positive number no greater than ${MAX_TIMER_DELAY_MS}, or Infinity`,
    sendTimeoutMs === Number.POSITIVE_INFINITY ||
      (typeof sendTimeoutMs === 'number' &&
        sendTimeoutMs > 0 &&
        sendTimeoutMs <= MAX_TIMER_DELAY_MS),
  );
  checkPositiveInteger(maxMessageBytes, 'maxMessageBytes');
  checkPositiveInteger(maxQueuedFrames, 'maxQueuedFrames');
  checkPositiveInteger(maxQueuedBytes, 'maxQueuedBytes');
  if (maxQueuedBytes < maxMessageBytes) {
    throw new RangeError(
      `maxQueuedBytes (${maxQueuedBytes}) must be at least maxMessageBytes (${maxMessageBytes})`,
    );
  }
  return {
    port,
    hostname,
    maxMessageBytes,
    idleTimeoutSeconds,
    sendTimeoutMs,
    maxQueuedFrames,
    maxQueuedBytes,
  };
}

function checkPositiveInteger(value: number, name: string): void {
  checkNumber(
    value,
    name,
    'a positive integer',
    Number.isInteger(value) && value > 0,
  );
}

function checkNumber(
  value: unknown,
  name: string,
  expected: string,
  valid: boolean,
): void {
  if (typeof value !== 'number') {
    throw new TypeError(`${name} must be ${expected}, got ${String(value)}`);
  }
  if (!valid) {
    throw new RangeError(`${name} must be ${expected}, got ${String(value)}`);
  }
}
