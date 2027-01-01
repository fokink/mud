import { isPromise, isProxy } from 'node:util/types';

import type { Logger } from '../logging/types.ts';
import { WriteBound, type BoundedSendResult } from '../shared/timeout.ts';
import { messageOf } from '../shared/validation.ts';
import type { TransportConnection } from '../transport/types.ts';
import type { EventBacklog } from './event-backlog.ts';
import type {
  EventWrite,
  QueueEventResult,
  UnfinishedWrite,
} from './event-write.ts';

// Methods and the constructor link are writable; name, length and the tag
// are not. Only the constructor's own `prototype` is also non-configurable.
function builtinValue(
  descriptor: PropertyDescriptor | undefined,
  kind: 'member' | 'metadata' | 'prototype',
): unknown {
  return descriptor &&
    Object.hasOwn(descriptor, 'value') &&
    descriptor.enumerable === false &&
    descriptor.writable === (kind === 'member') &&
    descriptor.configurable === (kind !== 'prototype')
    ? descriptor.value
    : undefined;
}

// Never use whatever was installed at import time as the native reference.
// Reject unknown Bun representations, accessors and proxies without calling them.
function looksBuiltin(
  value: unknown,
  name: 'Promise' | 'then',
): value is Function {
  if (typeof value !== 'function' || isProxy(value)) return false;
  const ownName = Object.getOwnPropertyDescriptor(value, 'name');
  const length = Object.getOwnPropertyDescriptor(value, 'length');
  return (
    builtinValue(ownName, 'metadata') === name &&
    builtinValue(length, 'metadata') === (name === 'then' ? 2 : 1) &&
    Function.prototype.toString.call(value) ===
      `function ${name}() { [native code] }`
  );
}

// A subclass can point a renamed bound constructor back at its prototype.
// The intrinsic holder sits directly above Object.prototype and owns the
// Promise tag itself; a subclass only inherits it until detached.
function isRealmPromisePrototype(owner: object, ctor: Function): boolean {
  try {
    // `bind` reads the target's `length` and `name`; the bound function's
    // [[Prototype]] comes from the target's [[GetPrototypeOf]] (the foreign
    // Function.prototype), not from the target's own `prototype` property.
    const bound: unknown = Function.prototype.bind.call(ctor, null);
    if (typeof bound !== 'function') return false;
    // GetPrototypeFromConstructor reads the bound function's `prototype`,
    // which would otherwise walk that inherited chain. Keep the candidate's
    // prototype out of the private allocation.
    const descriptor = { __proto__: null, value: null };
    Object.defineProperty(bound, 'prototype', descriptor);
    // The executor is trusted, does not retain its capabilities, and the
    // unresolved sample never escapes this check. `newTarget` is the only
    // input-derived value used by the allocation.
    const sample: unknown = Reflect.construct(Promise, [(): void => {}], bound);
    if (typeof sample !== 'object' || sample === null) return false;
    return Object.getPrototypeOf(sample) === owner;
  } catch {
    // Non-constructible or otherwise unsupported candidates are untrusted.
    return false;
  }
}

// Only the local or identity-verified realm intrinsic is trusted as a holder.
// Instances, self-built holders, own subclass overrides, accessors, proxies and
// unknown shapes remain pending. A same-shape replacement of a real realm's
// `then` cannot be recovered, so this check only reads its internal status.
function isPromisePrototype(owner: object): boolean {
  if (owner === Promise.prototype) return true;
  const parent = Reflect.getPrototypeOf(owner);
  if (
    parent === null ||
    isProxy(parent) ||
    Reflect.getPrototypeOf(parent) !== null ||
    Object.hasOwn(parent, 'then')
  )
    return false;
  const tag = Object.getOwnPropertyDescriptor(owner, Symbol.toStringTag);
  if (builtinValue(tag, 'metadata') !== 'Promise') return false;
  const ctor = builtinValue(
    Object.getOwnPropertyDescriptor(owner, 'constructor'),
    'member',
  );
  if (
    !looksBuiltin(ctor, 'Promise') ||
    builtinValue(
      Object.getOwnPropertyDescriptor(ctor, 'prototype'),
      'prototype',
    ) !== owner
  )
    return false;
  return isRealmPromisePrototype(owner, ctor);
}

