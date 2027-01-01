import type { ConnectionLayer } from '../../src/portal/connection-layer.ts';
import { sessionHarness as createSessionHarness } from '../support/connection-layer.ts';

/** Wait for `hang` to start, not just to enter the input queue. */
export function sessionHarness(
  options: Parameters<typeof createSessionHarness>[0] = {},
) {
  const h = createSessionHarness(options);
  const executing = Promise.withResolvers<void>();
  const execute = h.controlled.executor.execute.bind(h.controlled.executor);
  h.controlled.executor.execute = (request) => {
    const outcome = execute(request);
    if (request.method === 'hang') executing.resolve();
    return outcome;
  };
  return { ...h, executing: executing.promise };
}

export function sessionWaitEntered(
  layer: ConnectionLayer,
  connectionId: string,
): Promise<void> {
  const router = layer['router'];
  const entered = Promise.withResolvers<void>();
  const run = router.run.bind(router);
  router.run = (...args) => {
    const pending = run(...args);
    if (args[0] === connectionId) {
      router.run = run;
      entered.resolve();
    }
    return pending;
  };
  return entered.promise;
}
