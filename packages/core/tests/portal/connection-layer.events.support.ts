import type { ConnectionLayer } from '../../src/portal/connection-layer.ts';

export async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- the writer needs successive microtask turns, not parallel promises
    await Promise.resolve();
  }
}

/**
 * Reads the layer's private Session queue table. The map is an implementation
 * detail (it exists so ordering and bound state is per layer), so the test
 * borrows the live object rather than exposing it on the public surface.
 */
export function sessionQueuesOf(layer: ConnectionLayer) {
  return layer['sessionQueues'];
}
