import { describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';

import { parseFrame } from '@fokink/mud-test-support';

import { dropLines } from '../support/connection-layer.events.ts';
import {
  connectionEvent,
  disconnectLines,
  frameLabels,
  sessionEvent,
  sessionHarness,
} from './connection-layer.events.backlog.support.ts';

function highLines(
  lines: Record<string, unknown>[],
): Record<string, unknown>[] {
  return lines.filter((line) => line.code === 'EVENT_BACKLOG_HIGH');
}

/** Wire size of the event frame a test emits with payload `'x'`. */
function eventBytes(eventId: string): number {
  return Buffer.byteLength(
    JSON.stringify({
      kind: 'event',
      eventId,
      event: 'note',
      payload: 'x',
    }),
    'utf8',
  );
}

interface BoundCase {
  readonly bound: 'frame' | 'byte';
  readonly payload: unknown;
  readonly bounds: (frameBytes: number) => {
    readonly maxQueuedEvents: number;
    readonly maxQueuedEventBytes: number;
  };
}

const connectionBoundCases: readonly BoundCase[] = [
  {
    bound: 'frame',
    payload: 'x',
    bounds: () => ({ maxQueuedEvents: 2, maxQueuedEventBytes: 1_000_000 }),
  },
  {
    bound: 'byte',
    // Non-ASCII payload: its UTF-8 wire size is larger than its code-unit
    // length, so the charged size must follow the bytes the transport sends.
    payload: '洞穴',
    bounds: (frameBytes) => ({
      maxQueuedEvents: 100,
      maxQueuedEventBytes: frameBytes * 2,
    }),
  },
];

const sessionBoundCases: readonly BoundCase[] = [
  {
    bound: 'frame',
    payload: { text: 'held' },
    bounds: () => ({ maxQueuedEvents: 2, maxQueuedEventBytes: 1_000_000 }),
  },
  {
    bound: 'byte',
    // CJK payload: the UTF-8 frame is larger than its code-unit length, so only
    // a byte-based bound can be the one that trips here.
    payload: { text: '洞窟洞窟' },
    bounds: (frameBytes) => ({
      maxQueuedEvents: 100,
      maxQueuedEventBytes: frameBytes * 2,
    }),
  },
];

describe('ConnectionLayer event backlog bounds', () => {
  test.each(connectionBoundCases)(
    'closes the connection at the $bound bound instead of dropping the event',
    async ({ payload, bounds }) => {
      const frameBytes = Buffer.byteLength(
        JSON.stringify({
          kind: 'event',
          eventId: 'e:0',
          event: 'note',
          payload,
        }),
        'utf8',
      );
      const { maxQueuedEvents, maxQueuedEventBytes } = bounds(frameBytes);
      const h = sessionHarness({ maxQueuedEvents, maxQueuedEventBytes });
      await h.layer.start();
      h.transport.connect('c1');
      await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

      // The first event is on the wire but not settled (counted until it is);
      // the second fills the queue, so the third is the one that overflows.
      const held = h.transport.holdSends('c1');
      void h.deliver(connectionEvent('e:0', payload));
      void h.deliver(connectionEvent('e:1', payload));
      await held.entered;
      await h.deliver(connectionEvent('e:2', payload));

      // The frame is not discarded: the connection that could not accept it is
      // closed with the event-backlog reason so the client learns and reconnects.
      expect(h.transport.closedWith('c1')).toEqual({
        reason: 'event-backlog',
      });
      const disconnects = disconnectLines(h.logs());
      expect(disconnects).toHaveLength(1);
      expect(disconnects[0]).toMatchObject({
        level: 'warn',
        connectionId: 'c1',
        buffer: 'connection',
        eventId: 'e:2',
        event: 'note',
        queuedEvents: 2,
        queuedEventBytes: frameBytes * 2,
        maxQueuedEvents,
        maxQueuedEventBytes,
        closeReason: 'event-backlog',
      });
      expect(disconnects[0]).not.toHaveProperty('closeCode');
      expect(h.layer.health().eventBacklog.backlogDisconnects).toBe(1);

      // The frame already handed to the transport is left to its own outcome;
      // the queued one is never written, because the connection is gone.
      held.release();
      await h.eventsSettled();
      expect(frameLabels(h.transport.sentTo('c1'))).toEqual(['bind', 'e:0']);
    },
  );

  test.each(sessionBoundCases)(
    'closes the Session holder at the Session $bound bound',
    async ({ payload, bounds }) => {
      const frameBytes = Buffer.byteLength(
        JSON.stringify({
          kind: 'event',
          eventId: 'e:1',
          event: 'note',
          payload,
        }),
        'utf8',
      );
      const { maxQueuedEvents, maxQueuedEventBytes } = bounds(frameBytes);
      const h = sessionHarness({ maxQueuedEvents, maxQueuedEventBytes });
      await h.layer.start();
      h.transport.connect('c1');
      await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

      // e:0 is handed to c1's connection queue and held there; e:1 and e:2 fill
      // the Session's own queue, so e:3 is the one the Session bound refuses.
      const held = h.transport.holdSends('c1');
      void h.deliver(sessionEvent('e:0', payload));
      await held.entered;
      void h.deliver(sessionEvent('e:1', payload));
      void h.deliver(sessionEvent('e:2', payload));
      await h.deliver(sessionEvent('e:3', payload));

      // The Session queue has no connection of its own, so the holder is the
      // connection to close.
      expect(h.transport.closedWith('c1')).toMatchObject({
        reason: 'event-backlog',
      });
      const disconnects = disconnectLines(h.logs());
      expect(disconnects).toHaveLength(1);
      expect(disconnects[0]).toMatchObject({
        buffer: 'session',
        connectionId: 'c1',
        sessionId: 's1',
        eventId: 'e:3',
        queuedEvents: 2,
        queuedEventBytes: frameBytes * 2,
        maxQueuedEvents,
        maxQueuedEventBytes,
      });
      expect(h.layer.health().eventBacklog.backlogDisconnects).toBe(1);

      held.release();
      await h.eventsSettled();
      // Nothing more is written to the connection that overflowed.
      expect(frameLabels(h.transport.sentTo('c1'))).toEqual(['bind', 'e:0']);
    },
  );

  test('drops a Session event with no holder instead of closing anything', async () => {
    const h = sessionHarness({ maxQueuedEvents: 1 });
    await h.layer.start();
    h.transport.connect('c1');

    // No holder exists, so there is no connection to close: the overflow has no
    // target to act on and the event is the ordinary target-missing drop.
    await h.deliver(sessionEvent('e:0', 'x'));
    await h.deliver(sessionEvent('e:1', 'x'));

    expect(h.transport.closedWith('c1')).toBeUndefined();
    expect(disconnectLines(h.logs())).toEqual([]);
    expect(dropLines(h.logs()).map((line) => line.eventId)).toContain('e:1');
    expect(h.layer.health().eventBacklog.backlogDisconnects).toBe(0);
  });

  test('logs an overflowed Session event when no holder exists', async () => {
    const h = sessionHarness({
      maxQueuedEvents: 1,
      maxQueuedEventBytes: 1_000_000,
    });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    // e:0 occupies the connection writer, so e:1 stays in the Session queue and
    // makes it full. The disconnect then removes the holder while the pump is
    // still blocked on e:0, which is the state the overflow branch handles.
    const held = h.transport.holdSends('c1');
    void h.deliver(sessionEvent('e:0', 'x'));
    await held.entered;
    void h.deliver(sessionEvent('e:1', 'x'));
    await h.transport.disconnect('c1');
    void h.deliver(sessionEvent('e:2', 'x'));

    // e:2 is refused by the full queue, not delivered, and the refusal is a
    // target-missing drop: there is no holder left to close.
    expect(dropLines(h.logs())).toMatchObject([
      {
        eventId: 'e:2',
        targetKind: 'session',
        sessionId: 's1',
        reason: 'no connection holds the session',
        count: 1,
      },
    ]);
    expect(h.transport.closedWith('c1')).toBeUndefined();
    expect(h.layer.health().eventBacklog.backlogDisconnects).toBe(0);

    held.release();
    await h.eventsSettled();
  });

  test('applies the documented defaults when no bound is passed', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    // Observed through the overflow log, not a private field: the first frame
    // is held on the wire and the next 1023 fill the queue to 1024, so the
    // 1025th event is the one refused.
    const held = h.transport.holdSends('c1');
    void h.deliver(connectionEvent('e:0'));
    for (let i = 1; i <= 1023; i += 1) {
      void h.deliver(connectionEvent(`e:${i}`));
    }
    await held.entered;
    expect(disconnectLines(h.logs())).toEqual([]);

    void h.deliver(connectionEvent('e:1024'));
    const disconnects = disconnectLines(h.logs());
    expect(disconnects.map((line) => line.eventId)).toEqual(['e:1024']);
    expect(disconnects[0]).toMatchObject({
      buffer: 'connection',
      queuedEvents: 1024,
      maxQueuedEvents: 1024,
      maxQueuedEventBytes: 4 * 1024 * 1024,
    });

    held.release();
    await h.eventsSettled();
  });
});

