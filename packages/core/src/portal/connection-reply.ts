import type { Logger } from '../logging/types.ts';
import type { ResponseEnvelope } from '../shared/codec.ts';
import { settleWithin, type BoundedSendResult } from '../shared/timeout.ts';
import { messageOf } from '../shared/validation.ts';
import {
  INTERNAL_ERROR,
  INVALID_ENVELOPE,
  TRANSPORT_SEND_FAILED,
} from '../shared/wire-codes.ts';
import type { TransportConnection } from '../transport/types.ts';
import type { LayerHost } from './connection-host.ts';
import type { ConnectionState } from './connection-state.ts';
import { sendStatus, type ConnectionWriter } from './connection-writer.ts';

/**
 * The wire format, the sink for failures that must not reach the transport, and
 * the write bound shared with event delivery.
 */
export type ReplyHost = Pick<LayerHost, 'codec' | 'logger' | 'sendTimeoutMs'>;

/** Length only: the raw frame may hold client data that must not be logged. */
export function rawLengthOf(payload: string | Uint8Array): number {
  return typeof payload === 'string' ? payload.length : payload.byteLength;
}

/**
 * Sends one frame. A result JSON cannot represent (cycle, BigInt) must still
 * produce an answer rather than a stuck request; a write to a closed socket must
 * be recorded instead of thrown, because the transport has no caller to hand it
 * to and no way to answer a request nobody can read.
 *
 * The write is bounded by `host.sendTimeoutMs`, the same bound event delivery
 * uses. Without it a frame the client never reads would hold the
 * connection's single writer forever, and because the reply is part of the
 * request work, the Session's terminal barrier with it — other connections
 * waiting on that Session would never continue. A timeout is recorded and the
 * caller carries on: an unwritable frame gets no response, and
 * the request's success stays unchanged, so a failure here must not
 * become an error the request does not have.
 *
 * Only out-of-band refusals omit `writer`: their caller owns the in-flight
 * limit and must not release a timed-out send until the transport settles it.
 *
 * Failures are warn, not error, for that same reason: an unwritable frame is a
 * degraded channel, not a failed request, and error is reserved for
 * request failures. `stage: 'encode'` covers both the frame and the fallback
 * that replaces an unencodable result; only `connection.send` failing is
 * `stage: 'send'`. `connectionId` names the connection whose write was lost — a
 * refusal answered here never went through the request scheduler, so no other
 * line carries it.
 */
export function reply(
  host: ReplyHost,
  connection: TransportConnection,
  response: ResponseEnvelope,
  logger: Logger = host.logger,
  writer?: ConnectionWriter,
  /** Called when a direct send settles, before its diagnostic wait continues. */
  onSettled?: () => void,
): Promise<UnfinishedRefusal | undefined> | undefined {
  const { frame } = encodeReply(host, connection, response, logger);
  if (frame === undefined) return undefined;
  if (writer !== undefined)
    return sendReply(host, connection, frame, logger, writer);

  // A transport may deliver a whole batch in one stack. Don't turn a finished
  // refusal into an outstanding write just by awaiting an async wrapper.
  try {
    const pending = connection.send(frame);
    const status = sendStatus(pending);
    if (status === 'fulfilled') return undefined;
    if (status === 'rejected') {
      // Observe the failure, but don't charge the diagnostic microtask as a send.
      void pending.then(undefined, (error: unknown) => {
        logSendFailure(logger, connection, messageOf(error));
      });
      return undefined;
    }
    // Admission capacity follows the transport's raw settlement, not the
    // additional settleWithin/observeReply diagnostic chain. Attach this to
    // the one original `then` read that also feeds that chain, so a settled
    // refusal releases its slot before its caller's next continuation runs.
    const observed =
      onSettled === undefined
        ? pending
        : pending.then(
            (value) => {
              onSettled();
              return value;
            },
            (error: unknown) => {
              onSettled();
              throw error;
            },
          );
    return observeReply(
      host,
      connection,
      logger,
      settleWithin(observed, host.sendTimeoutMs),
      pending,
    );
  } catch (error) {
    logSendFailure(logger, connection, messageOf(error));
    return undefined;
  }
}

