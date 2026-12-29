import { tempDatabase } from 'mud-framework-test-support';

import {
  createPortal,
  realProcessTestTimeout,
  stopQuietly,
  stopQuietlyBudgetMs,
} from './two-process-harness.ts';
import type { Portal } from './two-process-harness.ts';

export const REQUEST_TIMEOUT_MS = 5000;
export const START_TIMEOUT_MS = 10_000;

/** Count each socket open, reply or event wait that uses REQUEST_TIMEOUT_MS. */
export function extensionTrialTimeout(waits: number, extraMs = 0): number {
  return realProcessTestTimeout({
    waitsMs: [START_TIMEOUT_MS, waits * REQUEST_TIMEOUT_MS, extraMs],
    cleanupMs: stopQuietlyBudgetMs(),
  });
}

/** The test owns its sockets; stopQuietly must confirm exit before removing the database. */
export async function withExtensionTrial(
  prefix: string,
  run: (portal: Portal) => Promise<void>,
): Promise<void> {
  const database = tempDatabase({ prefix });
  const portal = createPortal({
    databasePath: database.path,
    behavior: 'extension-trial',
    timeoutMs: REQUEST_TIMEOUT_MS,
    startTimeoutMs: START_TIMEOUT_MS,
    logTransport: true,
  });
  let failure: unknown;
  try {
    await portal.layer.start();
    await run(portal);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await stopQuietly(portal, { failure, remove: () => database.remove() });
  }
}