describe('ConnectionLayer aggregate backlog warning', () => {
  test('warns once when the aggregate crosses the threshold and stays crossed', async () => {
    const bytes = eventBytes('e:0');
    const h = sessionHarness({
      maxQueuedEvents: 100,
      maxQueuedEventBytes: 1_000_000,
      eventBacklogWarnBytes: bytes * 2,
    });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    // e:0 is on the wire and held; e:1 and e:2 pile up behind it. The second
    // accepted frame is what reaches the threshold, and the third must not
    // report again.
    const held = h.transport.holdSends('c1');
    void h.deliver(sessionEvent('e:0', 'x'));
    void h.deliver(sessionEvent('e:1', 'x'));
    void h.deliver(sessionEvent('e:2', 'x'));
    await held.entered;

    const warnings = highLines(h.logs());
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      bytes: bytes * 2,
      frames: 2,
      activeConnections: 1,
      warnBytes: bytes * 2,
    });

    // The warning is an observation: every accepted event is still written.
    held.release();
    await h.eventsSettled();
    expect(
      h.transport
        .sentTo('c1')
        .map(parseFrame)
        .filter((frame) => frame.kind === 'event')
        .map((frame) => frame.eventId),
    ).toEqual(['e:0', 'e:1', 'e:2']);
    expect(dropLines(h.logs())).toEqual([]);
  });

  test('rearms only after the aggregate drains to empty', async () => {
    const bytes = eventBytes('e:0');
    const h = sessionHarness({
      maxQueuedEvents: 100,
      maxQueuedEventBytes: 1_000_000,
      eventBacklogWarnBytes: bytes * 2,
    });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    const held = h.transport.holdSends('c1');
    void h.deliver(sessionEvent('e:0', 'x'));
    void h.deliver(sessionEvent('e:1', 'x'));
    await held.entered;
    expect(highLines(h.logs())).toHaveLength(1);

    // Draining everything ends the episode; nothing is logged for the recovery
    // itself, only for the next crossing.
    held.release();
    await h.eventsSettled();
    expect(h.layer.health().eventBacklog.frames).toBe(0);
    expect(highLines(h.logs())).toHaveLength(1);

    const again = h.transport.holdSends('c1');
    void h.deliver(sessionEvent('e:2', 'x'));
    void h.deliver(sessionEvent('e:3', 'x'));
    await again.entered;
    expect(highLines(h.logs())).toHaveLength(2);

    again.release();
    await h.eventsSettled();
  });

  test.each([
    { frames: 20, thresholdFrames: 3 },
    // One frame is the whole backlog: it crosses the threshold on entry, then
    // leaves the Session queue for the connection queue in two calls.
    { frames: 1, thresholdFrames: 1 },
  ] as const)(
    'a backlog that stays above the threshold logs once across $frames frame(s)',
    async ({ frames, thresholdFrames }) => {
      const bytes = eventBytes('e:0');
      const h = sessionHarness({
        maxQueuedEvents: 100,
        maxQueuedEventBytes: 1_000_000,
        eventBacklogWarnBytes: bytes * thresholdFrames,
      });
      await h.layer.start();
      h.transport.connect('c1');
      await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

      // Every Session frame is charged to the Session queue and then to the
      // connection queue, so the total dips by one between the two calls. With a
      // rearm rule of "below the threshold" that dip would re-arm and the next add
      // would warn again, once per frame. Only draining to empty may re-arm.
      const held = h.transport.holdSends('c1');
      for (let i = 0; i < frames; i += 1) {
        void h.deliver(sessionEvent(`e:${i}`, 'x'));
      }
      await held.entered;
      expect(highLines(h.logs())).toHaveLength(1);

      held.release();
      await h.eventsSettled();
      // The frames were all written: the warning never blocked a delivery.
      expect(h.layer.health().eventBacklog.frames).toBe(0);
      expect(highLines(h.logs())).toHaveLength(1);
      expect(dropLines(h.logs())).toEqual([]);
    },
  );

  test('does not warn while the aggregate stays below the threshold', async () => {
    const bytes = eventBytes('e:0');
    const h = sessionHarness({
      maxQueuedEvents: 100,
      maxQueuedEventBytes: 1_000_000,
      eventBacklogWarnBytes: bytes * 10,
    });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    const held = h.transport.holdSends('c1');
    for (let i = 0; i < 5; i += 1) {
      void h.deliver(sessionEvent(`e:${i}`, 'x'));
    }
    await held.entered;

    expect(highLines(h.logs())).toEqual([]);
    held.release();
    await h.eventsSettled();
    expect(highLines(h.logs())).toEqual([]);
  });
});
