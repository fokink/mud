import type { Inbox, IpcChannel } from '../../src/ipc/channel.ts';
import {
  createInbox,
  DEFAULT_CLOSE_REASON,
  IpcChannelClosedError,
} from '../../src/ipc/channel.ts';
import type { IpcMessage } from '../../src/ipc/protocol.ts';
import { createJsonLogger } from '../../src/logging/json-logger.ts';
import { safeLogger } from '../../src/logging/safe-logger.ts';
import type { Logger } from '../../src/logging/types.ts';
import { messageOf } from '../../src/shared/validation.ts';

type InMemoryChannelPair = readonly [IpcChannel, IpcChannel];

interface Endpoint {
  readonly inbox: Inbox;
  onClose: ((reason: string) => void) | undefined;
  /** Set once the pair closed; the reason reported to this endpoint. */
  closedReason: string | undefined;
  /** True when this endpoint itself called `close`. */
  closedLocally: boolean;
  /** Guards the at-most-once contract of `onClose`. */
  notified: boolean;
}

/**
 * Portal then Server channels for unit tests, with no process or serialization.
 *
 * Delivery is synchronous, so a test never has to poll for a message, whereas
 * `Bun.spawn` IPC delivers on the event loop; tests should therefore not depend
 * on ordering relative to unrelated async work. A handler that throws consumes
 * its message and closes the generation; queued messages are discarded, and
 * later arrivals are ignored rather than resumed. A message sent to this end
 * from inside a handler is delivered once that handler returns, to keep arrival
 * order; if it throws, the same close-and-discard rule applies.
 *
 * Close is a property of the pair, not of one endpoint: there is no half-open
 * state, because a dead Server process takes the link with it. The closing side
 * is not notified; the peer is, exactly once.
 */
export function createInMemoryChannelPair(
  options: { logger?: Logger } = {},
): InMemoryChannelPair {
  const logger = safeLogger(options.logger ?? createJsonLogger());
  const states: [Endpoint, Endpoint] = [newEndpoint(), newEndpoint()];

  function notifyClose(target: Endpoint): void {
    const reason = target.closedReason;
    if (reason === undefined || target.notified || target.closedLocally) {
      return;
    }
    const handler = target.onClose;
    if (handler === undefined) {
      // Leave `notified` false: a close that beats subscription must still
      // reach the handler registered later (see `onClose` in the interface).
      return;
    }
    target.notified = true;
    handler(reason);
  }

  function closeFrom(
    index: 0 | 1,
    reason: string | undefined,
    failed = false,
  ): void {
    const self = states[index];
    const peer = states[1 - index];
    if (self.closedReason !== undefined) {
      return;
    }
    const resolved = reason ?? DEFAULT_CLOSE_REASON;
    self.closedReason = resolved;
    self.closedLocally = !failed;
    self.inbox.close();
    peer.closedReason = resolved;
    peer.inbox.close();
    notifyClose(peer);
    if (failed) {
      notifyClose(self);
    }
  }

  function createChannel(index: 0 | 1): IpcChannel {
    const self = states[index];
    const peer = states[1 - index];
    return {
      send(message: IpcMessage): void {
        if (self.closedReason !== undefined) {
          throw new IpcChannelClosedError(self.closedReason);
        }
        if (peer.closedReason !== undefined) {
          throw new IpcChannelClosedError(peer.closedReason);
        }
        peer.inbox.push(message);
      },
      onMessage(handler: (message: unknown) => void): void {
        self.inbox.setHandler((message) => {
          try {
            handler(message);
          } catch (error) {
            logger.error(
              {
                code: 'IPC_HANDLER_FAILED',
                side: index === 0 ? 'portal' : 'server',
                reason: messageOf(error),
              },
              'ipc message handler failed; server generation stopping',
            );
            closeFrom(index, 'message handler failed', true);
          }
        });
      },
      onClose(handler: (reason: string) => void): void {
        self.onClose = handler;
        notifyClose(self);
      },
      close(reason?: string): void {
        closeFrom(index, reason);
      },
    };
  }

  return [createChannel(0), createChannel(1)];
}

function newEndpoint(): Endpoint {
  return {
    inbox: createInbox(),
    onClose: undefined,
    closedReason: undefined,
    closedLocally: false,
    notified: false,
  };
}
