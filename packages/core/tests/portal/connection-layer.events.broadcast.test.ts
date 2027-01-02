import { describe, expect, test } from 'bun:test';

import { tick } from '@fokink/mud-test-support';

import type { Codec, Envelope, ServerFrame } from '../../src/shared/codec.ts';
import { JsonCodec } from '../../src/shared/codec.ts';
import type { ServerEvent } from '../../src/shared/events.ts';
import { dropLines, eventFrames } from '../support/connection-layer.events.ts';
import { sessionHarness } from '../support/layer-harness.ts';

/**
 * One Server emission addressed to several Sessions: one encode,
 * N deliveries, per-target drops, and the serial slot per Session unchanged.
 */

function broadcast(
  eventId: string,
  sessionIds: readonly string[],
  payload: unknown = 'hi',
): ServerEvent {
  return {
    eventId,
    targets: sessionIds.map((sessionId) => ({ kind: 'session', sessionId })),
    event: 'room.say',
    payload,
  };
}

/** Counts event-frame encodes so a broadcast's shared frame is observable. */
class CountingEventCodec implements Codec {
  eventEncodes = 0;
  private readonly inner = new JsonCodec();

  encode(value: ServerFrame): string | Uint8Array {
    if ('kind' in value && value.kind === 'event') {
      this.eventEncodes += 1;
    }
    return this.inner.encode(value);
  }

  decode(raw: string | Uint8Array): Envelope {
    return this.inner.decode(raw);
  }
}

async function bindBroadcastTargets(
  resources: AsyncDisposableStack,
  codec?: Codec,
) {
  const h = sessionHarness({
    sessionOf: (method) =>
      method === 'bind1' ? 's1' : method === 'bind2' ? 's2' : undefined,
    codec,
  });
  await h.layer.start();
  resources.defer(() => h.layer.stop());
  h.transport.connect('c1');
  h.transport.connect('c2');
  await h.transport.receive('c1', '{"id":"1","method":"bind1"}');
  await h.transport.receive('c2', '{"id":"2","method":"bind2"}');
  return h;
}

describe('ConnectionLayer broadcast delivery', () => {
  test('encodes one shared frame for a broadcast across its targets', async () => {
    await using resources = new AsyncDisposableStack();
    const codec = new CountingEventCodec();
    const h = await bindBroadcastTargets(resources, codec);
    await tick();
    const before = codec.eventEncodes;

    h.deliver(broadcast('b:0', ['s1', 's2']));
    await tick();

    // One payload, one encode, two connections receiving it.
    expect(codec.eventEncodes - before).toBe(1);
    expect(
      eventFrames(h.transport, 'c1').map((frame) => frame.eventId),
    ).toEqual(['b:0']);
    expect(
      eventFrames(h.transport, 'c2').map((frame) => frame.eventId),
    ).toEqual(['b:0']);
    expect(eventFrames(h.transport, 'c1')[0]?.payload).toBe('hi');
    expect(dropLines(h.logs())).toEqual([]);
  });

  test('keeps emission order per connection across successive broadcasts', async () => {
    await using resources = new AsyncDisposableStack();
    const h = await bindBroadcastTargets(resources);

    h.deliver(broadcast('b:0', ['s1', 's2'], 'first'));
    h.deliver(broadcast('b:1', ['s1', 's2'], 'second'));
    await tick();

    expect(
      eventFrames(h.transport, 'c1').map((frame) => frame.payload),
    ).toEqual(['first', 'second']);
    expect(
      eventFrames(h.transport, 'c2').map((frame) => frame.payload),
    ).toEqual(['first', 'second']);
  });

  test('delivers duplicate targets of one broadcast twice, in order', async () => {
    const h = sessionHarness();
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');

    h.deliver(broadcast('b:0', ['s1', 's1']));
    await tick();

    expect(
      eventFrames(h.transport, 'c1').map((frame) => frame.eventId),
    ).toEqual(['b:0', 'b:0']);
  });

  test.each([
    {
      title: 'drops a broadcast per target when no holder exists',
      targets: ['s9', 's10'],
      secondTotal: 1,
    },
    {
      title:
        'folds duplicate unheld targets into one drop bucket in arrival order',
      targets: ['s9', 's9'],
      secondTotal: 2,
    },
  ])('$title', async ({ targets, secondTotal }) => {
    const h = sessionHarness();
    await h.layer.start();
    try {
      h.transport.connect('c1');
      h.deliver(broadcast('b:0', targets));
      await tick();

      const drops = dropLines(h.logs());
      const drop = {
        eventId: 'b:0',
        event: 'room.say',
        targetKind: 'session',
        reason: 'no connection holds the session',
        count: 1,
      };
      expect(drops).toHaveLength(2);
      expect(drops[0]).toMatchObject({
        ...drop,
        sessionId: targets[0],
        droppedTotal: 1,
      });
      expect(drops[1]).toMatchObject({
        ...drop,
        sessionId: targets[1],
        droppedTotal: secondTotal,
      });
    } finally {
      await h.layer.stop();
    }
  });

  test('names the shared frame and the first target when a broadcast cannot encode', async () => {
    // One frame serves every target, so one encode failure loses the emission
    // for all of them: the line says so once, not once per target.
    class FailingEventCodec implements Codec {
      encode(value: ServerFrame): string | Uint8Array {
        if ('kind' in value && value.kind === 'event') {
          throw new Error('payload is not encodable');
        }
        return new JsonCodec().encode(value);
      }

      decode(raw: string | Uint8Array): Envelope {
        return new JsonCodec().decode(raw);
      }
    }
    const h = sessionHarness({
      sessionOf: (method) => (method === 'bind' ? 's1' : undefined),
      codec: new FailingEventCodec(),
    });
    await h.layer.start();
    h.transport.connect('c1');
    await h.transport.receive('c1', '{"id":"1","method":"bind"}');

    h.deliver(broadcast('b:0', ['s1', 's2']));
    await tick();

    const failures = h
      .logs()
      .filter((line) => line.code === 'TRANSPORT_SEND_FAILED');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      eventId: 'b:0',
      event: 'room.say',
      stage: 'encode',
      targetKind: 'sessions',
      targetCount: 2,
      sessionId: 's1',
      reason: 'payload is not encodable',
    });
    expect(eventFrames(h.transport, 'c1')).toEqual([]);
  });
});
