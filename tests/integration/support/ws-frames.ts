import { parseFrame } from '@fokink/mud-test-support';

export interface FrameReader {
  next(
    timeoutMs: number,
    description: string,
  ): Promise<Record<string, unknown>>;
}

export class FrameTimeoutError extends Error {}

type Message = string | Uint8Array;

/** Read in arrival order. The queue owns the deadline so a timed-out read
 * cannot consume a later frame, even if another read is already waiting. */
export function frameReader(
  socket: EventTarget & Pick<WebSocket, 'readyState'>,
): FrameReader {
  const buffered: Message[] = [];
  const waiters = new Set<(value: Message | Error) => void>();
  let terminal: Error | undefined;

  function end(error: Error): void {
    terminal = error;
    socket.removeEventListener('message', onMessage);
    socket.removeEventListener('error', onError);
    socket.removeEventListener('close', onClose);
    for (const waiter of waiters) waiter(error);
  }
  function onError(): void {
    end(new Error('socket errored before a frame arrived'));
  }
  function onClose(): void {
    end(new Error('socket closed before a frame arrived'));
  }
  function onMessage(event: Event): void {
    const data: unknown =
      event instanceof MessageEvent ? event.data : undefined;
    if (typeof data !== 'string' && !(data instanceof Uint8Array)) {
      end(new Error(`unexpected message type: ${typeof data}`));
      return;
    }
    const waiter = waiters.values().next().value;
    if (waiter === undefined) buffered.push(data);
    else waiter(data);
  }

  socket.addEventListener('message', onMessage);
  socket.addEventListener('error', onError);
  socket.addEventListener('close', onClose);
  if (socket.readyState >= WebSocket.CLOSING) onClose();

  return {
    async next(timeoutMs, description) {
      const queued = buffered.shift();
      if (queued !== undefined) return parseFrame(queued);
      if (terminal !== undefined) throw terminal;
      const message = await new Promise<Message>((resolve, reject) => {
        const waiter = (value: Message | Error): void => {
          clearTimeout(timer);
          waiters.delete(waiter);
          if (value instanceof Error) reject(value);
          else resolve(value);
        };
        const timer = setTimeout(() => {
          waiter(new FrameTimeoutError(`${description} within ${timeoutMs}ms`));
        }, timeoutMs);
        waiters.add(waiter);
      });
      return parseFrame(message);
    },
  };
}