// Never call a candidate: a binding can ignore our receiver and subscribe to a
// real write or run user code. On Bun a renamed binding on Promise.prototype
// itself can match the intrinsic name, length, descriptors and native source.
// Such an indistinguishable global replacement still gets the raw status.
export function sendStatus(
  pending: Promise<void>,
): 'pending' | 'fulfilled' | 'rejected' {
  // Bun.peek also reports non-promises as fulfilled.
  if (!isPromise(pending) || isProxy(pending)) return 'pending';
  const status = Bun.peek.status(pending);
  if (status === 'pending') return status;
  // Don't read a custom `then` getter before the bound observes the send.
  if (Object.hasOwn(pending, 'then')) return 'pending';
  let current = Reflect.getPrototypeOf(pending);
  while (current !== null) {
    if (isProxy(current)) return 'pending';
    const then = Object.getOwnPropertyDescriptor(current, 'then');
    if (then !== undefined) {
      return isPromisePrototype(current) &&
        looksBuiltin(builtinValue(then, 'member'), 'then')
        ? status
        : 'pending';
    }
    current = Reflect.getPrototypeOf(current);
  }
  return 'pending';
}

interface RequestWork {
  readonly run: () => Promise<void>;
  readonly done: () => void;
  readonly fail: (error: unknown) => void;
  readonly queued: QueuedRequest | undefined;
}

/**
 * What a request work tells shutdown about itself. A dropped request must undo
 * the accounting its submitter did for the seat it held, and a decoded request
 * must be named in the log — a frame that could not be decoded is not a
 * Request and has no identity to report.
 */
export interface QueuedRequest {
  readonly identity?: QueuedRequestIdentity;
  /** Undoes the caller's accounting for the queued seat this work held. */
  readonly onDropped: () => void;
}

export interface QueuedRequestIdentity {
  readonly requestId: string;
  readonly method: string;
  /** The client's correlation id, omitted when there is none. */
  readonly clientRequestId?: string;
}

export interface ConnectionWriterOptions {
  /** Frames allowed to wait on this connection before it is closed. */
  readonly maxQueuedEvents: number;
  /** The same bound in encoded frame bytes. */
  readonly maxQueuedEventBytes: number;
  /** Layer-wide totals this queue reports its frames to. */
  readonly backlog: EventBacklog;
  /** Records a failed drain turn, which must not go unreported. */
  readonly logger: Logger;
  /**
   * The connection's close signal. One listener for the queue
   * cancels every frame still waiting, replacing the per-frame listeners the
   * delivery path used to register; a frame whose write already started is
   * left to its own send bound.
   */
  readonly closed: AbortSignal;
}

/**
 * The single writer of one connection. Request work — input
 * admission through the result write — is one scheduling unit, and a queue of
 * waiting request work runs before queued events. After each completed request
 * one queued event is released, so a busy connection cannot starve its events.
 * That is an implementation choice, not part of the contract (which only
 * promises that event waiting is bounded).
 *
 * Separating the queues is what lets a result overtake an event frame that has
 * not started writing. A frame already handed to the transport stays in front;
 * it cannot be preempted, which is the accepted cost of one writer per
 * connection. Different connections have their own writer and stay concurrent.
 */
export class ConnectionWriter {
  private readonly requests: RequestWork[] = [];
  private readonly events: EventWrite[] = [];
  /** The connection's close signal; the queue cancels itself when it fires. */
  private readonly closed: AbortSignal;
  private readonly maxQueuedEvents: number;
  private readonly maxQueuedEventBytes: number;
  private readonly backlog: EventBacklog;
  private readonly logger: Logger;
  /**
   * The write bound every bounded write on this connection shares.
   * Single-writer means at most one request reply or event frame is in flight,
   * which is the one-concurrent-wait premise `WriteBound.wait` needs.
   */
  private readonly sendBound = new WriteBound();
  private unfinished: UnfinishedWrite | undefined;
  private running = false;
  /** Frames accepted and not yet written, including one being written. */
  private eventFrames = 0;
  private eventBytes = 0;
  /**
   * Settles when the most recently accepted request work does. Work runs FIFO,
   * so the newest completion implies every earlier request settled; shutdown
   * waits on this to drain requests without waiting for events.
   */
  private requestTail: Promise<void> = Promise.resolve();

