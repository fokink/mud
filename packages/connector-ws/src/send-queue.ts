import { Buffer } from 'node:buffer';

import { toError } from './errors.ts';

/**
 * Bun's `send`: `> 0` accepted, `< 0` accepted but full; `0` also accepts empty
 * frames on an open socket, so the sink must reject a closed socket's write.
 */
export type WriteStatus = number;

/** Hard capacity of one connection's outbound queue; both must be positive. */
export interface SendQueueLimits {
  readonly maxQueuedFrames: number;
  readonly maxQueuedBytes: number;
}

/** Which capacity the frame that failed the queue would have exceeded. */
export type SendQueueLimit = 'maxQueuedFrames' | 'maxQueuedBytes';

/** Snapshot of the queue at the moment a frame no longer fits. */
export interface SendQueueOverflow {
  readonly error: Error;
  readonly limit: SendQueueLimit;
  /** Bytes of the frame that would have exceeded the capacity. */
  readonly incomingBytes: number;
  readonly queuedFrames: number;
  readonly queuedBytes: number;
  readonly maxQueuedFrames: number;
  readonly maxQueuedBytes: number;
}

export interface SendQueueSink {
  write(payload: string | Uint8Array): WriteStatus;
  /** Drops the connection when a send times out, even if already buffered. */
  abandon(error: Error): void;
  /** Drops the connection once the queue can hold no more payloads. */
  overflow(info: SendQueueOverflow): void;
}

interface Entry {
  readonly payload: string | Uint8Array;
  readonly bytes: number;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  /** A buffered frame may resolve on a timely `drain`, never by resending. */
  written: boolean;
  /**
   * The instant this frame outlives its send bound. Only the head's value is
   * ever read: FIFO arrival makes the head's deadline the earliest of the
   * queue, so one timer on the head bounds every entry behind it.
   */
  readonly expiresAt: number;
}

/**
 * Fulfillment for a frame `write` accepted with room to spare. Sharing one
 * settled instance is safe because the promise is void-valued and immutable:
 * awaiting or attaching handlers cannot distinguish promise identity, so the
 * hot path returns without allocating a promise per frame.
 */
const accepted: Promise<void> = Promise.resolve();

/**
 * Largest delay Bun's `setTimeout` honors; libuv clamps anything longer to
 * ~1ms, which would turn the arm into an early-fire re-arm spin.
 */
const TIMER_DELAY_CAP_MS = 2 ** 31 - 1;

/**
 * Per-connection outbound queue. Bun reports `-1` when the socket buffer is
 * full, but it has already accepted that frame, so the entry is held until
 * `drain` proves the buffer emptied: writing it again would duplicate it, and
 * resolving it at once would let an upstream writer outrun a client that never
 * reads.
 *
 * Payloads behind a blocked head are not written at all, so this queue is the
 * buffer and its depth is the backpressure the caller feels. Capacity is a
 * hard bound: once a frame no longer fits, the whole queue fails and the
 * connection is dropped instead of letting refusals pile up in memory.
 */
export class SendQueue {
  private readonly id: string;
  private readonly timeoutMs: number;
  private readonly maxQueuedFrames: number;
  private readonly maxQueuedBytes: number;
  private readonly sink: SendQueueSink;
  private readonly entries: Entry[] = [];
  private unsettledBytes = 0;
  private closed: Error | undefined;
  private blocked = false;
  private flushing = false;
  /** Set when `drain` lands while `flush` is already running. */
  private rerun = false;
  private readonly timeLimited: boolean;
  /**
   * The one expiry timer of this queue, armed only while the head's deadline
   * could pass unobserved — an idle queue that settles every frame inside
   * `send` never arms it, which is what keeps the per-frame cost at zero.
   */
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The entry `timer` is waiting on; avoids re-arming the same deadline. */
  private armedFor: Entry | undefined;

