import { describe, expect, test } from 'bun:test';

import { nextTurn, withDeadline } from '@fokink/mud-test-support';

import { BACKLOG_CLOSED_REASON } from '../../src/portal/connection-state.ts';
import { dropLines } from '../support/connection-layer.events.ts';
import {
  connectionEvent,
  disconnectLines,
  frameLabels,
  sessionEvent,
  sessionHarness,
} from './connection-layer.events.backlog.support.ts';

describe('ConnectionLayer event backlog bounds', () => {
  test('lets a request already executing settle instead of cancelling it', async () => {
    const h = sessionHarness({
      maxQueuedEvents: 1,
      maxQueuedEventBytes: 1_000_000,
    });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    // A hanging request occupies c1's writer and stays in flight while the
    // event that overflows the queue arrives.
    const hanging = h.transport.receive('c1', '{"id":"work","method":"hang"}');
    await h.executing;
    void h.deliver(connectionEvent('e:0'));
    await h.deliver(connectionEvent('e:1'));

    expect(h.transport.closedWith('c1')).toMatchObject({
      reason: 'event-backlog',
    });
    // The backlog close is not a client disconnect: the request keeps running,
    // and the executor was never asked to cancel it.
    expect(h.controlled.started).toContain('hang');
    expect(h.controlled.finished).not.toContain('hang');
    expect(h.controlled.cancelled).toEqual([]);

    h.controlled.release();
    await hanging;
    await h.eventsSettled();

    // It ran to completion; the result simply had nowhere to go.
    expect(h.controlled.finished).toContain('hang');
    expect(h.controlled.cancelled).toEqual([]);
    expect(
      h.logs().filter((line) => line.code === 'TRANSPORT_SEND_FAILED'),
    ).toHaveLength(1);
  });

  test('a late successful bind after the backlog close cannot steal the live holder route', async () => {
    const h = sessionHarness({
      maxQueuedEvents: 1,
      maxQueuedEventBytes: 1_000_000,
      sessionOf: (method) =>
        method === 'hang' || method === 'bind' ? 's1' : undefined,
    });
    await h.layer.start();
    h.transport.connect('c1');
    h.transport.connect('c2');
    h.transport.deferCloseReport('c1');
    // This public login started unbound, so c2 can bind while it is pending.
    const login = h.transport.receive(
      'c1',
      '{"id":"old-login","method":"hang"}',
    );
    await h.executing;
    await h.transport.receive('c2', '{"id":"new-login","method":"bind"}');

    try {
      void h.deliver(connectionEvent('e:0'));
      await h.deliver(connectionEvent('e:1'));
      expect(h.transport.closedWith('c1')).toMatchObject({
        reason: 'event-backlog',
      });
      expect(h.controlled.finished).not.toContain('hang');
      h.controlled.release();
      await login;
      expect(h.controlled.finished).toContain('hang');
      await h.transport.receive('c2', '{"id":"before-report","method":"work"}');
      expect(h.controlled.requests.at(-1)?.sessionId).toBe('s1');

      await h.transport.reportClose('c1');
      await h.transport.receive('c2', '{"id":"after-report","method":"work"}');
      expect(h.controlled.requests.at(-1)?.sessionId).toBe('s1');
      await h.deliver(sessionEvent('e:live', 'live holder'));
      expect(frameLabels(h.transport.sentTo('c2'))).toEqual([
        'new-login',
        'before-report',
        'after-report',
        'e:live',
      ]);
      expect(
        h.logs().filter((line) => line.code === 'TRANSPORT_SEND_FAILED'),
      ).toMatchObject([{ clientRequestId: 'old-login' }]);
      expect(h.logs().filter((line) => line.msg === 'request failed')).toEqual(
        [],
      );
    } finally {
      h.controlled.release();
      await login;
      await h.layer.stop();
    }
  });

  test('does not start a request that was still queued at the overflow', async () => {
    const h = sessionHarness({
      maxQueuedEvents: 1,
      maxQueuedEventBytes: 1_000_000,
    });
    await h.layer.start();
    h.transport.connect('c1');

    // The report of the close is withheld, as a transport may deliver it after
    // `close()` returns. The writer's next drain turn is a microtask, so without
    // a fence at the decision the queued request would start in this window.
    h.transport.deferCloseReport('c1');
    const hanging = h.transport.receive('c1', '{"id":"a","method":"hang"}');
    await h.executing;
    const queued = h.transport.receive('c1', '{"id":"b","method":"work"}');
    expect(h.controlled.started).toEqual(['hang']);

    // One frame fills the queue and the next overflows it: the connection is
    // closed for backlog while the request still waits behind `hang`.
    void h.deliver(connectionEvent('e:0'));
    await h.deliver(connectionEvent('e:1'));
    expect(h.transport.closedWith('c1')).toMatchObject({
      reason: 'event-backlog',
    });

    h.controlled.release();
    await hanging;
    await queued;
    await h.eventsSettled();

    // Only the request that had already started ran; the queued one never
    // reached the executor, and it was not answered either: a shutdown refusal
    // would misreport why the layer stopped serving it.
    expect(h.controlled.started).toEqual(['hang']);
    expect(h.controlled.finished).toEqual(['hang']);
    const dropped = h
      .logs()
      .filter((line) => line.msg === 'request dropped before start');
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({
      requestId: expect.any(String),
      connectionId: 'c1',
      clientRequestId: 'b',
      method: 'work',
      code: 'TRANSPORT_CLOSED',
      reason: BACKLOG_CLOSED_REASON,
    });
    expect(
      h.logs().filter((line) => line.code === 'FRAMEWORK_SHUTDOWN'),
    ).toEqual([]);

    await h.transport.reportClose('c1');
  });

  test('drops a request parked on the Session barrier when the overflow closes it', async () => {
    const h = sessionHarness({
      maxQueuedEvents: 1,
      maxQueuedEventBytes: 1_000_000,
    });
    await h.layer.start();
    // c2 binds s1 and starts a request that never returns, so its terminal
    // barrier stays open. c1 then takes s1 over and its request parks on that
    // barrier — the path `startAfterGate` reports `false` from, which is
    // different from waiting in the connection's own writer queue.
    h.transport.connect('c2');
    await h.transport.receive('c2', '{"id":"b2","method":"bind"}');
    const hanging = h.transport.receive('c2', '{"id":"h2","method":"hang"}');
    await h.executing;

    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"b1","method":"bind"}');
    h.transport.deferCloseReport('c1');
    const entered = h.sessionWaitEntered('c1');
    const parked = h.transport.receive('c1', '{"id":"p1","method":"work"}');
    await entered;
    expect(h.controlled.started).toEqual(['bind', 'hang', 'bind']);

    // c1's event queue overflows while its request waits on the Session.
    void h.deliver(connectionEvent('e:0', 'c1'));
    await h.deliver(connectionEvent('e:1', 'c1'));
    expect(h.transport.closedWith('c1')).toMatchObject({
      reason: 'event-backlog',
    });

    await withDeadline(
      parked,
      1000,
      'the backlog close should release the Session wait',
    );
    await h.eventsSettled();

    // The wait ended because the layer aborted the connection, not because the
    // Session became available: the parked request never ran, and the refusal
    // did not claim a shutdown that is not happening.
    expect(h.controlled.requests.map((request) => request.method)).toEqual([
      'bind',
      'hang',
      'bind',
    ]);
    expect(
      h.controlled.requests.map((request) => request.clientRequestId),
    ).not.toContain('p1');
    expect(
      h.logs().filter((line) => line.code === 'FRAMEWORK_SHUTDOWN'),
    ).toEqual([]);
    expect(
      h
        .logs()
        .filter((line) => line.msg === 'request dropped before start')
        .map((line) => line.reason),
    ).toEqual([BACKLOG_CLOSED_REASON]);

    h.controlled.release();
    await hanging;
    await h.transport.reportClose('c1');
  });

  test('drops the frames still queued behind the overflow with a backlog reason', async () => {
    const h = sessionHarness({
      maxQueuedEvents: 2,
      maxQueuedEventBytes: 1_000_000,
    });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    // e:0 is held on the wire, e:1 fills the queue, e:2 overflows it. The close
    // then aborts the queue, so e:1 is dropped unwritten.
    const held = h.transport.holdSends('c1');
    void h.deliver(connectionEvent('e:0'));
    const queued = h.deliver(connectionEvent('e:1'));
    await held.entered;
    await h.deliver(connectionEvent('e:2'));
    await queued;

    const drops = dropLines(h.logs());
    expect(drops).toHaveLength(1);
    expect(drops[0]).toMatchObject({
      eventId: 'e:1',
      targetKind: 'connection',
      connectionId: 'c1',
      // Distinguishable from a client that simply left: this drop is the
      // layer's own decision, and the two need different follow-up.
      reason: BACKLOG_CLOSED_REASON,
    });
    expect(drops[0]?.droppedTotal).toBe(1);

    held.release();
    await h.eventsSettled();
  });

  test('serves a reconnected client after a backlog close', async () => {
    const h = sessionHarness({
      maxQueuedEvents: 1,
      maxQueuedEventBytes: 1_000_000,
    });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');

    const held = h.transport.holdSends('c1');
    void h.deliver(connectionEvent('e:0'));
    await h.deliver(connectionEvent('e:1'));
    expect(h.transport.closedWith('c1')).toMatchObject({
      reason: 'event-backlog',
    });
    held.release();
    await h.eventsSettled();

    // The same Session comes back on a fresh connection (ids are never reused)
    // and the layer serves it normally.
    h.transport.connect('c2');
    await h.transport.receive('c2', '{"id":"login","method":"bind"}');
    await h.transport.receive('c2', '{"id":"after","method":"work"}');
    expect(frameLabels(h.transport.sentTo('c2'))).toEqual(['login', 'after']);
    expect(h.transport.closedWith('c2')).toBeUndefined();
  });

  test('a synchronous backlog close failure cannot swallow another connection’s reply or later events', async () => {
    const h = sessionHarness({
      maxQueuedEventBytes: 256,
      createRequestId: () => 'request',
      eventsOf: ({ method }) =>
        method === 'emit'
          ? [
              {
                targets: [{ kind: 'session', sessionId: 's1' }],
                event: 'large',
                payload: 'x'.repeat(256),
              },
              {
                targets: [{ kind: 'connection', connectionId: 'sender' }],
                event: 'small',
                payload: null,
              },
            ]
          : undefined,
    });
    await h.layer.start();
    const holder = h.transport.connect('holder');
    await h.transport.receive('holder', '{"id":"login","method":"bind"}');
    holder.close = () => {
      throw new Error('socket already gone');
    };
    h.transport.connect('sender');
    try {
      await h.transport.receive('sender', '{"id":"emit","method":"emit"}');
      await nextTurn();
      expect(frameLabels(h.transport.sentTo('sender'))).toEqual([
        'emit',
        'request:1',
      ]);
      expect(disconnectLines(h.logs())).toMatchObject([
        { connectionId: 'holder', closeReason: 'event-backlog' },
      ]);
      expect(
        h.logs().filter((line) => line.reason === 'socket already gone'),
      ).toMatchObject([{ level: 'warn', connectionId: 'holder' }]);
    } finally {
      await h.layer.stop();
    }
  });

  test('reports a close that the transport refuses after an overflow', async () => {
    const h = sessionHarness({
      maxQueuedEvents: 1,
      maxQueuedEventBytes: 1_000_000,
    });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');
    h.transport.failClose('c1', new Error('socket already gone'));

    void h.deliver(connectionEvent('e:0'));
    await h.deliver(connectionEvent('e:1'));

    // The overflow is still recorded, and the failed close is a warning rather
    // than an escaping rejection: there is no caller to hand it to.
    expect(disconnectLines(h.logs())).toHaveLength(1);
    const failed = h
      .logs()
      .filter(
        (line) =>
          line.msg ===
          'connection could not be closed after an event backlog overflow',
      );
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      level: 'warn',
      connectionId: 'c1',
      reason: 'socket already gone',
    });
    expect(h.layer.health().eventBacklog.backlogDisconnects).toBe(1);
  });

  test('closes the connection once for a flood and leaves the rest of the layer serving', async () => {
    const h = sessionHarness({
      maxQueuedEvents: 2,
      maxQueuedEventBytes: 1_000_000,
    });
    await h.layer.start();
    h.transport.connect('c1');
    h.transport.connect('c2');
    await h.transport.receive('c1', '{"id":"bind","method":"bind"}');
    await h.transport.receive('c2', '{"id":"bind2","method":"bind2"}');

    // A slow reader: the first frame is held on the wire, the next fills the
    // queue, and the first event after that closes the connection. Later events
    // for the same connection find it gone and are ordinary target-missing
    // drops, not a second close and not a per-event backlog line.
    const held = h.transport.holdSends('c1');
    void h.deliver(connectionEvent('e:0'));
    void h.deliver(connectionEvent('e:1'));
    await held.entered;
    for (let i = 2; i < 200; i += 1) {
      void h.deliver(connectionEvent(`e:${i}`));
    }

    expect(h.transport.closedWith('c1')).toMatchObject({
      reason: 'event-backlog',
    });
    // One line for the close, not one per refused event: the shape that used to
    // write a warn per event.
    const disconnects = disconnectLines(h.logs());
    expect(disconnects).toHaveLength(1);
    expect(disconnects[0]).toMatchObject({
      buffer: 'connection',
      eventId: 'e:2',
      connectionId: 'c1',
    });
    // One connection closed, so the probe sees one, not the event count.
    expect(h.layer.health().eventBacklog.backlogDisconnects).toBe(1);

    // c2 never overflowed: it is untouched and still serves requests.
    expect(h.transport.closedWith('c2')).toBeUndefined();
    await h.transport.receive('c2', '{"id":"after","method":"work"}');
    expect(frameLabels(h.transport.sentTo('c2'))).toContain('after');

    held.release();
    await h.eventsSettled();
  });
});