  constructor(options: ConnectionWriterOptions) {
    this.maxQueuedEvents = options.maxQueuedEvents;
    this.maxQueuedEventBytes = options.maxQueuedEventBytes;
    this.backlog = options.backlog;
    this.logger = options.logger;
    this.closed = options.closed;
    // One listener for the connection's lifetime outlives every frame it
    // serves; `once` is the connection's own end, not a frame's.
    options.closed.addEventListener('abort', this.cancelQueuedOnClose, {
      once: true,
    });
  }

  /**
   * Cancels every frame still waiting when the connection closes.
   * The queue holds only frames whose write has not started — a started frame
   * is shifted out before its turn — and `cancel` skips the settled ones, so
   * the walk lands exactly where the per-frame listeners used to.
   */
  private readonly cancelQueuedOnClose = (): void => {
    for (const event of this.events) {
      this.cancel(event);
    }
    this.events.length = 0;
  };

  /**
   * All ordered sends, including replies to malformed input, pass this fence.
   * A timeout ends the caller's wait. Give a late send one more send budget
   * to unblock queued work; after that, drain without writing until it settles.
   * No successor attaches another waiter to a non-cooperating transport.
   */
  async send(
    connection: TransportConnection,
    frame: string | Uint8Array,
    timeoutMs: number,
  ): Promise<
    Exclude<BoundedSendResult, { status: 'timeout' }> | UnfinishedWrite
  > {
    if (this.unfinished !== undefined) {
      // A late raw send can resolve the fence before its cleanup reaction runs.
      // Reuse that synchronous state transition, but never let the old cleanup
      // erase a successor fence installed below.
      if (Bun.peek.status(this.unfinished.settled) === 'fulfilled') {
        this.unfinished = undefined;
      } else {
        throw new Error('a previous write has not settled');
      }
    }
    const pending = connection.send(frame);
    if (sendStatus(pending) === 'fulfilled') {
      return { status: 'settled', value: undefined };
    }
    const written = await this.sendBound.wait(pending, timeoutMs);
    if (written.status !== 'timeout') {
      return written;
    }
    // Recovery is not part of the caller's budget and must not keep a stopped
    // layer alive. Observe the raw result even after this one timer expires.
    const recovery = Promise.withResolvers<void>();
    const timer = setTimeout(recovery.resolve, timeoutMs);
    timer.unref();
    const unfinished = { ...written, grace: recovery.promise };
    void written.settled.then(() => {
      clearTimeout(timer);
      if (this.unfinished === unfinished) {
        this.unfinished = undefined;
      }
      return recovery.resolve();
    });
    this.unfinished = unfinished;
    return this.unfinished;
  }

  get requestsSettled(): Promise<void> {
    return this.requestTail;
  }