  constructor(
    id: string,
    timeoutMs: number,
    limits: SendQueueLimits,
    sink: SendQueueSink,
  ) {
    assertPositiveInteger(limits.maxQueuedFrames, 'maxQueuedFrames');
    assertPositiveInteger(limits.maxQueuedBytes, 'maxQueuedBytes');
    this.id = id;
    this.timeoutMs = timeoutMs;
    this.timeLimited = Number.isFinite(timeoutMs);
    this.maxQueuedFrames = limits.maxQueuedFrames;
    this.maxQueuedBytes = limits.maxQueuedBytes;
    this.sink = sink;
  }

  /** Payloads still unsettled; `0` means nothing is waiting on the socket. */
  get depth(): number {
    return this.entries.length;
  }

  /** Bytes of the unsettled payloads; released as frames settle. */
  get queuedBytes(): number {
    return this.unsettledBytes;
  }

  /**
   * Resolves once the frame is on a socket with room to spare. Under
   * backpressure it stays pending — neither resolved nor rejected — until
   * `drain` or the timeout, which is what slows the writer down. A frame that
   * would exceed either capacity fails the queue and rejects at once.
   *
   * `bytes` lets a caller that already measured the payload skip the second
   * `Buffer.byteLength` pass; omitted, the size is computed here.
   */
  send(payload: string | Uint8Array, bytes?: number): Promise<void> {
    const closed = this.closed;
    if (closed !== undefined) {
      return Promise.reject(closed);
    }
    const size = bytes ?? payloadBytes(payload);
    const actualViewBytes =
      typeof payload === 'string' ? undefined : viewByteLength(payload);
    if (typeof payload !== 'string' && (size === 0 || actualViewBytes === 0)) {
      // Invalid views also report zero bytes. Creating the iterator validates
      // the view without reading any bytes or mistaking it for an empty frame.
      try {
        Uint8Array.prototype.values.call(payload);
      } catch (cause) {
        return Promise.reject(
          new TypeError('cannot send a detached or out-of-bounds Uint8Array', {
            cause,
          }),
        );
      }
    }
    if (this.entries.length + 1 > this.maxQueuedFrames) {
      return this.overflow('maxQueuedFrames', size);
    }
    if (this.unsettledBytes + size > this.maxQueuedBytes) {
      return this.overflow('maxQueuedBytes', size);
    }
    // Another worker can grow a length-tracking view after measurement. Pin
    // the checked range for both the immediate write and the queued copy.
    if (typeof payload !== 'string') {
      const { buffer } = payload;
      if ('growable' in buffer && buffer.growable) {
        payload = new Uint8Array(buffer, payload.byteOffset, size);
      }
    }
    // With nothing queued and no flush in progress, this frame is the only
    // work a flush pass would have: write it here and settle it in place. The
    // entry/promise machinery below only exists to settle later.
    if (this.entries.length === 0 && !this.blocked && !this.flushing) {
      return this.writeIdle(payload, size);
    }
    // Snapshot the measured bytes before returning control: drain must write
    // exactly what was charged, even for Buffers (whose slice aliases storage).
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.enqueue({
      payload: typeof payload === 'string' ? payload : new Uint8Array(payload),
      bytes: size,
      resolve,
      reject,
      written: false,
      expiresAt: this.expiry(),
    });
    this.pump();
    return promise;
  }

