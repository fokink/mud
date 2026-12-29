import type { ServerEvent } from '../shared/events.ts';
import type { EventWrite } from './event-write.ts';

/**
 * The state of one Session's pending delivery, kept in a leaf module so the
 * delivery primitives can name the queue type without importing the pump.
 */

/**
 * One Session-addressed frame waiting for that Session's serial slot.
 * `bytes` is charged against the Session queue's own bound from acceptance
 * until the frame is handed to a connection queue.
 */
export interface SessionQueuedEvent {
  readonly event: ServerEvent;
  readonly frame: string | Uint8Array;
  readonly bytes: number;
  /** Resolves the promise `deliverServerEvent` returned for this event. */
  readonly done: () => void;
  /** Latest holder attempt, set only after the pump takes this frame. */
  write: EventWrite | undefined;
}

/**
 * The pending queue of one Session. Bounded per instance: a Session whose
 * holder cannot write accumulates frames here rather than in the connection's
 * queue. `pumping` marks that the Session's serial slot is held — one frame is
 * being delivered, and later ones wait in `entries`.
 */
export interface SessionEventQueue {
  readonly sessionId: string;
  readonly entries: SessionQueuedEvent[];
  bytes: number;
  pumping: boolean;
  /** A timed-out write can still complete on a displaced holder. */
  blocked: boolean;
  /**
   * Shifted out of `entries`: no longer charged to this queue, but visible
   * to shutdown between holder attempts.
   */
  inHand: SessionQueuedEvent | undefined;
}

export function createSessionQueue(sessionId: string): SessionEventQueue {
  return {
    sessionId,
    entries: [],
    bytes: 0,
    pumping: false,
    blocked: false,
    inHand: undefined,
  };
}
