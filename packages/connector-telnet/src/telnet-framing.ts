import { Buffer } from 'node:buffer';

const LF = 10;
const CR = 13;
const SE = 240;
const SB = 250;
const WILL = 251;
const WONT = 252;
const DO = 253;
const DONT = 254;
const IAC = 255;

export interface OutboundFrame {
  readonly wire: Uint8Array;
  readonly payloadBytes: number;
}

/** Snapshot the payload so a caller cannot change a line while it waits for drain. */
export function encodeLine(
  payload: string | Uint8Array,
  limit: number,
): OutboundFrame {
  const payloadBytes =
    typeof payload === 'string'
      ? Buffer.byteLength(payload)
      : payload.byteLength;
  if (payloadBytes > limit) {
    throw new Error(
      `payload of ${payloadBytes} bytes exceeds the ${limit} byte limit`,
    );
  }
  const bytes = typeof payload === 'string' ? Buffer.from(payload) : payload;
  if (bytes.includes(CR) || bytes.includes(LF)) {
    throw new Error('Telnet line payload must not contain CR or LF');
  }
  let escapes = 0;
  for (let i = bytes.indexOf(IAC); i !== -1; i = bytes.indexOf(IAC, i + 1)) {
    escapes++;
  }
  const wire = new Uint8Array(payloadBytes + escapes + 2);
  if (escapes === 0) {
    wire.set(bytes);
  } else {
    let offset = 0;
    for (const byte of bytes) {
      wire[offset++] = byte;
      if (byte === IAC) wire[offset++] = IAC;
    }
  }
  wire[wire.length - 2] = CR;
  wire[wire.length - 1] = LF;
  return { wire, payloadBytes };
}

type Mode =
  | 'data'
  | 'command'
  | 'sub'
  | 'sub-command'
  | typeof WILL
  | typeof DO
  | typeof WONT
  | typeof DONT;

type Input =
  | { kind: 'line'; payload: string }
  | { kind: 'reply'; frame: OutboundFrame }
  | { kind: 'oversize' };

const decoder = new TextDecoder();

/** One parser per socket. Only the unfinished line is buffered, never SB data. */
export class TelnetParser {
  private mode: Mode = 'data';
  private line = new Uint8Array(0);
  private length = 0;

  constructor(private readonly limit: number) {}

  /** Yield in wire order so a synchronous close can stop the rest of this chunk. */
  *read(chunk: Uint8Array): Generator<Input> {
    for (const byte of chunk) {
      switch (this.mode) {
        case 'sub':
          if (byte === IAC) this.mode = 'sub-command';
          continue;
        case 'sub-command':
          // IAC IAC escapes a literal IAC; a following bare SE is still data.
          this.mode = byte === SE ? 'data' : 'sub';
          continue;
        case WILL:
        case DO:
        case WONT:
        case DONT: {
          const verb = this.mode;
          this.mode = 'data';
          if (verb === WILL || verb === DO) {
            const wire = Uint8Array.of(IAC, verb === WILL ? DONT : WONT, byte);
            yield { kind: 'reply', frame: { wire, payloadBytes: wire.length } };
          }
          continue;
        }
        case 'command':
          if (byte === SB) {
            this.mode = 'sub';
            continue;
          }
          if (byte === WILL || byte === DO || byte === WONT || byte === DONT) {
            this.mode = byte;
            continue;
          }
          this.mode = 'data';
          if (byte !== IAC) continue;
          break;
        case 'data':
          if (byte === IAC) {
            this.mode = 'command';
            continue;
          }
          break;
      }

      if (byte === LF) {
        const end =
          this.line[this.length - 1] === CR ? this.length - 1 : this.length;
        const payload = decoder.decode(this.line.subarray(0, end));
        this.length = 0;
        yield { kind: 'line', payload };
        continue;
      }
      // At the limit one extra CR may still be part of the line terminator.
      if (
        this.length >= this.limit &&
        !(this.length === this.limit && byte === CR)
      ) {
        yield { kind: 'oversize' };
        return;
      }
      if (this.length === this.line.length) {
        const next = new Uint8Array(
          Math.min(this.limit + 1, Math.max(256, this.length * 2)),
        );
        next.set(this.line);
        this.line = next;
      }
      this.line[this.length++] = byte;
    }
  }
}
