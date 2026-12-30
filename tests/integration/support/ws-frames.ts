import { parseFrame } from 'mud-framework-test-support';

export interface FrameReader {
  next(): Promise<Record<string, unknown>>;
}

/**
 * Reads frames from one socket in arrival order. Each `nextMessage` call
 * listens on its own, so registering two calls at once makes both resolve on
 * the first frame; this reader keeps a queue instead.
 */
export function frameReader(socket: WebSocket): FrameReader {
  const buffered: (string | Uint8Array)[] = [];
  const waiters: ((frame: string | Uint8Array) => void)[] = [];
  socket.addEventListener('message', (event: MessageEvent) => {
    const data: unknown = event.data;
    if (typeof data !== 'string' && !(data instanceof Uint8Array)) return;
    const waiter = waiters.shift();
    if (waiter === undefined) buffered.push(data);
    else waiter(data);
  });
  return {
    next: async () => {
      const queued = buffered.shift();
      if (queued !== undefined) return parseFrame(queued);
      return parseFrame(
        await new Promise<string | Uint8Array>((resolve) => {
          waiters.push(resolve);
        }),
      );
    },
  };
}
