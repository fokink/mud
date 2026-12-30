import type { NoticeMessage } from '../../ipc/protocol.ts';
import type { Logger } from '../../logging/types.ts';
import type { NoticeReceiver } from '../../shared/executor.ts';
import {
  assertPositiveSafeInteger,
  messageOf,
} from '../../shared/validation.ts';
import type { ServerSlot, ServerState } from './server-slot.ts';

/** Each channel has its own bounded set. Neither pid nor peer-supplied ids select a window. */
export class NoticeIngress {
  private receiver?: { receive: NoticeReceiver; stopping?: AbortSignal };
  private readonly pending = new WeakMap<ServerState, Set<string>>();
  private sending?: { server: ServerState; acknowledged: boolean };

  constructor(
    private readonly slot: ServerSlot,
    private readonly logger: Logger,
    private readonly lost: (server: ServerState, reason: string) => void,
    private readonly confirmed: (server: ServerState) => void,
    private readonly limit = 16,
  ) {
    assertPositiveSafeInteger(limit, 'maxPendingNotices');
  }

  // An earlier abort listener can synchronously deliver IPC before stop() runs.
  private get liveReceiver(): NoticeReceiver | undefined {
    return this.receiver?.stopping?.aborted
      ? undefined
      : this.receiver?.receive;
  }

  get opened(): boolean {
    return this.liveReceiver !== undefined;
  }

  open(receive: NoticeReceiver, stopping?: AbortSignal): void {
    if (typeof receive !== 'function')
      throw new TypeError('a notice receiver is required');
    if (stopping?.aborted)
      throw new Error('notice receiver stopped before start');
    this.receiver = { receive, stopping };
  }

  grant(server: ServerState): void {
    // Shutdown owns the initialized writer; do not grant or simulate a crash.
    if (!this.opened) return;
    if (
      this.slot.isTerminal ||
      this.slot.server !== server ||
      server.closed ||
      server.exited ||
      server.handshakePhase !== 'initialized'
    ) {
      this.lost(
        server,
        'cannot grant work without a selected Server and an open notice receiver',
      );
      return;
    }
    server.handshakePhase = 'awaiting-grant';
    // A synchronous channel can acknowledge and then throw from send. Do not
    // release requests or publish readiness until both operations succeeded.
    const sending = { server, acknowledged: false };
    this.sending = sending;
    try {
      server.channel.send({
        type: 'grant',
        generation: server.generation,
        credits: this.limit,
      });
    } catch (error) {
      this.lost(server, `grant failed: ${messageOf(error)}`);
      return;
    } finally {
      this.sending = undefined;
    }
    if (sending.acknowledged) this.acknowledge(server, server.generation);
  }

  acknowledge(server: ServerState, generation: number): void {
    if (
      !this.opened ||
      this.slot.isTerminal ||
      this.slot.server !== server ||
      server.closed ||
      server.exited ||
      server.handshakePhase !== 'awaiting-grant' ||
      generation !== server.generation
    ) {
      this.logger.warn(
        {
          generation: server.generation,
          reason: 'unexpected grant acknowledgement',
        },
        'ipc message rejected',
      );
      return;
    }
    if (this.sending?.server === server) {
      this.sending.acknowledged = true;
      return;
    }
    this.pending.set(server, new Set());
    server.handshakePhase = 'ready';
    server.ready = true;
    this.confirmed(server);
  }

  /** Portal shutdown closes ingress before request drain; a switch does not. */
  stop(): void {
    if (!this.receiver) return;
    this.receiver = undefined;
    const server = this.slot.server;
    if (
      !server ||
      server.closed ||
      server.exited ||
      server.shutdownSent ||
      (!server.ready && server.handshakePhase !== 'awaiting-grant')
    )
      return;
    try {
      server.channel.send({ type: 'revoke', generation: server.generation });
    } catch (error) {
      this.lost(server, `revoke failed: ${messageOf(error)}`);
    }
  }

  async accept(
    server: ServerState,
    { workId, events }: NoticeMessage,
  ): Promise<void> {
    const { generation } = server;
    const drop = (reason: string, detail?: string) => {
      this.logger.warn(
        {
          code: 'EVENTS_DROPPED',
          reason,
          count: events.length,
          workId,
          generation,
          detail,
        },
        'work events dropped',
      );
    };
    const pending = this.pending.get(server);
    if (
      !pending ||
      this.slot.server !== server ||
      server.closed ||
      server.exited ||
      server.handshakePhase !== 'ready'
    ) {
      drop('notice-not-permitted');
      return;
    }
    if (pending.size >= this.limit || pending.has(workId)) {
      drop('notice-no-credit');
      return;
    }
    pending.add(workId);
    try {
      const receive = this.liveReceiver;
      if (!receive || this.slot.isTerminal) {
        drop('shutdown');
      } else {
        const processed = receive({ workId, events });
        if (processed !== undefined) await processed;
      }
    } catch (error) {
      drop('notice-receiver-failed', messageOf(error));
    } finally {
      pending.delete(workId);
      this.returnCredit(server, workId);
    }
  }

  /** Only the issuing window can be credited, and never twice while processing. */
  returnCredit(server: ServerState, workId: string): void {
    const pending = this.pending.get(server);
    if (
      !pending ||
      pending.has(workId) ||
      server.closed ||
      server.exited ||
      this.slot.server !== server ||
      server.handshakePhase !== 'ready'
    )
      return;
    try {
      server.channel.send({
        type: 'credit',
        generation: server.generation,
        workId,
      });
    } catch (error) {
      this.lost(server, `credit failed: ${messageOf(error)}`);
    }
  }
}
