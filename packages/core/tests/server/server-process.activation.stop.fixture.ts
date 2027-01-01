import type { IpcChannel } from '../../src/ipc/channel.ts';
import type {
  Extension,
  ExtensionRegistrar,
} from '../../src/server/extension.ts';
import type { StorageBackend } from '../../src/storage/types.ts';
import { MemoryStorageBackend } from '../fixtures/memory-backend.ts';
import { activationHarness } from '../support/server-process.activation.ts';

export const BUDGET_MS = 20;
/** Far above every budget under test, so only a wait that never ends fails. */
export const SETTLE_WITHIN_MS = 1000;

/**
 * Counts close calls; with `hangClose` no close ever settles, with
 * `closeError` every close rejects with it.
 */
export function countedBackend(
  options: { hangClose?: boolean; closeError?: Error } = {},
) {
  const inner = new MemoryStorageBackend();
  let closes = 0;
  const backend: StorageBackend = {
    capabilities: () => inner.capabilities(),
    transaction: (fn) => inner.transaction(fn),
    async close(): Promise<void> {
      closes += 1;
      if (options.hangClose === true) {
        await Promise.withResolvers<void>().promise;
      }
      if (options.closeError !== undefined) {
        throw options.closeError;
      }
      await inner.close();
    },
  };
  return { backend, closes: () => closes };
}

/** An Extension whose `register` stays pending until `finish` is called. */
export function stalledExtension() {
  const gate = Promise.withResolvers<void>();
  let registrar: ExtensionRegistrar | undefined;
  const extension: Extension = {
    name: 'stalled',
    register: (given) => {
      registrar = given;
      return gate.promise;
    },
  };
  return {
    extension,
    started: () => registrar !== undefined,
    finish: () => gate.resolve(),
    /** The registrar the pending `register` was given. */
    registrar: (): ExtensionRegistrar => {
      if (registrar === undefined) {
        throw new Error('the stalled extension was never asked to register');
      }
      return registrar;
    },
  };
}

/**
 * The skipped-extension warning is in the last synchronous part of `run()`.
 * Stopping in the next microtask lands after execution is attached to the
 * resources but before `startAndServe` can install the runner or send `ready`.
 */
export function stopAsTheStartReturns(stop: (portal: IpcChannel) => void) {
  return activationHarness({
    createBackend: () =>
      Promise.resolve(
        new MemoryStorageBackend({ capabilities: { transactions: 'none' } }),
      ),
    extensions: [
      {
        name: 'needs-full',
        requires: { transactions: 'full' },
        register: () => undefined,
      },
    ],
    onLog: (line, portal) => {
      if (line.msg === 'no extension registered: every extension was skipped') {
        queueMicrotask(() => {
          stop(portal);
        });
      }
    },
  });
}
