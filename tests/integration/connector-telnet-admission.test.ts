import { expect, spyOn, test } from 'bun:test';
import { Buffer } from 'node:buffer';

import { ConnectionLayer, createJsonLogger } from '@fokink/mud-core';
import { nextTurn, parseFrame } from '@fokink/mud-test-support';

import { TelnetTransport } from '../../packages/connector-telnet/src/index.ts';

function lines(first: number, count: number): Buffer {
  return Buffer.from(
    Array.from(
      { length: count },
      (_, i) => `{"id":"${first + i}","method":"work"}\r\n`,
    ).join(''),
  );
}

test.each([
  { delivery: '65', maxQueuedPerConnection: undefined, chunks: [65] },
  { delivery: '32 + 33', maxQueuedPerConnection: undefined, chunks: [32, 33] },
  { delivery: '1 queued + 65', maxQueuedPerConnection: 1, chunks: [66] },
  {
    delivery: '1 queued + 64 pending refusals, drain, then 1',
    maxQueuedPerConnection: 1,
    backpressure: true,
    chunks: [1],
  },
  {
    delivery: 'oversized refusals in 66',
    maxQueuedPerConnection: 1,
    maxMessageBytes: 64,
    chunks: [66],
  },
  {
    delivery: 'oversized refusals in 33 + 33',
    maxQueuedPerConnection: 1,
    maxMessageBytes: 64,
    chunks: [33, 33],
  },
])(
  'Telnet keeps queued requests across $delivery lines',
  async ({ maxQueuedPerConnection, maxMessageBytes, backpressure, chunks }) => {
    const transport = new TelnetTransport({
      hostname: '127.0.0.1',
      port: 0,
      maxMessageBytes,
    });
    const logs: string[] = [];
    const gate = Promise.withResolvers<void>();
    const executed: (string | undefined)[] = [];
    const layer = new ConnectionLayer({
      transport,
      maxQueuedPerConnection,
      logger: createJsonLogger({ sink: (line) => logs.push(line) }),
      executor: {
        start: async () => {},
        cancel: async () => {},
        close: async () => {},
        health: () => ({ state: 'ready', ready: true }),
        execute: async ({ clientRequestId }) => {
          executed.push(clientRequestId);
          await gate.promise;
          return { ok: true, result: null };
        },
      },
    });
    // Drive the registered TCP callbacks directly: the OS may split even one
    // loopback write. Only the socket is a double.
    using listen = spyOn(Bun, 'listen');
    await layer.start();
    try {
      const { socket } = listen.mock.calls[0][0];
      const frames: Record<string, unknown>[] = [];
      let blocked = backpressure === true;
      let blockedWrites = 0;
      const peer = {
        write(bytes: Uint8Array) {
          if (blocked) {
            blockedWrites += 1;
            return 0;
          }
          frames.push(parseFrame(bytes));
          return bytes.length;
        },
        end() {},
        terminate() {},
      } as Bun.Socket;
      using connect = spyOn(layer, 'onConnect');
      await socket.open?.(peer);
      await socket.data?.(peer, lines(0, 1));
      await nextTurn();
      expect(executed).toEqual(['0']);
      let first = 1;
      if (maxQueuedPerConnection === undefined) {
        await socket.data?.(peer, lines(first, 1000));
        first += 1000;
      } else if (blocked) {
        // Queue one request, then fill every refusal slot behind a zero write.
        using send = spyOn(connect.mock.calls[0][0], 'send');
        await socket.data?.(peer, lines(first, 65));
        first += 65;
        const sends = send.mock.results
          .filter((result) => result.type === 'return')
          .map((result) => result.value);
        const writtenBeforeDrain = frames.length;
        const pending = sends.filter((p) => Bun.peek.status(p) === 'pending');
        // Resume input after the original sends, without waiting for onMessage.
        blocked = false;
        await Promise.all([socket.drain?.(peer), ...sends]);
        expect(blockedWrites).toBe(1);
        expect(writtenBeforeDrain).toBe(0);
        expect(sends).toHaveLength(64);
        expect(pending).toHaveLength(64);
        expect(frames).toHaveLength(64);
      }
      for (const count of chunks) {
        await socket.data?.(peer, lines(first, count));
        first += count;
        await nextTurn();
      }
      expect(layer.health().connections).toBe(1);
      const diagnostics = logs.map(parseFrame);
      expect(
        diagnostics.filter(
          (line) => line.code === 'REFUSAL_BACKLOG_DISCONNECTED',
        ),
      ).toHaveLength(0);
      const admitted = 1 + (maxQueuedPerConnection ?? 1000);
      const failures = diagnostics.filter(
        (line) => line.code === 'TRANSPORT_SEND_FAILED',
      );
      if (maxMessageBytes === undefined) {
        expect(failures).toHaveLength(0);
        expect(frames).toMatchObject(
          Array.from({ length: 65 }, (_, i) => ({
            id: String(admitted + i),
            ok: false,
            error: { code: 'FRAMEWORK_QUEUE_FULL' },
          })),
        );
      } else {
        // Requests and success replies fit in 64 bytes, but each refusal fails
        // before the transport can write it to the socket.
        expect(frames).toEqual([]);
        expect(failures).toHaveLength(65);
        expect(failures[0]).toMatchObject({
          stage: 'send',
          reason: expect.stringContaining('exceeds the 64 byte limit'),
        });
      }
      gate.resolve();
      await nextTurn();
      expect(executed).toEqual(
        Array.from({ length: admitted }, (_, i) => String(i)),
      );
      expect(frames.filter((frame) => frame.ok === true)).toHaveLength(
        admitted,
      );
    } finally {
      gate.resolve();
      await layer.stop();
    }
  },
);
