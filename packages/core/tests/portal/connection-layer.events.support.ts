import type { ConnectionLayer } from '../../src/portal/connection-layer.ts';

export function flushMicrotasks(): Promise<void> {
  // Give the writer successive microtask turns without yielding to timers.
  let turn = Promise.resolve();
  for (let i = 0; i < 20; i += 1) {
    turn = turn.then(() => undefined);
  }
  return turn;
}

/**
 * Reads the layer's private Session queue table. The map is an implementation
 * detail (it exists so ordering and bound state is per layer), so the test
 * borrows the live object rather than exposing it on the public surface.
 */
export function sessionQueuesOf(layer: ConnectionLayer) {
  return layer['sessionQueues'];
}
