import type { ResultMessage } from '../../ipc/protocol.ts';
import { parseIpcMessage } from '../../ipc/protocol.ts';
import type { Logger } from '../../logging/types.ts';
import { messageOf } from '../../shared/validation.ts';
import type { NoticeIngress } from './notice-ingress.ts';
import type { ServerSlot, ServerState } from './server-slot.ts';
import type { SwitchOperation } from './version-switch.ts';

/**
 * The owner-side operations one inbound message may need. `ServerSupervisor`
 * implements them directly: each member is a real operation or live state, not
 * a getter over another object.
 */
interface ServerMessageContext {
  readonly logger: Logger;
  /** Sole owner of `status`, `server` and the in-flight switch. */
  readonly slot: ServerSlot<SwitchOperation>;
  readonly notices: NoticeIngress;
  /** A `result` message: it settles through the buffer and the ledger. */
  onResult(server: ServerState, message: ResultMessage): void;
  /** A send failed: the owner decides whether that is a crash or a retirement. */
  onServerLost(
    server: ServerState,
    code: number | null,
    signal: string | null,
    reason: string,
  ): void;
  /** Wakes the `closed` wait a `close()` may be parked on, for that Server only. */
  resolveClosed(server: ServerState): void;
}

/**
 * The Server→Portal half of the split: one raw message parsed, then dispatched
 * to the handshake, result, notice or shutdown branch it belongs to.
 *
 * Pure dispatch: which process a message belongs to arrives as `server`, and
 * every consequence (activation, readiness, settlement, loss) is a context
 * operation.
 */
export function onServerMessage(
  server: ServerState,
  raw: unknown,
  context: ServerMessageContext,
): void {
  const parsed = parseIpcMessage(raw);
  if (!parsed.ok) {
    context.logger.warn(
      { pid: server.pid, reason: parsed.reason },
      'ipc message rejected',
    );
    if (parsed.rejectedNoticeId !== undefined) {
      context.notices.returnCredit(server, parsed.rejectedNoticeId);
    }
    return;
  }
  const message = parsed.message;
  switch (message.type) {
    case 'prepared':
      onPrepared(context, server, message.pid);
      return;
    case 'ready':
      onReady(
        context,
        server,
        message.pid,
        message.capabilities.maxTransactionDurationMs,
      );
      return;
    case 'granted':
      context.notices.acknowledge(server, message.generation);
      return;
    case 'notice':
      void context.notices.accept(server, message);
      return;
    case 'result':
      if (server.ready) context.onResult(server, message);
      else
        context.logger.warn(
          { pid: server.pid, reason: 'result before grant' },
          'ipc message rejected',
        );
      return;
    case 'closed':
      onClosed(context, server, message.reason);
      return;
    case 'hello':
    case 'request':
    case 'cancel':
    case 'shutdown':
    case 'grant':
    case 'revoke':
    case 'credit':
    case 'activate':
      // Valid shape, wrong direction: a Server must not send these.
      context.logger.warn(
        { pid: server.pid, reason: `unexpected "${message.type}" message` },
        'ipc message rejected',
      );
  }
}

function onClosed(
  context: ServerMessageContext,
  server: ServerState,
  reason: string,
): void {
  server.closedSignal.resolve();
  server.handshakePhase = 'sealed';
  if (server.retiring) {
    // The previous process finished its graceful close; the switch waits on
    // its own signal for this before it may activate the replacement.
    // A `close()` that took over may also be waiting, so wake it.
    server.shutdownAcknowledged = true;
    context.resolveClosed(server);
    return;
  }
  if (context.slot.status === 'closing') {
    server.shutdownAcknowledged = true;
    // Another generation's `closed` must not end a wait for the current Server.
    context.resolveClosed(server);
    return;
  }
  // Unsolicited closure seals the window, but is never an exit confirmation.
  context.logger.warn(
    { pid: server.pid, reason },
    context.slot.switching?.staged === server
      ? 'replacement server closed during switch'
      : 'server closed without being asked',
  );
  context.onServerLost(server, null, null, `unexpected closed: ${reason}`);
}

/**
 * The Server accepted the handshake and is waiting for activation:
 * it holds no storage yet, so the only thing that can happen now is opening
 * it. Sending `activate` at once is the ordinary-start path; a `switchTo` owns
 * its staged process instead and activates it only after the previous one has
 * exited.
 */
function onPrepared(
  context: ServerMessageContext,
  server: ServerState,
  pid: number,
): void {
  if (server.handshakePhase === 'before-hello') {
    context.logger.debug({ pid }, 'prepared before hello; ignored');
    return;
  }
  const op = context.slot.switching;
  if (op?.staged === server) {
    if (server.handshakePhase !== 'awaiting-prepared') {
      context.logger.debug({ pid }, 'duplicate prepared ignored');
      return;
    }
    server.handshakePhase = 'prepared';
    server.pid = pid;
    op.prepared.seen = true;
    op.prepared.resolve();
    return;
  }
  if (context.slot.server !== server || server.closed) {
    context.logger.debug(
      { pid },
      'prepared from a server generation already given up',
    );
    return;
  }
  if (server.ready) {
    // Out of order: this generation already opened its storage.
    context.logger.warn({ pid }, 'prepared received after ready; ignored');
    return;
  }
  if (server.handshakePhase !== 'awaiting-prepared') {
    context.logger.debug({ pid }, 'duplicate prepared ignored');
    return;
  }
  if (context.slot.isTerminal) {
    // Nothing may open storage while the Portal is closing: there would be
    // nowhere to drain it. The shutdown path kills this process.
    context.logger.debug({ pid }, 'prepared ignored while closing');
    return;
  }
  server.handshakePhase = 'prepared';
  server.pid = pid;
  try {
    context.slot.assertNoOtherLiveServer(server);
    server.handshakePhase = 'awaiting-ready';
    server.channel.send({ type: 'activate' });
  } catch (error) {
    context.onServerLost(
      server,
      null,
      null,
      `activate failed: ${messageOf(error)}`,
    );
    return;
  }
  context.logger.debug({ pid }, 'server prepared; activating');
}

function onReady(
  context: ServerMessageContext,
  server: ServerState,
  pid: number,
  declaredMaxDurationMs: number,
): void {
  if (context.slot.isTerminal) {
    return;
  }
  const op = context.slot.switching;
  const staged = op?.staged === server;
  if (
    (!staged && context.slot.server !== server) ||
    server.closed ||
    server.exited
  ) {
    context.logger.debug(
      { pid },
      'ready from a server generation already given up',
    );
    return;
  }
  if (server.handshakePhase !== 'awaiting-ready') {
    context.logger.debug(
      { pid },
      server.handshakePhase === 'before-hello' ||
        server.handshakePhase === 'awaiting-prepared' ||
        server.handshakePhase === 'prepared'
        ? 'ready before activation; ignored'
        : 'duplicate ready ignored',
    );
    return;
  }
  server.handshakePhase = 'initialized';
  server.pid = pid;
  server.declaredMaxDurationMs = declaredMaxDurationMs;
  if (staged) {
    op.ready.seen = true;
    op.ready.resolve();
    return;
  }
  context.notices.grant(server);
}