  /**
   * The idle-queue write, which is the per-frame hot path. Outcomes mirror
   * `flush` on a single entry: a throw fails the whole queue, `-1` holds the
   * frame for `drain`, `0` rejects nonempty frames, otherwise it fulfills.
   */
  private writeIdle(payload: string | Uint8Array, size: number): Promise<void> {
    // Sampled before the write so a held frame's bound starts at enqueue
    // time, matching the queued path's `expiresAt`.
    const expiresAt = this.expiry();
    let status: WriteStatus;
    try {
      status = this.sink.write(payload);
    } catch (error) {
      const failure = toError(error);
      this.fail(failure);
      // `fail` records the converted error unless the sink failed the queue
      // first with its own, and that recorded one is what the caller sees.
      return Promise.reject(this.closed ?? failure);
    }
    // The sink may have failed the queue while writing; `closeWith` then
    // settled this frame already and the stale status must not enqueue or
    // fulfill anything behind it.
    const closed = this.closed;
    if (closed !== undefined) {
      return Promise.reject(closed);
    }
    if (status < 0) {
      // Accepted by Bun, but the buffer is now full; hold this frame so the
      // next payload waits for room instead of piling onto an unread socket.
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      this.enqueue({
        payload,
        bytes: size,
        resolve,
        reject,
        written: true,
        expiresAt,
      });
      this.blocked = true;
      this.syncExpiry();
      return promise;
    }
    if (status === 0 && payload.length > 0) {
      // An empty frame accepted by an open Bun socket also returns zero.
      return Promise.reject(
        new Error(`connection "${this.id}" dropped a ${size} byte payload`),
      );
    }
    return accepted;
  }

  /** Books an unsettled frame; expiry syncing is left to the write turn. */
  private enqueue(entry: Entry): void {
    this.entries.push(entry);
    this.unsettledBytes += entry.bytes;
  }

  private expiry(): number {
    return this.timeLimited
      ? performance.now() + this.timeoutMs
      : Number.POSITIVE_INFINITY;
  }

  /** Bun's `drain` callback: the socket buffer has room again. */
  drain(): void {
    this.blocked = false;
    this.pump();
  }

  /** Rejects everything outstanding; later sends reject with the same error. */
  fail(error: Error): void {
    this.closeWith(error);
  }

  /**
   * Fails the queue once when the next frame no longer fits. The caller is
   * told synchronously, exactly once, after every pending promise has been
   * rejected, so the transport can close the connection without racing a
   * second overflow.
   */
  private overflow(
    limit: SendQueueLimit,
    incomingBytes: number,
  ): Promise<never> {
    const queuedFrames = this.entries.length;
    const queuedBytes = this.unsettledBytes;
    const error = new Error(
      `connection "${this.id}" send queue overflow (${limit}): ${queuedFrames}/${this.maxQueuedFrames} frames and ${queuedBytes}/${this.maxQueuedBytes} bytes queued; next frame is ${incomingBytes} bytes`,
    );
    this.closeWith(error);
    this.sink.overflow({
      error,
      limit,
      incomingBytes,
      queuedFrames,
      queuedBytes,
      maxQueuedFrames: this.maxQueuedFrames,
      maxQueuedBytes: this.maxQueuedBytes,
    });
    return Promise.reject(error);
  }

  private closeWith(error: Error): void {
    if (this.closed !== undefined) {
      return;
    }
    this.closed = error;
    this.blocked = false;
    const outstanding = this.entries.splice(0);
    this.unsettledBytes = 0;
    this.syncExpiry();
    for (const entry of outstanding) {
      entry.reject(error);
    }
  }

  private expireHead(): void {
    this.timer = undefined;
    this.armedFor = undefined;
    const head = this.entries[0];
    if (head !== undefined) {
      this.expireIfDue(head);
    }
    // Re-arm if the timer fired early or the sink only recorded the abandon.
    this.syncExpiry();
  }

  /** The timer can lag behind drain. Both must use the same send deadline. */
  private expireIfDue(head: Entry): boolean {
    if (!this.timeLimited || performance.now() < head.expiresAt) {
      return false;
    }
    const error = new Error(
      `connection "${this.id}" send timed out after ${this.timeoutMs}ms`,
    );
    // Reject the head first: abandon closes the rest with the transport's
    // error. Timing out cannot retract a frame already accepted by Bun.
    this.settle(head, error);
    this.sink.abandon(error);
    return true;
  }

  /**
   * Points the single timer at the head's deadline, or disarms it when no
   * unsettled frame can outlive its bound. Called after every mutation turn,
   * so the timer's state always matches `entries`.
   */
  private syncExpiry(): void {
    const head = this.entries[0];
    if (this.closed !== undefined || head === undefined || !this.timeLimited) {
      if (this.timer !== undefined) {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.armedFor = undefined;
      }
      return;
    }
    if (this.timer !== undefined && this.armedFor === head) {
      return;
    }
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(
      () => {
        this.expireHead();
      },
      Math.min(
        Math.max(0, head.expiresAt - performance.now()),
        TIMER_DELAY_CAP_MS,
      ),
    );
    this.armedFor = head;
  }

