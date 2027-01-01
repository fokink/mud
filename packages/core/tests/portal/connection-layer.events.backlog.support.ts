import { parseFrame } from '@fokink/mud-test-support';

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
