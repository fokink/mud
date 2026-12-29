import { describe, expect, test } from 'bun:test';

import { openClient, tempDatabase } from 'mud-framework-test-support';

import {
  expectStartupTimeout,
  FAILING_START_OPTIONS,
  START_FAILURE_WAIT_MS,
} from './support/portal-clock.ts';
import {
  callOnSocket,
  createPortal,
  REPLY_TIMEOUT_MS,
  realProcessTestTimeout,
  serverPids,
  STARTUP_FAILURE_WAIT_MS,
  startupFailure,
  stopQuietly,
  stopQuietlyBudgetMs,
  urlOf,
} from './support/two-process-harness.ts';

const START_TIMEOUT_MS = 10_000;
const OPEN_TIMEOUT_MS = 5000;

describe('two-process extensions', () => {
  test(
    'an optional extension skipped for unmet capabilities leaves no handlers behind, and the Server keeps serving',
    async () => {
      const database = tempDatabase({ prefix: 'mud-two-process-' });
      const portal = createPortal({
        databasePath: database.path,
        behavior: 'extension-trial',
        startTimeoutMs: START_TIMEOUT_MS,
      });
      let failure: unknown;
      try {
        await portal.layer.start();
        const url = urlOf(portal);

        const socket = await openClient(url, { timeoutMs: OPEN_TIMEOUT_MS });
        try {
          // SQLite declares `concurrency: single`, so the pooled-only extension
          // was never registered and its handler does not exist.
          const pooled = await callOnSocket(socket, {
            id: 'pooled',
            method: 'pooled.ping',
          });
          expect(pooled).toMatchObject({
            id: 'pooled',
            ok: false,
            error: { code: 'UNKNOWN_METHOD' },
          });

          // The skipped extension does not take the process down: the same
          // connection, on the next request, still reaches the satisfied one.
          const created = await callOnSocket(socket, {
            id: 'create',
            method: 'player.create',
            payload: { name: 'bob', sessionId: 'session-bob' },
          });
          expect(created).toEqual({
            id: 'create',
            ok: true,
            result: { created: 'bob', sessionId: 'session-bob' },
          });
        } finally {
          socket.close();
        }

        // A restart would mean the skip was treated as a crash; it is not.
        expect(portal.spawns()).toBe(1);
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        await stopQuietly(portal, { failure, remove: () => database.remove() });
      }
    },
    realProcessTestTimeout({
      waitsMs: [
        START_TIMEOUT_MS,
        OPEN_TIMEOUT_MS,
        REPLY_TIMEOUT_MS,
        REPLY_TIMEOUT_MS,
      ],
      cleanupMs: stopQuietlyBudgetMs(),
    }),
  );

  test(
    'a required extension whose requirements are unmet refuses startup',
    async () => {
      const database = tempDatabase({ prefix: 'mud-two-process-' });
      const portal = createPortal({
        databasePath: database.path,
        behavior: 'required-extension-fail',
        ...FAILING_START_OPTIONS,
      });
      let failure: unknown;
      try {
        await expectStartupTimeout(portal);
        expect(serverPids(portal.logs)).toEqual([]);

        // The refusal is provable, not inferred: the child's stderr goes to the
        // inherited terminal, so the file the fixture writes next to the database
        // is the only evidence of why startup was refused. It must name the
        // required extension and the capability the backend could not provide.
        const diagnostic = await startupFailure(database.path);
        expect(diagnostic).toContain('required extension "pooled-only"');
        expect(diagnostic).toContain('concurrency');
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        await stopQuietly(portal, { failure, remove: () => database.remove() });
      }
    },
    realProcessTestTimeout({
      waitsMs: [START_FAILURE_WAIT_MS, STARTUP_FAILURE_WAIT_MS],
      cleanupMs: stopQuietlyBudgetMs(),
    }),
  );
});
