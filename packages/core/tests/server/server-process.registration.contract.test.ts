import { describe, expect, test } from 'bun:test';

import { rejectionOf } from '@fokink/mud-test-support';

import type { ExtensionRegistrar } from '../../src/index.ts';
import { callbackCompletion } from '../support/dispatcher.ts';
import {
  echoRegistration,
  messageTypes,
  requestMessage,
  results,
  startRequestServer,
  startupFailure,
} from '../support/server-process.ts';

function replaceEcho(registrar: ExtensionRegistrar): void {
  registrar.register('echo', () => Promise.resolve('replacement'), {
    access: 'public',
  });
}

const conflict = /echo.*original.*replacement/;

async function expectConflict(harness: ReturnType<typeof startRequestServer>) {
  const failure = await startupFailure(harness.done);
  expect(failure.reason).toMatch(conflict);
  expect(messageTypes(harness.messages)).toEqual(['prepared']);
  expect(
    harness.logs().filter((line) => line.code === 'SERVER_STARTUP_FAILED'),
  ).toMatchObject([{ reason: failure.reason }]);
}

describe('runServerProcess registration', () => {
  test.each([true, false])(
    'a duplicate method names both owners and refuses startup (caught: %p)',
    async (caught) => {
      let immediate: unknown;
      function captureConflict(registrar: ExtensionRegistrar) {
        try {
          replaceEcho(registrar);
        } catch (error) {
          immediate = error;
        }
      }
      const harness = startRequestServer({
        extensions: [
          { name: 'original', register: echoRegistration },
          {
            name: 'replacement',
            register: caught ? captureConflict : replaceEcho,
          },
        ],
      });
      await expectConflict(harness);
      // seal() rethrows the recorded conflict, masking failures inside the hook.
      if (caught)
        expect(immediate).toMatchObject({
          message: expect.stringMatching(conflict),
        });
    },
  );

  test.each(['replacement', 'later'] as const)(
    'a duplicate method remains diagnosable when the %s extension throws another error',
    async (failing) => {
      const harness = startRequestServer({
        extensions: [
          { name: 'original', register: echoRegistration },
          {
            name: 'replacement',
            register(registrar) {
              try {
                replaceEcho(registrar);
              } catch (error) {
                if (failing === 'replacement')
                  throw new Error('hook failed', { cause: error });
                if (error instanceof Error)
                  error.message = 'conflict swallowed';
              }
            },
          },
          {
            name: 'later',
            register() {
              throw new Error('later hook failed');
            },
          },
        ],
      });
      await expectConflict(harness);
    },
  );

  test('a retained registrar is revoked before the next hook and after ready', async () => {
    const saved = Promise.withResolvers<ExtensionRegistrar>();
    const microtask = Promise.withResolvers<void>();
    const harness = startRequestServer({
      extensions: [
        {
          name: 'original',
          register(registrar) {
            echoRegistration(registrar);
            saved.resolve(registrar);
            queueMicrotask(() => {
              try {
                registrar.register('extra', async () => null);
                microtask.resolve();
              } catch (error) {
                microtask.reject(error);
              }
            });
            void microtask.promise.catch(() => undefined);
          },
        },
        {
          name: 'other',
          async register() {
            const retained = await saved.promise;
            expect(() => replaceEcho(retained)).toThrow(
              /closed.*original.*echo/,
            );
          },
        },
      ],
    });
    try {
      await harness.ready;
      expect((await rejectionOf(microtask.promise)).message).toMatch(
        /closed.*original.*extra/,
      );
      const registrar = await saved.promise;
      expect(() => replaceEcho(registrar)).toThrow(/closed.*original.*echo/);
      harness.portal.send(requestMessage({ payload: 'original' }));
      await harness.received();
      expect(results(harness.messages)).toMatchObject([
        { ok: true, result: 'original' },
      ]);
    } finally {
      await harness.stop();
    }
  });

  test.each(['native', 'subclass', 'thenable'] as const)(
    'an earlier promise reaction cannot register after the async hook settled (%s)',
    async (kind) => {
      const completion = callbackCompletion(kind);
      const observed: unknown[] = [];
      const h = startRequestServer({
        extensions: [
          {
            name: 'async',
            register(registrar, ctx) {
              void completion.promise.then(() => {
                for (const late of [
                  () => replaceEcho(registrar),
                  () => ctx.onDispose(() => undefined),
                ]) {
                  try {
                    late();
                  } catch (error) {
                    observed.push(error);
                  }
                }
                return undefined;
              });
              completion.resolve();
              return completion.promise;
            },
          },
        ],
      });
      try {
        await h.ready;
        expect(observed).toMatchObject([
          { message: expect.stringMatching(/closed.*async.*echo/) },
          { message: expect.stringMatching(/closed.*async.*resource/) },
        ]);
      } finally {
        await h.stop();
      }
    },
  );

  test('aborting registration revokes it even inside the startup abort listener', async () => {
    const saved = Promise.withResolvers<ExtensionRegistrar>();
    const errors: unknown[] = [];
    const harness = startRequestServer({
      extensions: [
        {
          name: 'paused',
          register(registrar, { signal }) {
            saved.resolve(registrar);
            signal.addEventListener('abort', () => {
              try {
                replaceEcho(registrar);
              } catch (error) {
                errors.push(error);
              }
            });
            return new Promise<void>(() => undefined);
          },
        },
      ],
    });
    const registrar = await saved.promise;
    harness.portal.send({ type: 'shutdown', timeoutMs: 1000 });
    await harness.done;
    expect(errors).toMatchObject([
      { message: expect.stringMatching(/closed.*paused.*echo/) },
    ]);
    expect(() => replaceEcho(registrar)).toThrow(/closed.*paused.*echo/);
    expect(messageTypes(harness.messages)).toEqual(['prepared', 'closed']);
  });
});
