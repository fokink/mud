/**
 * Server-initiated events. A handler buffers these during a
 * transaction; the framework sends them only after the transaction commits, so an
 * event never announces a state that rolled back.
 *
 * `ServerEventTarget` is the handler's address, not a connection: `session`
 * is resolved to the current holder by the Portal at delivery time, so an
 * event addressed to a Session follows a reconnect instead of pinning the
 * connection that was current when the handler ran.
 */
export type ServerEventTarget =
  | { readonly kind: 'connection'; readonly connectionId: string }
  | { readonly kind: 'session'; readonly sessionId: string };

/** What a handler buffers: no id yet, because only the sender names it. */
export interface BufferedServerEvent {
  /**
   * Every address this one emission goes to, in the order the caller named
   * them. A broadcast is one entry in the success result's events; all its
   * targets share one `eventId`, so duplicate ids deliver twice — exactly
   * like repeating the single-target call.
   */
  readonly targets: readonly ServerEventTarget[];
  readonly event: string;
  readonly payload: unknown;
}

export interface WorkEvent extends BufferedServerEvent {
  readonly targets: readonly {
    readonly kind: 'session';
    readonly sessionId: string;
  }[];
}

/** A committed batch; its origin is the receiving channel, never a request. */
export interface NoticeBatch {
  readonly workId: string;
  readonly events: readonly WorkEvent[];
}

/** Each emission has one Portal-assigned id shared by all its targets. */
export interface ServerEvent extends BufferedServerEvent {
  readonly eventId: string;
}
