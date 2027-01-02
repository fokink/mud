import { describe, expect, test } from 'bun:test';

import { withDeadline } from '@fokink/mud-test-support';
import { PostgresBackend } from '../src/index.ts';

import { connectOutcome, silentServer } from './postgres-backend.helpers.ts';

describe('PostgresBackend without a database', () => {
  const url = 'postgresql://test@127.0.0.1:1/test';

  test('declares the five PostgreSQL capabilities exactly', async () => {
    const backend = PostgresBackend.open({ url });
    try {
      expect(backend.capabilities()).toEqual({
        transactions: 'full',
        concurrency: 'pooled',
        snapshotRead: false,
        uniqueConstraint: true,
        maxTransactionDurationMs: Number.POSITIVE_INFINITY,
      });
    } finally {
      await backend.close();
    }
  });

  test('requires a positive integer pool size after resolving the URL and explicit max', async () => {
    for (const max of [
      0,
      -1,
      1.5,
      2.1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2 ** 31 + 1,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      for (const options of [
        { url: `${url}?max=2`, max },
        { url: `${url}?max=${max}` },
      ]) {
        let backend: PostgresBackend | undefined;
        try {
          expect(() => {
            backend = PostgresBackend.open(options);
          }).toThrow(/max/);
        } finally {
          await backend?.close();
        }
      }
    }
    for (const max of [1, 2 ** 31]) {
      for (const options of [
        { url: `${url}?max=1.5`, max },
        { url: `${url}?max=${max}` },
      ]) {
        const backend = PostgresBackend.open(options);
        await backend.close();
      }
    }
  });

  const closeTimeoutLimit = 2 ** 31;
  const closeTimeouts = {
    invalid: [
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      closeTimeoutLimit,
      Number.MAX_VALUE,
    ],
    valid: [0, closeTimeoutLimit - 1],
  } as const;

  test('rejects unsupported close timeouts before opening a pool', async () => {
    for (const closeTimeoutSeconds of closeTimeouts.invalid) {
      let backend: PostgresBackend | undefined;
      try {
        expect(() => {
          backend = PostgresBackend.open({ url, closeTimeoutSeconds });
        }).toThrow(RangeError);
      } finally {
        // Cleanup must not mask a missing open() validation.
        await Promise.allSettled([
          Promise.resolve().then(() => backend?.close()),
        ]);
      }
    }
  });

  test('accepts supported close timeout boundaries without connecting', async () => {
    for (const closeTimeoutSeconds of closeTimeouts.valid) {
      const backend = PostgresBackend.open({ url, closeTimeoutSeconds });
      expect(await backend.close()).toBeUndefined();
    }
  });

  test('close is idempotent and every caller receives the same Promise', async () => {
    const backend = PostgresBackend.open({ url });
    const first = backend.close();
    const second = backend.close();
    try {
      expect(second).toBe(first);
      await first;
      expect(backend.close()).toBe(first);
    } finally {
      await Promise.allSettled([first, second]);
    }
  });

  test('connect rejects with the reason of an aborted signal without connecting', async () => {
    const server = silentServer();
    try {
      const reason = new Error('stopped before the connect');

      const outcome = await Promise.race([
        connectOutcome({ url: server.url, signal: AbortSignal.abort(reason) }),
        server.firstOpen.then(() => 'reached the server' as const),
      ]);

      if (outcome === 'reached the server' || outcome.status !== 'rejected') {
        throw new Error('connect did not reject before reaching the server');
      }
      expect(outcome.error).toBe(reason);
    } finally {
      server.stop();
    }
  });

  test('connect rejects with the reason of an abort while the server is silent, and closes the pool', async () => {
    const server = silentServer();
    try {
      const controller = new AbortController();
      const connecting = connectOutcome({
        url: server.url,
        signal: controller.signal,
      });
      await withDeadline(
        server.firstOpen,
        1000,
        'connect did not reach the server',
      );

      const reason = new Error('stopped while connecting');
      controller.abort(reason);

      const outcome = await withDeadline(
        connecting,
        1000,
        'connect did not settle after abort',
      );
      if (outcome.status !== 'rejected') {
        throw new Error('connect did not reject after abort');
      }
      expect(outcome.error).toBe(reason);
      await withDeadline(
        server.allClosed(),
        1000,
        'pool did not close after abort',
      );
    } finally {
      server.stop();
    }
  });

  test('connect rejects when the server refuses the connection', async () => {
    expect(await connectOutcome({ url })).toMatchObject({
      status: 'rejected',
      error: { code: 'ERR_POSTGRES_CONNECTION_REFUSED' },
    });
  });
});
