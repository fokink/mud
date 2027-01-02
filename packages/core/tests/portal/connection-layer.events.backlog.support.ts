import { Buffer } from 'node:buffer';

import { parseFrame, withDeadline } from '@fokink/mud-test-support';

import { deliverServerEvent } from '../../src/portal/connection-events.ts';
import type { ServerEvent } from '../../src/shared/events.ts';
import {
  sessionHarness as queueHarness,
  sessionWaitEntered,
} from './connection-layer.queue.support.ts';

/** Keep the delivery promises so a test can wait for the backlog to drain. */
export function sessionHarness(
  options: Parameters<typeof queueHarness>[0] = {},
) {
  const h = queueHarness(options);
  const host = h.layer['host'];
  const deliveries: Promise<void>[] = [];
  return {
    ...h,
    deliver: (event: ServerEvent): Promise<void> => {
      const delivery = deliverServerEvent(host, event);
      deliveries.push(delivery);
      return delivery;
    },
    eventsSettled: (): Promise<void[]> => Promise.all(deliveries),
    sessionWaitEntered: (connectionId: string) =>
      sessionWaitEntered(h.layer, connectionId),
  };
}

export const twoFrameBounds = {
  maxQueuedEvents: 2,
  maxQueuedEventBytes: 1_000_000,
} as const;

/** Compute the expected wire charge independently of the layer's codec. */
export function eventBytes(eventId: string, payload: unknown): number {
  return Buffer.byteLength(
    JSON.stringify({ kind: 'event', eventId, event: 'note', payload }),
    'utf8',
  );
}

export async function boundBacklogHarness(
  resources: AsyncDisposableStack,
  options: Parameters<typeof sessionHarness>[0],
) {
  const h = sessionHarness(options);
  await h.layer.start();
  resources.defer(() => h.layer.stop());
  h.transport.connect('c1');
  await h.transport.receive('c1', '{"id":"bind","method":"bind"}');
  return {
    ...h,
    holdWriter() {
      const held = h.transport.holdSends('c1');
      // Even a failed assertion must unblock the writer before layer.stop().
      const release = () => held.release();
      resources.defer(release);
      return {
        release,
        waitForWrite: () =>
          withDeadline(held.entered, 1000, 'event writer did not start'),
      };
    },
  };
}

type BoundHarness = Awaited<ReturnType<typeof boundBacklogHarness>>;

/** e:0 is still charged on the wire, e:1 fills the queue and e:2 overflows. */
export async function overflowConnectionQueue(
  h: BoundHarness,
  payload: unknown,
) {
  const held = h.holdWriter();
  void h.deliver(connectionEvent('e:0', payload));
  const queued = h.deliver(connectionEvent('e:1', payload));
  await held.waitForWrite();
  await h.deliver(connectionEvent('e:2', payload));
  return { held, queued };
}

/** Only e:1 and e:2 fill the Session queue: e:0 already owns the writer. */
export async function prepareSessionQueue(h: BoundHarness, payload: unknown) {
  const held = h.holdWriter();
  void h.deliver(sessionEvent('e:0', payload));
  await held.waitForWrite();
  return {
    held,
    // Keep the fill synchronous so health() or e:3 observes the charge
    // before a microtask can make delayed accounting look correct.
    fillSessionQueue: () => {
      void h.deliver(sessionEvent('e:1', payload));
      void h.deliver(sessionEvent('e:2', payload));
    },
  };
}

export function connectionEvent(
  eventId: string,
  payload: unknown = 'x',
): ServerEvent {
  return {
    eventId,
    targets: [{ kind: 'connection', connectionId: 'c1' }],
    event: 'note',
    payload,
  };
}

export function sessionEvent(eventId: string, payload: unknown): ServerEvent {
  return {
    eventId,
    targets: [{ kind: 'session', sessionId: 's1' }],
    event: 'note',
    payload,
  };
}

export function frameLabels(
  frames: readonly (string | Uint8Array)[],
): unknown[] {
  return frames.map(parseFrame).map((frame) => frame.id ?? frame.eventId);
}

export function disconnectLines(
  lines: Record<string, unknown>[],
): Record<string, unknown>[] {
  return lines.filter((line) => line.code === 'EVENT_BACKLOG_DISCONNECTED');
}
