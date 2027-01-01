import { describe, expect, test } from 'bun:test';
import { getEventListeners } from 'node:events';

import {
  nextMessage,
  openClient,
  parseFrame,
  rejectionOf,
  withDeadline,
} from '@fokink/mud-test-support';

import {
  REQUEST_TIMEOUT_MS,
  extensionTrialTimeout,
  withExtensionTrial,
} from './support/extension-trial.ts';
import { callOnSocket, urlOf } from './support/two-process-harness.ts';
import {
  frameReader,
  FrameTimeoutError,
  type FrameReader,
} from './support/ws-frames.ts';

async function expectSilence(
  frames: FrameReader,
  windowMs: number,
): Promise<void> {
  try {
    await frames.next(windowMs, 'stray event frame');
  } catch (error) {
    if (error instanceof FrameTimeoutError) return;
    throw error;
  }
  throw new Error('unexpected frame after a failed request');
}

function frameSource() {
  const socket = Object.assign(new EventTarget(), {
    readyState: WebSocket.OPEN,
  });
  return { socket, frames: frameReader(socket) };
}

describe('queued WebSocket frames', () => {
  test('the waiter for an expired silence window cannot consume the next reply', async () => {
    const { socket, frames } = frameSource();
    await expectSilence(frames, 1);
    const reply = frames.next(100, 'next reply');
    socket.dispatchEvent(new MessageEvent('message', { data: '{"ok":true}' }));
    expect(await reply).toEqual({ ok: true });
  });

  test('a valid stray frame also fails the silence assertion', async () => {
    const { socket, frames } = frameSource();
    const quiet = expectSilence(frames, 100);
    socket.dispatchEvent(
      new MessageEvent('message', { data: '{"kind":"event"}' }),
    );
    expect((await rejectionOf(quiet)).message).toContain('unexpected frame');
  });

  test('a malformed frame is not silence', async () => {
    const { socket, frames } = frameSource();
    socket.dispatchEvent(new MessageEvent('message', { data: '{' }));
    expect(await rejectionOf(expectSilence(frames, 100))).toBeInstanceOf(
      SyntaxError,
    );
  });

  test('an unsupported message is not silence', async () => {
    const { socket, frames } = frameSource();
    const quiet = expectSilence(frames, 100);
    socket.dispatchEvent(new MessageEvent('message', { data: 42 }));
    expect((await rejectionOf(quiet)).message).toContain(
      'unexpected message type',
    );
  });

  test.each(['error', 'close'])(
    '%s ends all pending and future waits',
    async (event) => {
      const { socket, frames } = frameSource();
      const pending = [
        rejectionOf(expectSilence(frames, 100)),
        rejectionOf(frames.next(100, 'waiting')),
      ];
      socket.dispatchEvent(new Event(event));
      const errors = await Promise.all([
        ...pending,
        rejectionOf(frames.next(100, 'later')),
      ]);
      for (const error of errors) expect(error.message).toContain(event);
      for (const type of ['message', 'close', 'error']) {
        expect(getEventListeners(socket, type)).toHaveLength(0);
      }
    },
  );
});

/**
 * Server-initiated events over the real two-process path: a WebSocket
 * client, a real Portal and a real Server child running the `extension-trial`
 * fixture. Assertions use the wire frames and Portal log lines only.
 */
const STRAY_FRAME_WINDOW_MS = 100;

