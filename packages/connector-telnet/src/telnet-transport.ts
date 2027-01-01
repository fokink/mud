import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import { safeLogger } from '@fokink/mud-core';
import type {
  Logger,
  Transport,
  TransportConnection,
  TransportHandlers,
} from '@fokink/mud-core';

import { SendQueue } from './send-queue.ts';
import { encodeLine, TelnetParser } from './telnet-framing.ts';
import type {
  TelnetTransportOptions,
  TelnetTransportSettings,
} from './telnet-transport-options.ts';
import {
  MAX_TIMER_DELAY_MS,
  resolveTelnetTransportSettings,
} from './telnet-transport-options.ts';

interface ConnectionState {
  readonly connection: TransportConnection;
  readonly parser: TelnetParser;
  readonly queue: SendQueue;
  readonly logger: Logger | undefined;
  lastActivity: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export class TelnetTransport implements Transport {
  private readonly settings: TelnetTransportSettings;
  private readonly logger: Logger | undefined;
  private readonly connections = new Map<Bun.Socket, ConnectionState>();
  private readonly pending = new Set<Promise<void>>();
  private readonly currentHandler = new AsyncLocalStorage<Promise<void>>();
  private status: 'idle' | 'bind-failed' | 'started' | 'stopped' = 'idle';
  private listener: Bun.TCPSocketListener<undefined> | undefined;
  private handlers: TransportHandlers | undefined;

  constructor(options: TelnetTransportOptions = {}) {
    this.settings = resolveTelnetTransportSettings(options);
    this.logger =
      options.logger === undefined
        ? undefined
        : safeLogger(options.logger).child({ transport: 'telnet' });
  }

  get port(): number | undefined {
    return this.listener?.port;
  }

  get sendTimeoutMs(): number {
    return this.settings.sendTimeoutMs;
  }

  async start(handlers: TransportHandlers): Promise<void> {
    if (this.status !== 'idle' && this.status !== 'bind-failed')
      throw new Error(`transport cannot start while ${this.status}`);
    try {
      this.listener = Bun.listen({
        hostname: this.settings.hostname,
        port: this.settings.port,
        exclusive: true,
        socket: {
          open: (socket) => this.open(socket),
          data: (socket, bytes) => this.receive(socket, bytes),
          drain: (socket) => this.connections.get(socket)?.queue.drain(),
          end: (socket) => this.disconnect(socket, 'peer closed', 'peer'),
          close: (socket) => this.disconnect(socket, 'peer closed', 'peer'),
          error: (socket, error) => this.socketError(socket, error),
        },
      });
    } catch (error) {
      this.status = 'bind-failed';
      throw error;
    }
    this.handlers = handlers;
    this.status = 'started';
  }

  async stop(): Promise<void> {
    // ConnectionLayer also calls stop after a failed start. No listener was acquired.
    if (this.status === 'bind-failed') return;
    if (this.status !== 'started')
      throw new Error(`transport cannot stop while ${this.status}`);
    // Async descendants may outlive their handler. Only a still-pending
    // callback would wait on itself; independent callers must drain them all.
    const current = this.currentHandler.getStore();
    if (current !== undefined && this.pending.has(current)) {
      throw new Error('transport cannot stop from a transport handler');
    }
    this.status = 'stopped';
    const listener = this.listener;
    this.listener = undefined;
    for (const socket of this.connections.keys()) {
      this.disconnect(socket, 'transport stopped', 'terminate');
    }
    listener?.stop(true);
    await Promise.allSettled(this.pending);
    this.handlers = undefined;
  }

  private open(socket: Bun.Socket): void {
    if (this.status !== 'started') {
      terminateQuietly(socket);
      return;
    }
    const id = randomUUID();
    const logger = this.logger?.child({ connectionId: id });
    const queue = new SendQueue(id, this.settings, {
      logger,
      write: (bytes) => {
        const written = socket.write(bytes);
        if (written > 0) state.lastActivity = performance.now();
        return written;
      },
      drop: (reason) => this.disconnect(socket, reason, 'terminate'),
    });
    const state: ConnectionState = {
      connection: this.createConnection(socket, id),
      parser: new TelnetParser(this.settings.maxMessageBytes),
      queue,
      logger,
      lastActivity: performance.now(),
    };
    this.connections.set(socket, state);
    this.watchIdle(socket, state);
    void this.invoke(socket, state, (handlers) =>
      handlers.onConnect(state.connection),
    );
  }

  private watchIdle(socket: Bun.Socket, state: ConnectionState): void {
    const timeout = this.settings.idleTimeoutSeconds * 1000;
    if (timeout === 0) return;
    // Bun's native TCP timeout ticks in coarse intervals, even for a 1s limit.
    // Touching a connection only updates its clock, not the timer on every byte.
    const check = () => {
      if (!this.connections.has(socket)) return;
      const remaining = timeout - (performance.now() - state.lastActivity);
      if (remaining <= 0) {
        this.disconnect(socket, 'idle timeout', 'terminate');
        return;
      }
      state.idleTimer = setTimeout(
        check,
        Math.min(MAX_TIMER_DELAY_MS, Math.ceil(remaining)),
      );
    };
    check();
  }

  private createConnection(
    socket: Bun.Socket,
    id: string,
  ): TransportConnection {
    const requireOpen = () => {
      if (this.status !== 'started') {
        throw new Error(
          this.status === 'idle'
            ? 'transport is not started'
            : 'transport is stopped',
        );
      }
      const state = this.connections.get(socket);
      if (state === undefined)
        throw new Error(`connection "${id}" is not open`);
      return state;
    };
    return {
      id,
      send: async (payload) => {
        const state = requireOpen();
        const frame = encodeLine(payload, this.settings.maxMessageBytes);
        const sent = state.queue.send(frame);
        if (Bun.peek.status(sent) !== 'fulfilled') await sent;
      },
      close: async (reason) => {
        requireOpen();
        if (
          reason !== 'connection-limit' &&
          reason !== 'event-backlog' &&
          reason !== 'refusal-backlog'
        ) {
          throw new Error(`unknown transport close reason: ${String(reason)}`);
        }
        this.disconnect(socket, reason, 'end');
      },
    };
  }

  private receive(socket: Bun.Socket, bytes: Uint8Array): void {
    const state = this.connections.get(socket);
    if (state === undefined) return;
    state.lastActivity = performance.now();
    for (const input of state.parser.read(bytes)) {
      switch (input.kind) {
        case 'line':
          // Deliver synchronously in order; core owns admission and request serialization.
          void this.invoke(socket, state, (handlers) =>
            handlers.onMessage(state.connection, input.payload),
          );
          break;
        case 'reply':
          // The queue already diagnoses and closes on failure; there is no caller to notify.
          void state.queue.send(input.frame).catch(() => undefined);
          break;
        case 'oversize':
          state.logger?.warn(
            {
              code: 'TRANSPORT_MESSAGE_TOO_LARGE',
              maxMessageBytes: this.settings.maxMessageBytes,
              reason: 'message too large',
            },
            'inbound message too large; terminating connection',
          );
          this.disconnect(socket, 'message too large', 'terminate');
          return;
      }
      if (!this.connections.has(socket)) return;
    }
  }

  private socketError(socket: Bun.Socket, error: Error): void {
    const state = this.connections.get(socket);
    (state?.logger ?? this.logger)?.error(
      { code: 'TRANSPORT_ERROR', reason: messageOf(error) },
      'telnet socket handler failed',
    );
    if (state === undefined) {
      terminateQuietly(socket);
      return;
    }
    this.disconnect(socket, 'socket error', 'terminate');
  }

  private disconnect(
    socket: Bun.Socket,
    reason: string,
    action: 'end' | 'terminate' | 'peer',
  ): void {
    const state = this.connections.get(socket);
    if (state === undefined) return;
    // Remove before touching the socket: FIN, close and a local drop may all report it.
    this.connections.delete(socket);
    clearTimeout(state.idleTimer);
    state.queue.fail(
      new Error(`connection "${state.connection.id}" closed (${reason})`),
    );
    if (action === 'terminate') terminateQuietly(socket);
    if (action === 'end') {
      try {
        socket.end();
      } catch (error) {
        state.logger?.error(
          { code: 'TRANSPORT_ERROR', reason: messageOf(error) },
          'telnet socket close failed',
        );
        terminateQuietly(socket);
      }
    }
    if (this.status === 'started') {
      void this.invoke(socket, state, (handlers) =>
        handlers.onDisconnect(state.connection, reason),
      );
    }
  }

  private async invoke(
    socket: Bun.Socket,
    state: ConnectionState,
    call: (handlers: TransportHandlers) => void | Promise<void>,
  ): Promise<void> {
    const handlers = this.handlers;
    if (handlers === undefined) return;
    // Register first so even a synchronous stop can identify its own callback.
    const { promise, resolve } = Promise.withResolvers<void>();
    this.pending.add(promise);
    try {
      const result = this.currentHandler.run(promise, call, handlers);
      if (result !== undefined) await result;
    } catch (error) {
      state.logger?.error(
        {
          code: 'TRANSPORT_HANDLER_FAILED',
          connectionId: state.connection.id,
          reason: messageOf(error),
        },
        'transport handler failed; closing connection',
      );
      this.disconnect(socket, 'handler failed', 'terminate');
    } finally {
      this.pending.delete(promise);
      resolve();
    }
  }
}

function terminateQuietly(socket: Bun.Socket): void {
  try {
    socket.terminate();
  } catch {
    // A failure callback can run after the socket is already detached.
  }
}

function messageOf(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return 'unknown error';
  }
}
