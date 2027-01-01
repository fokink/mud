import type { NoticeMessage } from '../../ipc/protocol.ts';
import type { Logger } from '../../logging/types.ts';
import type { NoticeReceiver } from '../../shared/executor.ts';
import {
  assertPositiveSafeInteger,
  messageOf,
} from '../../shared/validation.ts';
import type { ServerSlot, ServerState } from './server-slot.ts';

// A matching granted may be followed by notices before send(grant) returns.
// An undefined entry is an identifiable parse rejection awaiting credit only.
interface GrantSend {
  server: ServerState;
  held?: Map<string, NoticeMessage | undefined>;
}

/** Each channel has its own bounded set. Neither pid nor peer-supplied ids select a window. */
export class NoticeIngress {
  private receiver?: { receive: NoticeReceiver; stopping?: AbortSignal };
  private readonly pending = new WeakMap<ServerState, Set<string>>();
  private sending?: GrantSend;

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
    const sending: GrantSend = { server };
    this.sending = sending;
    try {
      server.channel.send({
        type: 'grant',
        generation: server.generation,
        credits: this.limit,
      });
    } catch (error) {
      this.lost(server, `grant failed: ${messageOf(error)}`);
      if (sending.held) {
        for (const notice of sending.held.values()) {
          if (notice) this.drop(server, notice, 'notice-not-permitted');
        }
      }
      return;
    } finally {
      this.sending = undefined;
    }
    if (sending.held) {
      // Reserve before publishing readiness: that callback can itself trigger
      // more inbound traffic. Recheck normal admission for each held frame.
      const reserved = new Set(sending.held.keys());
      this.pending.set(server, reserved);
      this.acknowledge(server, server.generation);
      for (const [id, notice] of sending.held) {
        reserved.delete(id);
        if (notice) void this.accept(server, notice);
        else this.returnCredit(server, id);
      }
    }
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
      this.sending.held ??= new Map();
      return;
    }
    if (!this.pending.has(server)) this.pending.set(server, new Set());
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

  private drop(
    server: ServerState,
    notice: NoticeMessage,
    reason: string,
    detail?: string,
  ): void {
    this.logger.warn(
      {
        code: 'EVENTS_DROPPED',
        reason,
        count: notice.events.length,
        workId: notice.workId,
        generation: server.generation,
        detail,
      },
      'work events dropped',
    );
  }

  /** Valid and rejected frames compete for the same pre-confirmation window. */
  private holdDuringGrant(
    server: ServerState,
    workId: string,
    notice?: NoticeMessage,
  ): boolean {
    const held =
      this.sending?.server === server ? this.sending.held : undefined;
    if (!held) return false;
    if (held.size >= this.limit || held.has(workId)) {
      if (notice) this.drop(server, notice, 'notice-no-credit');
    } else {
      held.set(workId, notice);
    }
    return true;
  }

  async accept(server: ServerState, notice: NoticeMessage): Promise<void> {
    const { workId, events } = notice;
    if (this.holdDuringGrant(server, workId, notice)) return;
    const pending = this.pending.get(server);
    if (
      !pending ||
      this.slot.server !== server ||
      server.closed ||
      server.exited ||
      server.handshakePhase !== 'ready'
    ) {
      this.drop(server, notice, 'notice-not-permitted');
      return;
    }
    if (pending.size >= this.limit || pending.has(workId)) {
      this.drop(server, notice, 'notice-no-credit');
      return;
    }
    pending.add(workId);
    try {
      const receive = this.liveReceiver;
      if (!receive || this.slot.isTerminal) {
        this.drop(server, notice, 'shutdown');
      } else {
        const processed = receive({ workId, events });
        if (processed !== undefined) await processed;
      }
    } catch (error) {
      this.drop(server, notice, 'notice-receiver-failed', messageOf(error));
    } finally {
      pending.delete(workId);
      this.returnCredit(server, workId);
    }
  }

  /** Only the issuing window can be credited, and never twice while processing. */
  returnCredit(server: ServerState, workId: string): void {
    if (this.holdDuringGrant(server, workId)) return;
    const pending = this.pending.get(server);
    if (
      !pending ||
      pending.size >= this.limit ||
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