describe('Server events over a real WebSocket and IPC', () => {
  test(
    'sends the response first and the event right behind it',
    () =>
      withExtensionTrial('mud-events-', async (portal) => {
        const socket = await openClient(urlOf(portal), {
          timeoutMs: REQUEST_TIMEOUT_MS,
        });
        try {
          const frames = frameReader(socket);
          socket.send(
            JSON.stringify({
              id: 'emit-1',
              method: 'event.emit',
              payload: { text: 'hi' },
            }),
          );

          const replyFrame = await frames.next(
            REQUEST_TIMEOUT_MS,
            'reply to emit-1',
          );
          const eventFrame = await frames.next(
            REQUEST_TIMEOUT_MS,
            'event after emit-1',
          );

          expect(replyFrame).toEqual({
            id: 'emit-1',
            ok: true,
            result: { emitted: true },
          });
          expect(eventFrame).toMatchObject({
            kind: 'event',
            event: 'note',
            payload: { text: 'hi' },
          });
          expect(typeof eventFrame.eventId).toBe('string');
          expect(eventFrame.eventId).toMatch(/:0$/);
        } finally {
          socket.close();
        }
      }),
    extensionTrialTimeout(3),
  );

  test(
    'delivers an event to the connection that holds the Session',
    () =>
      withExtensionTrial('mud-events-', async (portal) => {
        const url = urlOf(portal);
        const alice = await openClient(url, { timeoutMs: REQUEST_TIMEOUT_MS });
        const bob = await openClient(url, { timeoutMs: REQUEST_TIMEOUT_MS });
        try {
          const created = await callOnSocket(
            alice,
            {
              id: 'login',
              method: 'player.create',
              payload: { name: 'alice', sessionId: 'session-alice' },
            },
            REQUEST_TIMEOUT_MS,
          );
          expect(created.ok).toBe(true);

          // Registered before Bob's request: the event reaches Alice's socket
          // without any request of her own. A failure below closes Alice and
          // rejects it before the await, so it is marked handled here.
          const event = nextMessage(alice);
          event.catch(() => undefined);
          const reply = await callOnSocket(
            bob,
            {
              id: 'tell',
              method: 'event.to-session',
              payload: { sessionId: 'session-alice', text: 'hello' },
            },
            REQUEST_TIMEOUT_MS,
          );
          expect(reply).toEqual({
            id: 'tell',
            ok: true,
            result: { emitted: true },
          });

          expect(
            parseFrame(
              await withDeadline(event, REQUEST_TIMEOUT_MS, 'session event'),
            ),
          ).toMatchObject({
            kind: 'event',
            event: 'chat.message',
            payload: 'hello',
          });
        } finally {
          alice.close();
          bob.close();
        }
      }),
    extensionTrialTimeout(5),
  );

  test(
    'a failed request emits no event and the connection keeps working',
    () =>
      withExtensionTrial('mud-events-', async (portal) => {
        const socket = await openClient(urlOf(portal), {
          timeoutMs: REQUEST_TIMEOUT_MS,
        });
        try {
          // The reader is attached before the request, so it sees every frame the
          // failed request produces — including one arriving right behind the
          // reply. `callOnSocket` installs a one-shot listener, which would miss
          // an event between two calls and let the fault escape the test.
          const frames = frameReader(socket);
          socket.send(
            JSON.stringify({
              id: 'fail',
              method: 'event.fail',
            }),
          );
          const failed = await frames.next(REQUEST_TIMEOUT_MS, 'reply to fail');
          expect(failed).toMatchObject({
            id: 'fail',
            ok: false,
            error: { code: 'INTERNAL_ERROR' },
          });

          // A failed request emits no event. The connection is otherwise idle, so
          // the short silence window after the failure reply must hold no frame
          // at all — any frame here would be the dropped event leaking out.
          await expectSilence(frames, STRAY_FRAME_WINDOW_MS);

          // Use the same queue so a stray frame between the window and the
          // echo reply also fails the test.
          socket.send(
            JSON.stringify({
              id: 'after-fail',
              method: 'echo',
              payload: 'still-alive',
            }),
          );
          const echo = await frames.next(
            REQUEST_TIMEOUT_MS,
            'reply to after-fail',
          );
          expect(echo).toEqual({
            id: 'after-fail',
            ok: true,
            result: 'still-alive',
          });
        } finally {
          socket.close();
        }
      }),
    extensionTrialTimeout(3, STRAY_FRAME_WINDOW_MS),
  );

  test(
    'drops an event with no target Session and keeps serving',
    () =>
      withExtensionTrial('mud-events-', async (portal) => {
        const socket = await openClient(urlOf(portal), {
          timeoutMs: REQUEST_TIMEOUT_MS,
        });
        try {
          const reply = await callOnSocket(
            socket,
            {
              id: 'ghost',
              method: 'event.to-session',
              payload: { sessionId: 'session-ghost', text: 'nobody' },
            },
            REQUEST_TIMEOUT_MS,
          );
          expect(reply).toEqual({
            id: 'ghost',
            ok: true,
            result: { emitted: true },
          });

          const echo = await callOnSocket(
            socket,
            {
              id: 'after-ghost',
              method: 'echo',
              payload: 'still-alive',
            },
            REQUEST_TIMEOUT_MS,
          );
          expect(echo).toEqual({
            id: 'after-ghost',
            ok: true,
            result: 'still-alive',
          });
          const dropped = portal.logs.lines.filter(
            (line) => line.code === 'EVENT_DROPPED',
          );
          expect(
            dropped.some((line) => line.sessionId === 'session-ghost'),
          ).toBe(true);
        } finally {
          socket.close();
        }
      }),
    extensionTrialTimeout(3),
  );
});
