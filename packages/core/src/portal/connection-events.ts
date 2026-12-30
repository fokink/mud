import type { Logger } from '../logging/types.ts';
import { checkNoticeBatch } from '../shared/event-list.ts';
import type {
  BufferedServerEvent,
  ServerEvent,
  ServerEventTarget,
} from '../shared/events.ts';
import type { EncodedEvent, EventDeliveryHost } from './event-frame.ts';
import {
  closedReason,
  encodeEvent,
  eventTargetFields,
  warnDropped,
  watchQueuedWrite,
  writeEventFrame,
} from './event-frame.ts';
import { EventWrite } from './event-write.ts';
import { enqueueSessionEvent } from './session-event-queue.ts';

/**
 * The entry point of event delivery: it dispatches one Server emission by
 * target. A connection-addressed event joins that connection's writer
 * directly; a Session-addressed one goes through the Session's serial queue,
 * so it keeps emission order across a takeover.
 */

/**
 * Delivers one Server emission, best-effort: every failure is a
 * warn line, none is thrown, and nothing is buffered for a retry. Each target
 * on the emission is delivered on its own path; a broadcast is one
 * emission delivered to every Session on its target list.
 *
 * The emission is encoded once before delivery, and every target hands that
 * same frame to its transport: one payload, one string allocation, N
 * deliveries. A failure to encode therefore loses the emission for all
 * targets at once and is reported once, naming the first target and the
 * count; per-target failures later stay per-target.
 *
 * The write joins the target connection's event queue rather than calling
 * `send` directly: a request hands its events over while its own work still
 * runs, and only the queue puts them behind the response they belong to.
 *
 * Ordering between events is narrower than "the order the Server emitted them".
 * Events addressed to the same Session are serialized by that Session's queue,
 * so they keep emission order even across a takeover. A
 * connection-target event only shares its connection's event queue, so on one
 * connection a connection-target event and a Session-target event are not
 * guaranteed to appear in emission order.
 */
export function deliverServerEvent(
  host: EventDeliveryHost,
  event: ServerEvent,
): Promise<void> {
  if (!host.acceptingEvents()) {
    return Promise.resolve();
  }
  const encoded = encodeEvent(host, event, eventTargetFields(event.targets));
  if (encoded === undefined) {
    return Promise.resolve();
  }
  const deliveries: Promise<void>[] = [];
  for (const target of event.targets) {
    // A custom codec or a synchronous transport callback can re-enter stop().
    if (!host.acceptingEvents()) {
      warnDropped(
        host,
        event,
        target.kind === 'session'
          ? { targetKind: 'session', sessionId: target.sessionId }
          : { targetKind: 'connection', connectionId: target.connectionId },
        'shutdown',
      );
      continue;
    }
    deliveries.push(deliverEncoded(host, event, target, encoded));
  }
  // One delivery already resolves to void when its target is done. Only a
  // broadcast needs a separate promise to wait for the remaining targets.
  return deliveries.length === 1
    ? deliveries[0]
    : Promise.all(deliveries).then(() => undefined);
}

/** Custom executors cannot use this entry point to address a connection. */
export function receiveNotice(host: EventDeliveryHost, raw: unknown): void {
  const checked = checkNoticeBatch(raw);
  if (!checked.ok) {
    host.logger.warn(
      { code: 'INVALID_NOTICE', reason: checked.reason },
      'notice rejected',
    );
    return;
  }
  const { workId, events } = checked.batch;
  deliverEventBatch(host, { workId }, events, host.logger.child({ workId }));
}

/** Both sources hand off to bounded buffers, never wait for socket writes. */
export function deliverEventBatch(
  host: EventDeliveryHost,
  source: { requestId: string } | { workId: string },
  events: readonly BufferedServerEvent[],
  logger: Logger,
): void {
  for (const [index, event] of events.entries()) {
    if (!host.acceptingEvents()) {
      logger.warn(
        {
          code: 'EVENTS_DROPPED',
          count: events.length - index,
          reason: 'shutdown',
        },
        'requestId' in source
          ? 'request events dropped at shutdown'
          : 'work events dropped at shutdown',
      );
      return;
    }
    const eventId =
      'requestId' in source
        ? `${source.requestId}:${index}`
        : `work:${source.workId}#${index}`;
    void deliverServerEvent(host, {
      eventId,
      targets: event.targets,
      event: event.event,
      payload: event.payload,
    }).catch(() => undefined);
  }
}

function deliverEncoded(
  host: EventDeliveryHost,
  event: ServerEvent,
  target: ServerEventTarget,
  encoded: EncodedEvent,
): Promise<void> {
  if (target.kind === 'connection') {
    const state = host.connections.get(target.connectionId);
    if (state === undefined) {
      warnDropped(
        host,
        event,
        { targetKind: 'connection', connectionId: target.connectionId },
        'target connection is not available',
      );
      return Promise.resolve();
    }
    // A connection id is the address itself, so it stays pinned even
    // when the Session that used to live there moves on.
    if (state.closed.signal.aborted) {
      // Already closed: queuing it would only fail the write later, and a
      // closed target is a drop rather than a transport failure.
      warnDropped(
        host,
        event,
        { targetKind: 'connection', connectionId: target.connectionId },
        closedReason(state),
      );
      return Promise.resolve();
    }
    const write = new EventWrite(encoded.bytes, () =>
      writeEventFrame(host, state, event, encoded.frame),
    );
    const queued = host.queueEvent(state, write);
    if (!queued.accepted) {
      const closing = host.closeForBacklog(state, {
        buffer: 'connection',
        queuedEvents: queued.queuedEvents,
        queuedEventBytes: queued.queuedEventBytes,
        maxQueuedEvents: host.maxQueuedEvents,
        maxQueuedEventBytes: host.maxQueuedEventBytes,
        eventId: event.eventId,
        event: event.event,
      });
      if (!closing) {
        // The connection was already being closed for a backlog, so this
        // frame has nowhere to go: a closed target is a drop.
        warnDropped(
          host,
          event,
          { targetKind: 'connection', connectionId: target.connectionId },
          closedReason(state),
        );
      }
      return Promise.resolve();
    }
    return watchQueuedWrite(host, state, write, event, {
      targetKind: 'connection',
      connectionId: target.connectionId,
    }).then(() => undefined);
  }
  // The Session id is the address, not the holder: each event resolves the
  // holder when its turn starts and again right before the write. The Session
  // queue serializes events across a takeover: the holder may change, but the
  // emission order must not.
  return enqueueSessionEvent(host, target.sessionId, event, encoded);
}
