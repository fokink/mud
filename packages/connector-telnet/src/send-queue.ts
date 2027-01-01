import type { Logger } from '@fokink/mud-core';

import type { OutboundFrame } from './telnet-framing.ts';
import type { TelnetTransportSettings } from './telnet-transport-options.ts';
import { MAX_TIMER_DELAY_MS } from './telnet-transport-options.ts';

interface Entry extends OutboundFrame {
  offset: number;
  readonly expiresAt: number;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

type Limits = Pick<
  TelnetTransportSettings,
  'sendTimeoutMs' | 'maxQueuedFrames' | 'maxQueuedBytes'
>;

interface Sink {
  write(bytes: Uint8Array): number;
  drop(reason: string): void;
  logger?: Logger;
}

/** Lines and negotiation replies share one FIFO, including the partially written head. */
export class SendQueue {
  private readonly entries: Entry[] = [];
  private queuedBytes = 0;
  private closed: Error | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flushing = false;
  private drained = false;

  constructor(
    private readonly id: string,
    private readonly limits: Limits,
    private readonly sink: Sink,
  ) {}

  send(frame: OutboundFrame): Promise<void> {
    if (this.closed !== undefined) return Promise.reject(this.closed);
    if (this.entries.length >= this.limits.maxQueuedFrames) {
      return this.overflow('maxQueuedFrames', frame.payloadBytes);
    }
    if (this.queuedBytes + frame.payloadBytes > this.limits.maxQueuedBytes) {
      return this.overflow('maxQueuedBytes', frame.payloadBytes);
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.entries.push({
      ...frame,
      offset: 0,
      expiresAt: performance.now() + this.limits.sendTimeoutMs,
      resolve,
      reject,
    });
    this.queuedBytes += frame.payloadBytes;
    // Enqueuing behind a blocked head is not a signal to retry its write.
    if (this.entries.length === 1) this.drain();
    return promise;
  }

  drain(): void {
    if (this.flushing) {
      this.drained = true;
      return;
    }
    this.flushing = true;
    try {
      while (this.entries.length > 0) {
        const head = this.entries[0];
        if (this.expireIfDue(head)) return;
        this.drained = false;
        const written = this.sink.write(head.wire.subarray(head.offset));
        // A write may cause synchronous close/drain or consume the remaining budget.
        if (this.entries[0] !== head || this.expireIfDue(head)) return;
        if (written < 0)
          throw new Error(`connection "${this.id}" closed during write`);
        head.offset += written;
        if (head.offset < head.wire.length) {
          // Bun TCP accepts only the reported prefix, unlike WebSocket.send.
          if (written === 0 || !this.drained) return;
          continue;
        }
        this.entries.shift();
        this.queuedBytes -= head.payloadBytes;
        head.resolve();
      }
    } catch (cause) {
      if (this.closed === undefined) {
        const error =
          cause instanceof Error
            ? cause
            : new Error('socket write failed', { cause });
        this.fail(error);
        this.sink.logger?.error(
          { code: 'TRANSPORT_ERROR', reason: error.message },
          'telnet socket write failed',
        );
        this.sink.drop('socket error');
      }
    } finally {
      this.flushing = false;
      this.armTimer();
    }
  }

  fail(error: Error, headError = error): void {
    if (this.closed !== undefined) return;
    this.closed = error;
    this.clearTimer();
    const head = this.entries[0];
    for (const entry of this.entries) {
      entry.reject(entry === head ? headError : error);
    }
    this.entries.length = 0;
    this.queuedBytes = 0;
  }

  private overflow(
    limit: 'maxQueuedFrames' | 'maxQueuedBytes',
    incomingBytes: number,
  ): Promise<never> {
    const { maxQueuedFrames, maxQueuedBytes } = this.limits;
    const queuedFrames = this.entries.length;
    const queuedBytes = this.queuedBytes;
    const error = new Error(
      `connection "${this.id}" send queue overflow (${limit})`,
    );
    this.fail(error);
    this.sink.logger?.warn(
      {
        limit,
        queuedFrames,
        queuedBytes,
        maxQueuedFrames,
        maxQueuedBytes,
        incomingBytes,
        reason: error.message,
      },
      'send queue overflow; closing connection',
    );
    this.sink.drop('send queue full');
    return Promise.reject(error);
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  // All entries have the same budget, so the head always expires first.
  private armTimer(): void {
    this.clearTimer();
    const head = this.entries[0];
    if (head === undefined || !Number.isFinite(head.expiresAt)) return;
    const delay = Math.ceil(head.expiresAt - performance.now());
    this.timer = setTimeout(
      () => {
        if (this.entries[0] === head && !this.expireIfDue(head))
          this.armTimer();
      },
      Math.min(MAX_TIMER_DELAY_MS, Math.max(1, delay)),
    );
  }

  private expireIfDue(head: Entry): boolean {
    if (performance.now() < head.expiresAt) return false;
    const { sendTimeoutMs } = this.limits;
    const cause = new Error(
      `connection "${this.id}" send timed out after ${sendTimeoutMs}ms`,
    );
    const queueDepth = this.entries.length - 1;
    this.fail(
      new Error(`connection "${this.id}" closed after a send timeout`, {
        cause,
      }),
      cause,
    );
    this.sink.logger?.warn(
      { sendTimeoutMs, queueDepth, reason: cause.message },
      'send timed out; terminating connection',
    );
    this.sink.drop('send timeout');
    return true;
  }
}
