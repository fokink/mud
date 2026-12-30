import { describe, expect, test } from 'bun:test';
import { nextTurn } from 'mud-framework-test-support';
import { ConnectionLayer, JsonCodec } from '../../src/index.ts';
import type { NoticeBatch } from '../../src/index.ts';
import { FakeTransport } from '../fixtures/fake-transport.ts';
import { framesOf } from '../support/connection-layer.events.ts';
import {
  flushUntil,
  harness,
  messagesOf,
  requestMessages,
  serverAt,
  successMessage,
} from '../support/ipc-executor.ts';
import { layerLogs, sessionHarness } from '../support/layer-harness.ts';

function batch(workId: string, sessionIds = ['s1']): NoticeBatch {
  return {
    workId,
    events: [
      {
        event: 'tick',
        payload: workId,
        targets: sessionIds.map((sessionId) => ({
          kind: 'session',
          sessionId,
        })),
      },
    ],
  };
}

const bind = '{"id":"l","method":"bind"}';

describe('ConnectionLayer notice delivery', () => {
  test('uses one encoding and the current Session holders, never connection addresses or client responses', async () => {
    const json = new JsonCodec();
    let encoded = 0;
    const h = sessionHarness({
      codec: {
        decode: (raw) => json.decode(raw),
        encode: (frame) => {
          if ('kind' in frame) encoded += 1;
          return json.encode(frame);
        },
      },
    });
    await h.layer.start();
    try {
      h.transport.connect('old');
      h.transport.connect('new');
      await h.transport.receive('old', bind);
      await h.transport.receive('new', bind);
      await h.controlled.notify(batch('w', ['s1', 's1', 'missing']));
      // Deliberately simulate a malformed custom executor, outside the TS contract.
      await h.controlled.notify({
        workId: 'bad',
        events: [
          {
            event: 'fake',
            payload: 1,
            // @ts-expect-error A notice cannot target any connection, even a known holder.
            targets: [{ kind: 'connection', connectionId: 'new' }],
          },
        ],
      });
      await nextTurn();
      expect(
        h.logs().filter((line) => line.code === 'INVALID_NOTICE'),
      ).toHaveLength(1);
      expect(
        h.logs().filter((line) => line.code === 'EVENT_DROPPED'),
      ).toMatchObject([{ sessionId: 'missing' }]);
      expect(encoded).toBe(1);
      const frame = {
        kind: 'event',
        event: 'tick',
        eventId: 'work:w#0',
        payload: 'w',
      };
      expect(framesOf(h.transport, 'old')).toEqual([
        { id: 'l', ok: true, result: 'bind' },
      ]);
      expect(framesOf(h.transport, 'new')).toEqual([
        { id: 'l', ok: true, result: 'bind' },
        frame,
        frame,
      ]);
    } finally {
      await h.layer.stop();
    }
  });

  test('a slow holder consumes the shared backlog, not a notice credit or a committed request outcome', async () => {
    const h = harness({ readyOnActivate: true, maxPendingNotices: 1 });
    const { logger, logs } = layerLogs();
    const transport = new FakeTransport();
    const layer = new ConnectionLayer({
      transport,
      executor: h.executor,
      logger,
      maxQueuedEvents: 1,
    });
    await layer.start();
    const server = serverAt(h, 0);
    transport.connect('c');
    try {
      const binding = transport.receive('c', bind);
      await flushUntil(() => requestMessages(server).length === 1);
      const req = requestMessages(server)[0];
      if (!req) throw new Error('no request');
      const held = transport.holdSends('c');
      server.send(
        successMessage(req.requestId, req.attemptId, 'committed', {
          type: 'bind',
          sessionId: 's1',
        }),
      );
      await held.entered;
      server.send({ type: 'notice', ...batch('first') });
      await nextTurn();
      expect(layer.health().eventBacklog.frames).toBe(1);
      expect(messagesOf(server).at(-1)).toEqual({
        type: 'credit',
        generation: 1,
        workId: 'first',
      });
      server.send({ type: 'notice', ...batch('second') });
      server.send({ type: 'notice', ...batch('third') });
      await nextTurn();
      expect(transport.closedWith('c')).toEqual({ reason: 'event-backlog' });
      expect(
        messagesOf(server).filter((m) => m.type === 'credit'),
      ).toHaveLength(3);
      expect(
        logs().filter((line) => line.code === 'EVENT_BACKLOG_DISCONNECTED'),
      ).toMatchObject([
        { connectionId: 'c', sessionId: 's1', maxQueuedEvents: 1 },
      ]);
      held.release();
      await binding;
      expect(framesOf(transport, 'c')).toEqual([
        { id: 'l', ok: true, result: 'committed' },
      ]);
      expect(
        h.logs().filter((line) => line.msg === 'result received'),
      ).toHaveLength(1);
    } finally {
      await layer.stop();
    }
  });

  test('stop re-entered by event encoding cannot refill a discarded Session queue', async () => {
    const codec = new JsonCodec();
    let stopped: Promise<void> | undefined;
    const h = sessionHarness({
      codec: {
        decode: (raw) => codec.decode(raw),
        encode: (frame) => {
          if ('kind' in frame) stopped = h.layer.stop();
          return codec.encode(frame);
        },
      },
    });
    await h.layer.start();
    h.transport.connect('c');
    await h.transport.receive('c', bind);
    await h.controlled.notify(batch('interrupted'));
    expect(stopped).toBeDefined();
    await stopped;
    expect(
      h.logs().filter((line) => line.code === 'EVENT_DROPPED'),
    ).toMatchObject([{ eventId: 'work:interrupted#0', reason: 'shutdown' }]);
    expect(h.layer.health().eventBacklog.frames).toBe(0);
  });

  test('Portal stop revokes the grant and rejects both sources before draining requests', async () => {
    const h = harness({ readyOnActivate: true });
    const { logger, logs } = layerLogs();
    const transport = new FakeTransport();
    const layer = new ConnectionLayer({
      transport,
      executor: h.executor,
      logger,
    });
    await layer.start();
    const server = serverAt(h, 0);
    transport.connect('c');
    const binding = transport.receive('c', bind);
    await flushUntil(() => requestMessages(server).length === 1);
    const req = requestMessages(server)[0];
    if (!req) throw new Error('missing bind request');
    server.send(
      successMessage(req.requestId, req.attemptId, 'ok', {
        type: 'bind',
        sessionId: 's1',
      }),
    );
    await binding;
    const pending = transport.receive('c', '{"id":"w","method":"wait"}');
    await flushUntil(() => requestMessages(server).length === 2);
    const last = requestMessages(server)[1];
    if (!last) throw new Error('missing wait request');
    server.send({ type: 'notice', ...batch('queued') });
    await nextTurn();
    expect(layer.health().eventBacklog.frames).toBe(1);
    const stop = layer.stop();
    expect(messagesOf(server).at(-1)).toEqual({
      type: 'revoke',
      generation: 1,
    });
    server.send({ type: 'notice', ...batch('late') });
    server.send({
      type: 'result',
      requestId: last.requestId,
      attemptId: last.attemptId,
      ok: true,
      result: 'committed',
      events: batch('request').events,
    });
    await pending;
    await stop;
    expect(
      logs().filter((line) => line.code === 'EVENT_BACKLOG_DISCARDED'),
    ).toMatchObject([{ count: 1, reason: 'shutdown' }]);
    expect(
      logs().filter((line) => line.code === 'EVENTS_DROPPED'),
    ).toMatchObject([
      { reason: 'shutdown', requestId: last.requestId, count: 1 },
    ]);
    expect(
      h.logs().filter((line) => line.code === 'EVENTS_DROPPED'),
    ).toMatchObject([
      { workId: 'late', reason: 'shutdown', count: 1, generation: 1 },
    ]);
    expect(layer.health().eventBacklog.frames).toBe(0);
  });
});