/**
 * `replaced` marks a response that could not be encoded: `frame` is then the
 * INTERNAL_ERROR fallback, or undefined when that could not be encoded either
 * and nothing can be written.
 */
export interface ReplyFrame {
  readonly frame: string | Uint8Array | undefined;
  readonly replaced: boolean;
}

/**
 * The encode half of `reply`, for a caller whose next step depends on whether
 * the response it asked for is the one that will be written.
 */
export function encodeReply(
  host: ReplyHost,
  connection: TransportConnection,
  response: ResponseEnvelope,
  logger: Logger = host.logger,
): ReplyFrame {
  try {
    return { frame: host.codec.encode(response), replaced: false };
  } catch (error) {
    logger.error(
      {
        connectionId: connection.id,
        code: INTERNAL_ERROR,
        stage: 'encode',
        reason: messageOf(error),
      },
      'response could not be encoded',
    );
  }
  try {
    const frame = host.codec.encode({
      id: response.id,
      ok: false,
      error: {
        code: INTERNAL_ERROR,
        message: 'result could not be encoded',
      },
    });
    return { frame, replaced: true };
  } catch (fallbackError) {
    // The fallback failed at the same stage as the frame it replaces;
    // reporting it as a send failure would name the wrong stage.
    logger.warn(
      {
        connectionId: connection.id,
        code: TRANSPORT_SEND_FAILED,
        stage: 'encode',
        reason: messageOf(fallbackError),
      },
      'response could not be sent',
    );
    return { frame: undefined, replaced: true };
  }
}

/** A timeout ended the caller's wait, not the underlying send. */
interface UnfinishedRefusal {
  readonly pending: Promise<void>;
}

/** The ordered send half of `reply`. */
export function sendReply(
  host: ReplyHost,
  connection: TransportConnection,
  frame: string | Uint8Array,
  logger: Logger,
  writer: ConnectionWriter,
): Promise<UnfinishedRefusal | undefined> {
  return observeReply(
    host,
    connection,
    logger,
    writer.send(connection, frame, host.sendTimeoutMs),
  );
}

async function observeReply(
  host: ReplyHost,
  connection: TransportConnection,
  logger: Logger,
  result: Promise<BoundedSendResult>,
  pending?: Promise<void>,
): Promise<UnfinishedRefusal | undefined> {
  try {
    const written = await result;
    if (written.status === 'timeout') {
      logSendFailure(
        logger,
        connection,
        `the transport did not settle the write within ${host.sendTimeoutMs}ms`,
      );
      // The writer owns its own fence. For a direct refusal, transfer the
      // outstanding send back to admission so it can retain its charge.
      return pending === undefined ? undefined : { pending };
    } else if (written.status === 'rejected') {
      logSendFailure(logger, connection, messageOf(written.error));
    }
  } catch (error) {
    logSendFailure(logger, connection, messageOf(error));
  }
  return undefined;
}

function logSendFailure(
  logger: Logger,
  connection: TransportConnection,
  reason: string,
): void {
  logger.warn(
    {
      connectionId: connection.id,
      code: TRANSPORT_SEND_FAILED,
      stage: 'send',
      reason,
    },
    'response could not be sent',
  );
}

/**
 * Answers an unreadable frame with `INVALID_ENVELOPE`. warn, not error: one bad
 * frame is a rejected input, not a failed request. The id is
 * unreadable, so the reply cannot be correlated; an empty id still beats closing
 * a connection that may otherwise be healthy, without silently dropping input.
 */
export async function rejectEnvelope(
  host: ReplyHost,
  state: ConnectionState,
  rawLength: number,
  reason: string,
): Promise<void> {
  const { connection, writer } = state;
  host.logger.warn(
    {
      connectionId: connection.id,
      code: INVALID_ENVELOPE,
      rawLength,
      reason,
    },
    'envelope rejected',
  );
  await reply(
    host,
    connection,
    {
      id: '',
      ok: false,
      error: { code: INVALID_ENVELOPE, message: reason },
    },
    host.logger,
    writer,
  );
}
