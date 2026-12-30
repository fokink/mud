import { describe, expect, test } from 'bun:test';
import { parseIpcMessage } from '../../src/index.ts';
import { expectRejected } from '../support/protocol.ts';

const event = {
  targets: [{ kind: 'session', sessionId: 's' }],
  event: 'tick',
  payload: null,
} as const;
const notice = { type: 'notice', workId: 'w', events: [event] } as const;

function shrinking(values: readonly unknown[], length: unknown = 1) {
  let first = true;
  return new Proxy(values, {
    get(target, key, receiver): unknown {
      if (key !== 'length') return Reflect.get(target, key, receiver);
      if (!first) return 0;
      first = false;
      return length;
    },
  });
}

describe('autonomous IPC', () => {
  test('only a nonempty dense batch of Session events carries a workId and no request authority', () => {
    expect(
      parseIpcMessage({
        ...notice,
        generation: 2,
        requestId: 'r',
        attemptId: 7,
        sessionChange: { type: 'bind', sessionId: 'x' },
      }),
    ).toEqual({ ok: true, message: notice });
    expectRejected({ ...notice, workId: '' }, 'workId');
    for (const events of [
      undefined,
      [],
      Array(1),
      [event, { ...event, targets: [] }],
      [
        {
          ...event,
          targets: [
            ...event.targets,
            { kind: 'connection', connectionId: 'c' },
          ],
        },
      ],
    ]) {
      expectRejected({ ...notice, events }, 'notice');
    }
  });

  test('validates and visits events and targets using the same length snapshot', () => {
    expect(
      parseIpcMessage({
        ...notice,
        events: shrinking([{ ...event, targets: shrinking(event.targets) }]),
      }),
    ).toEqual({ ok: true, message: notice });
    expectRejected({ ...notice, events: shrinking([]) }, 'events');
    expectRejected(
      { ...notice, events: [{ ...event, targets: shrinking([]) }] },
      'targets',
    );
    for (const length of [-1, 0.5, NaN, '1']) {
      expectRejected(
        { ...notice, events: shrinking(notice.events, length) },
        'events',
      );
      expectRejected(
        {
          ...notice,
          events: [{ ...event, targets: shrinking(event.targets, length) }],
        },
        'targets',
      );
    }
  });

  test('rejects unsafe or missing generations and credits', () => {
    for (const invalid of [
      undefined,
      -1,
      0,
      1.2,
      Number.MAX_SAFE_INTEGER + 1,
      Infinity,
    ]) {
      for (const type of ['grant', 'granted', 'revoke', 'credit']) {
        expectRejected(
          { type, generation: invalid, credits: 1, workId: 'w' },
          'generation',
        );
      }
      expectRejected(
        { type: 'grant', generation: 1, credits: invalid },
        'credits',
      );
    }
    expectRejected({ type: 'credit', generation: 1 }, 'workId');
  });
});
