import type {
  CreditMessage,
  GrantMessage,
  IpcMessage,
  RevokeMessage,
} from '../ipc/protocol.ts';
import type { Logger } from '../logging/types.ts';
import type { NoticeBatch } from '../shared/events.ts';
import type { ServerExecution } from './execution.ts';
import type { WorkSource } from './work.ts';

export interface Trigger {
  readonly owner: string;
  readonly start: (source: WorkSource) => undefined;
}

/** One non-renewable permission per process. Only admitted work can reach publish. */
export class WorkPermit {
  private grant?: GrantMessage;
  private readonly outstanding = new Set<string>();

  constructor(
    private readonly execution: ServerExecution,
    private readonly triggers: readonly Trigger[],
    private readonly logger: Logger,
    private readonly send: (message: IpcMessage) => boolean,
  ) {}

  accept(message: GrantMessage | RevokeMessage | CreditMessage): boolean {
    if (message.type === 'grant') {
      if (this.grant || this.execution.workStopping.aborted) return false;
      this.grant = message;
      for (const { owner, start } of this.triggers) {
        if (this.execution.workStopping.aborted) return false;
        const installed: unknown = start({
          // Keep abort dispatch local: stopImmediatePropagation in one extension
          // must not leave a different extension's trigger running.
          stopping: AbortSignal.any([this.execution.workStopping]),
          run: (handler, options) =>
            this.execution.runWork(owner, handler, options, (batch) =>
              this.publish(batch, owner),
            ),
        });
        // Untyped extensions may return a Promise. A later rejection must not
        // silently leave a request-only Server behind a successful grant.
        if (installed !== undefined) {
          void Promise.resolve(installed).catch(() => undefined);
          throw new TypeError(
            `startWork for "${owner}" must return undefined synchronously`,
          );
        }
      }
      if (this.execution.workStopping.aborted) return false;
      if (!this.send({ type: 'granted', generation: message.generation })) {
        throw new Error('run permission acknowledgement failed');
      }
      return true;
    }
    if (message.generation !== this.grant?.generation) return false;
    if (message.type === 'credit')
      return this.outstanding.delete(message.workId);
    this.execution.stopWork();
    return true;
  }

  private publish(batch: NoticeBatch, extension: string): void {
    const { workId, events } = batch;
    const limit = this.grant?.credits ?? 0;
    const full = this.outstanding.size >= limit;
    if (!full) {
      // Charge before send: even a synchronous peer can return this credit.
      // A throw may follow delivery. Only an actual return frees the slot.
      this.outstanding.add(workId);
      if (this.send({ type: 'notice', workId, events })) return;
    }
    this.logger.warn(
      {
        code: 'EVENTS_DROPPED',
        generation: this.grant?.generation,
        workId,
        extension,
        count: events.length,
        reason: full ? 'notice-no-credit' : 'notice-send-failed',
        limit,
      },
      'work events dropped',
    );
  }
}
