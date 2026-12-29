import type { IpcMessage } from './protocol.ts';

/**
 * Transport-agnostic view of the Portal <-> Server link.
 *
 * Deliberately free of `Bun.*` types: the real implementation wraps
 * `Bun.spawn({ ipc })` and tests use an in-memory pair. Callers
 * must be able to swap one for the other. Inbound payloads are `unknown`
 * because the peer can send anything (corrupt or out-of-protocol data);
 * consumers narrow them with `parseIpcMessage` (protocol.ts) and must not
 * assume a shape.
 */
export interface IpcChannel {
  /**
   * Sends one message. Throws `IpcChannelClosedError` when either side is
   * closed: a dropped message would leave the sender waiting for a result that
   * can never arrive, so the failure has to be observable.
   */
  send(message: IpcMessage): void;
  /**
   * Registers the inbound handler, replacing any previous one. Messages are
   * delivered one at a time, in arrival order and at most once each: one that
   * arrives before registration, or while another is being handled, waits its
   * turn. A handler that throws has consumed that message and invalidates the
   * channel generation; the remaining queue is discarded and never resumed.
   * Nothing is delivered once the channel is closed.
   */
  onMessage(handler: (message: unknown) => void): void;
  /**
   * Registers the close handler. Fires at most once. If the channel is already
   * closed, the handler is invoked immediately with the recorded reason, so a
   * close that beats subscription is never lost.
   */
  onClose(handler: (reason: string) => void): void;
  /**
   * Closes this channel and notifies the peer. Idempotent: closing an already
   * closed channel does nothing. The local side does not receive its own
   * `onClose`; it already knows.
   */
  close(reason?: string): void;
}

export class IpcChannelClosedError extends Error {
  constructor(reason: string) {
    super(`ipc channel is closed: ${reason}`);
    this.name = 'IpcChannelClosedError';
  }
}

/**
 * The inbound side every `IpcChannel` delegates to, so that implementations
 * cannot drift apart on the delivery order `onMessage` promises.
 */
export interface Inbox {
  /** Queues `message` behind those still waiting, then delivers in order. */
  push(message: unknown): void;
  /** Replaces the handler, then delivers what is waiting. */
  setHandler(handler: (message: unknown) => void): void;
  /** Drops what is waiting and ignores later pushes. */
  close(): void;
}

export function createInbox(): Inbox {
  const waiting: unknown[] = [];
  let handler: ((message: unknown) => void) | undefined;
  let closed = false;
  let delivering = false;

  function deliver(): void {
    // A push or registration from inside a handler leaves the delivery to the
    // loop already running, which keeps arrival order and reads the newest
    // handler for each message.
    if (delivering || handler === undefined) {
      return;
    }
    delivering = true;
    try {
      while (waiting.length > 0) {
        handler(waiting.shift());
      }
    } finally {
      delivering = false;
    }
  }

  return {
    push(message: unknown): void {
      if (closed) {
        return;
      }
      waiting.push(message);
      deliver();
    },
    setHandler(next: (message: unknown) => void): void {
      handler = next;
      deliver();
    },
    close(): void {
      closed = true;
      waiting.length = 0;
    },
  };
}

export const DEFAULT_CLOSE_REASON = 'closed by local side';
