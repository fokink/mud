import { messageOf } from '../../../packages/core/src/shared/validation.ts';

/** The control socket does not own the layer: always release both. */
export async function stopSwitchPortal(
  stopControl: () => Promise<void>,
  stopLayer: () => Promise<void>,
): Promise<void> {
  const failures: unknown[] = [];
  for (const stop of [stopControl, stopLayer]) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- refuse new switch requests before draining the layer
      await stop();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, failures.map(messageOf).join('; '));
  }
}
