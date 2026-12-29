import { DispatcherExecutor } from '../../src/server/dispatcher-executor.ts';
import type { Dispatcher } from '../../src/server/dispatcher.ts';
import type { RequestExecutor } from '../../src/shared/executor.ts';
import { INTERNAL_ERROR } from '../../src/shared/wire-codes.ts';

/** ConnectionLayer tests run in process, with no Portal to assign attempts. */
export function localExecutor(dispatcher: Dispatcher): RequestExecutor {
  const executor = new DispatcherExecutor({ dispatcher });
  const active = new Map<string, number>();
  let sequence = 0;
  return {
    start: () => Promise.resolve(),
    async execute(request) {
      const { requestId } = request;
      if (active.has(requestId) || sequence === Number.MAX_SAFE_INTEGER) {
        return {
          ok: false,
          error: {
            code: INTERNAL_ERROR,
            message: 'cannot admit local request',
          },
        };
      }
      const attemptId = ++sequence;
      active.set(requestId, attemptId);
      try {
        return await executor.execute({ ...request, attemptId });
      } finally {
        // A synchronous cancel can already have admitted a successor.
        if (active.get(requestId) === attemptId) active.delete(requestId);
      }
    },
    cancel(requestId, code) {
      const attemptId = active.get(requestId);
      if (attemptId !== undefined) {
        active.delete(requestId);
        dispatcher.cancel(requestId, code, attemptId);
      }
      return Promise.resolve();
    },
    close: () => executor.close(),
    health: () =>
      dispatcher.isClosed()
        ? { state: 'closed', ready: false }
        : { state: 'ready', ready: true },
  };
}
