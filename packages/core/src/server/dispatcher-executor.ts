import type { ExecutorOutcome, ExecutorRequest } from '../shared/executor.ts';
import { describeFailure } from '../shared/wire-codes.ts';
import type { Dispatcher } from './dispatcher.ts';

export interface DispatcherExecutorOptions {
  dispatcher: Dispatcher;
}

/** Converts a specific dispatch attempt into an outcome for the Server runner. */
export class DispatcherExecutor {
  private readonly dispatcher: Dispatcher;

  constructor(options: DispatcherExecutorOptions) {
    this.dispatcher = options.dispatcher;
  }

  async execute(
    request: ExecutorRequest & { readonly attemptId: number },
  ): Promise<ExecutorOutcome> {
    try {
      // Everything except the handler arguments is dispatch metadata, so the
      // split is expressed once here instead of field by field.
      const { method, payload, ...meta } = request;
      const { result, sessionChange, events } = await this.dispatcher.dispatch(
        method,
        payload,
        meta,
      );
      // `sessionChange` is present only when the handler changed this request's
      // Session; an unchanged success must not carry an `undefined` field, or
      // the "absent means no change" convention would be indistinguishable from
      // "changed to nothing" further down the IPC path. Events follow
      // the same convention.
      const outcome: ExecutorOutcome = { ok: true, result };
      if (sessionChange !== undefined) {
        outcome.sessionChange = sessionChange;
      }
      if (events !== undefined) {
        outcome.events = events;
      }
      return outcome;
    } catch (error) {
      return { ok: false, error: describeFailure(error) };
    }
  }

  close(): Promise<void> {
    return this.dispatcher.close();
  }
}