  /**
   * The only place `flush` runs from, so a `drain` that arrives mid-write can
   * never start a second pass and reorder the queue.
   */
  private pump(): void {
    if (this.flushing) {
      this.rerun = true;
      return;
    }
    this.flushing = true;
    try {
      do {
        this.rerun = false;
        this.flush();
      } while (this.rerun && this.closed === undefined);
    } finally {
      this.flushing = false;
      // The pass settled, wrote or held frames; point the timer at whatever
      // head could now outlive its bound.
      this.syncExpiry();
    }
  }

  private flush(): void {
    while (this.entries.length > 0 && this.closed === undefined) {
      const head = this.entries[0];
      if (head === undefined || (head.written && this.blocked)) {
        return;
      }
      if (this.expireIfDue(head)) {
        return;
      }
      if (head.written) {
        // Already in Bun's buffer; only `drain` may release it.
        this.settle(head, undefined);
        continue;
      }
      let status: WriteStatus;
      try {
        status = this.sink.write(head.payload);
      } catch (error) {
        this.fail(toError(error));
        return;
      }
      // A synchronous write can fail the queue or consume the remaining
      // budget. Ignore a stale result before settling or abandoning anything.
      if (this.entries[0] !== head || this.expireIfDue(head)) {
        return;
      }
      if (status === 0 && head.payload.length > 0) {
        // An empty frame accepted by an open Bun socket also returns zero.
        this.settle(
          head,
          new Error(
            `connection "${this.id}" dropped a ${head.bytes} byte payload`,
          ),
        );
        continue;
      }
      head.written = true;
      if (status < 0) {
        // Accepted by Bun, but the buffer is now full; hold this entry so the
        // next payload waits for room instead of piling onto an unread socket.
        this.blocked = true;
        return;
      }
      this.settle(head, undefined);
    }
  }

  private settle(entry: Entry, error: Error | undefined): void {
    this.entries.shift();
    this.unsettledBytes -= entry.bytes;
    if (error === undefined) {
      entry.resolve();
      return;
    }
    entry.reject(error);
  }
}

/**
 * `byteLength` lives on the shared `%TypedArray%` prototype, not on
 * `Uint8Array.prototype`; retain that prototype so a subclass cannot spoof the
 * size used for queue capacity or invalid-view detection.
 */
function getTypedArrayPrototype(): object {
  const prototype = Reflect.getPrototypeOf(Uint8Array.prototype);
  if (prototype === null) {
    throw new TypeError('TypedArray prototype is unavailable');
  }
  return prototype;
}

const typedArrayPrototype = getTypedArrayPrototype();

function viewByteLength(payload: Uint8Array): number {
  try {
    const value = Reflect.get(
      typedArrayPrototype,
      'byteLength',
      payload,
    ) as unknown;
    if (typeof value !== 'number') {
      throw new TypeError('TypedArray byteLength accessor is unavailable');
    }
    return value;
  } catch {
    // Detached and out-of-bounds views have no usable bytes. `send` performs a
    // second intrinsic validation below to turn this into its normal rejection.
    return 0;
  }
}

export function payloadBytes(payload: string | Uint8Array): number {
  // UTF-8 size for strings: WebSocket text frames are UTF-8 on the wire, so a
  // byte cap must not count UTF-16 code units.
  return typeof payload === 'string'
    ? Buffer.byteLength(payload)
    : viewByteLength(payload);
}

export function assertPositiveInteger(value: unknown, name: string): void {
  if (typeof value !== 'number') {
    throw new TypeError(
      `${name} must be a positive integer, got ${String(value)}`,
    );
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(
      `${name} must be a positive integer, got ${String(value)}`,
    );
  }
}