  submit(work: () => Promise<void>, queued: QueuedRequest): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.requests.push({
      run: work,
      done: () => resolve(),
      fail: (error: unknown) => reject(error),
      queued,
    });
    this.requestTail = promise.then(
      () => undefined,
      () => undefined,
    );
    this.start();
    return promise;
  }

  /**
   * Drops every request that has not started, for shutdown. Work
   * already shifted out of the queue keeps running: it may have committed, and
   * interrupting it is not what a bounded drain is allowed to do.
   *
   * Returning the identities rather than logging here keeps the shutdown
   * policy in the layer. `onDropped` releases the caller's accounting for the
   * seat and `done` settles `requestsSettled`, so a dropped request leaves no
   * count and no hanging barrier behind.
   */
  discardQueuedRequests(): QueuedRequestIdentity[] {
    const identities: QueuedRequestIdentity[] = [];
    for (const work of this.requests) {
      work.queued?.onDropped();
      const identity = work.queued?.identity;
      if (identity !== undefined) {
        identities.push(identity);
      }
      work.done();
    }
    this.requests.length = 0;
    return identities;
  }

  /**
   * Queues one encoded event frame behind the request work. Refused at either
   * bound instead of growing: the caller closes the connection, because only it
   * knows which buffer overflowed and which connection owns it.
   */
  enqueue(event: EventWrite): QueueEventResult {
    if (
      this.eventFrames >= this.maxQueuedEvents ||
      this.eventBytes + event.bytes > this.maxQueuedEventBytes
    ) {
      return {
        accepted: false,
        queuedEvents: this.eventFrames,
        queuedEventBytes: this.eventBytes,
      };
    }
    // A retained Session route can still select this aborted writer. Settle
    // before taking ownership: its busy drain may not resume for a long time.
    if (this.closed.aborted) {
      event.settle('aborted');
      return { accepted: true };
    }
    this.eventFrames += 1;
    this.eventBytes += event.bytes;
    this.events.push(event);
    this.backlog.connectionFrameAdded(this, event.bytes);
    this.start();
    return { accepted: true };
  }

  /**
   * Marks a still-queued frame cancelled. A no-op once the write started: an
   * abort must not release the Session's serial slot while a frame that may
   * already be on the wire is being written.
   */
  cancel(event: EventWrite): void {
    if (event.started || event.settled) {
      return;
    }
    event.settle('aborted');
    this.release(event.bytes);
  }

  /**
   * Drops every frame that has not started writing. A frame already handed to
   * the transport is not interrupted: its outcome is bounded by the write's own
   * send timeout, and shutdown does not spend its budget on events.
   */
  discardQueued(): { frames: number; bytes: number } {
    let frames = 0;
    let bytes = 0;
    for (const event of this.events) {
      if (event.settled) {
        continue;
      }
      event.settle('discarded');
      frames += 1;
      bytes += event.bytes;
      this.release(event.bytes);
    }
    this.events.length = 0;
    return { frames, bytes };
  }

  private start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    // Deferred: no work starts until the stack that queued it unwinds.
    // `queueMicrotask` schedules the same turn `Promise.resolve().then` would,
    // without the two promise allocations per idle-to-busy transition.
    // `drain` resets `running` in its own `finally`; an escaping rejection is
    // logged here, and work still queued resumes on the next submit.
    queueMicrotask(() => {
      void this.drain().catch((error: unknown) => {
        this.logger.error(
          { reason: messageOf(error) },
          'connection writer stopped unexpectedly',
        );
      });
    });
  }

  private async drain(): Promise<void> {
    try {
      while (true) {
        const request = this.requests.shift();
        if (request !== undefined) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- this writer is the serialization point; running requests concurrently would defeat it
          await this.runRequest(request);
          const fairnessTurn = this.nextEvent();
          if (fairnessTurn !== undefined) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- the turn settles before the next choice, which is what keeps the writer serial
            await this.runEvent(fairnessTurn);
          }
          continue;
        }
        const next = this.nextEvent();
        if (next !== undefined) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one frame at a time is the single-writer contract
          await this.runEvent(next);
          continue;
        }
        return;
      }
    } finally {
      // No caller is still waiting on a deadline. A timed-out send may still
      // be in flight; disarming the wait does not remove its fence.
      this.sendBound.disarm();
      this.running = false;
    }
  }

  private async runRequest(request: RequestWork): Promise<void> {
    try {
      await request.run();
      request.done();
    } catch (error) {
      request.fail(error);
    }
    // A request and its Session terminal barrier are already done. Only this
    // connection's next writer turn observes the bounded recovery window.
    if (this.unfinished !== undefined) {
      await this.unfinished.grace;
    }
  }

  private async runEvent(event: EventWrite): Promise<void> {
    try {
      await event.run();
    } finally {
      const outcome = event.settledAs;
      const { bytes } = event;
      if (typeof outcome === 'object') {
        // A timeout releases the caller, not the frame or its byte charge.
        void outcome.settled.then(() => this.release(bytes));
        await outcome.grace;
      } else {
        this.release(bytes);
      }
    }
  }

  private release(bytes: number): void {
    this.eventFrames -= 1;
    this.eventBytes -= bytes;
    this.backlog.connectionFrameRemoved(this, bytes, this.eventFrames === 0);
  }

  /** The next frame that was not cancelled while it waited. */
  private nextEvent(): EventWrite | undefined {
    while (this.events.length > 0) {
      const event = this.events.shift();
      if (event !== undefined && !event.settled) {
        return event;
      }
    }
    return undefined;
  }
}
