import { describe, expect, test } from 'bun:test';

import type { ExtensionRegistrar } from '../../src/index.ts';
import {
  echoRegistration,
  requestMessage,
  results,
  startRequestServer,
} from '../support/server-process.ts';

function replaceEcho(registrar: ExtensionRegistrar): void {
  registrar.register('echo', () => Promise.resolve('replacement'), {
    access: 'public',
  });
}

// main @ d3dea64: these overrides are observed behavior, not guarantees.
// Update both cases when registration rejects conflicts and ends at startup.
describe('runServerProcess registration (observed main baseline)', () => {
  test('the second extension registering the same method wins', async () => {
    const harness = startRequestServer({
      extensions: [
        { name: 'original', register: echoRegistration },
        { name: 'replacement', register: replaceEcho },
      ],
    });
    try {
      await harness.ready;
      harness.portal.send(requestMessage({ payload: 'original' }));
      await harness.received();
      expect(results(harness.messages)).toMatchObject([
        { ok: true, result: 'replacement' },
      ]);
    } finally {
      await harness.stop();
    }
  });

  test('a retained registrar can replace a method after ready', async () => {
    const saved = Promise.withResolvers<ExtensionRegistrar>();
    const harness = startRequestServer({
      extensions: [
        {
          name: 'original',
          register(registrar) {
            echoRegistration(registrar);
            saved.resolve(registrar);
          },
        },
      ],
    });
    try {
      await harness.ready;
      harness.portal.send(requestMessage({ payload: 'original' }));
      await harness.received();

      replaceEcho(await saved.promise);
      harness.portal.send(requestMessage({ requestId: 'req-2', attemptId: 2 }));
      await harness.received(2);
      expect(results(harness.messages)).toMatchObject([
        { requestId: 'req-1', ok: true, result: 'original' },
        { requestId: 'req-2', ok: true, result: 'replacement' },
      ]);
    } finally {
      await harness.stop();
    }
  });
});
