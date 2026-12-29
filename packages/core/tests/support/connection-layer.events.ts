import { parseFrame } from 'mud-framework-test-support';

import type { EventBacklogSnapshot } from '../../src/portal/event-backlog.ts';
import type {
  BufferedServerEvent,
  ServerEvent,
} from '../../src/shared/events.ts';

/** No buffered or in-flight frames, and no backlog disconnect since start. */
export const EMPTY_BACKLOG = Object.freeze({
  connections: 0,
  frames: 0,
  bytes: 0,
  backlogDisconnects: 0,
} satisfies EventBacklogSnapshot);

export function roomEvent(
  eventId: string,
  overrides: Partial<BufferedServerEvent> = {},
): ServerEvent {
  return {
    eventId,
    targets: [{ kind: 'connection', connectionId: 'c1' }],
    event: 'room.description',
    payload: { text: 'a cave' },
    ...overrides,
  };
}

export function sessionEvent(
  eventId: string,
  payload: unknown,
  sessionId = 's1',
): ServerEvent {
  return roomEvent(eventId, {
    targets: [{ kind: 'session', sessionId }],
    payload,
  });
}

export interface FrameSource {
  sentTo(connectionId: string): readonly (string | Uint8Array)[];
}

export function framesOf(
  source: FrameSource,
  connectionId: string,
): Record<string, unknown>[] {
  return source.sentTo(connectionId).map(parseFrame);
}

/** Decode every frame before filtering, preserving write order. */
export function eventFrames(
  source: FrameSource,
  connectionId: string,
): Record<string, unknown>[] {
  return framesOf(source, connectionId).filter(
    (frame) => frame.kind === 'event',
  );
}

export function dropLines(
  lines: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  return lines.filter((line) => line.code === 'EVENT_DROPPED');
}

export function sendFailures(
  lines: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  return lines.filter((line) => line.code === 'TRANSPORT_SEND_FAILED');
}
