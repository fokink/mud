import { SQL } from 'bun';
import type { TransactionSQL } from 'bun';

import { createJsonLogger, read } from '@fokink/mud-core';
import {
  deferred,
  parseJsonLine,
  withDeadline,
} from '@fokink/mud-test-support';

import { PostgresBackend } from '../src/index.ts';
import type {
  PostgresBackendOptions,
  PostgresConnectOptions,
} from '../src/index.ts';

export const postgresUrl = process.env.MUD_TEST_POSTGRES_URL?.trim();
const inCI = process.env.CI === 'true' || process.env.CI === '1';
if (inCI && !postgresUrl) {
  throw new Error('MUD_TEST_POSTGRES_URL is required in CI');
}

export async function dropTables(tables: readonly string[]): Promise<void> {
  const cleanup = PostgresBackend.open({ url: postgresUrl });
  try {
    await cleanup.transaction((tx) =>
      tx.execute(`DROP TABLE IF EXISTS ${tables.join(', ')}`),
    );
  } finally {
    await cleanup.close();
  }
}

export async function withTable<T>(
  run: (backend: PostgresBackend, table: string) => Promise<T>,
  options: PostgresBackendOptions = {},
): Promise<T> {
  const backend = PostgresBackend.open({ url: postgresUrl, ...options });
  const table = `mud_pg_${crypto.randomUUID().replaceAll('-', '')}`;
  let created = false;
  try {
    await backend.transaction((tx) =>
      tx.execute(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, name TEXT)`),
    );
    created = true;
    return await run(backend, table);
  } finally {
    try {
      if (created) {
        await dropTables([table]);
      }
    } finally {
      await backend.close();
    }
  }
}

export function captureLogger(): {
  logger: ReturnType<typeof createJsonLogger>;
  entries: () => Record<string, unknown>[];
} {
  const lines: string[] = [];
  return {
    logger: createJsonLogger({ sink: (line) => lines.push(line) }),
    entries: () => lines.map((line) => parseJsonLine(line, 'log line')),
  };
}

export function pendingCopy(backend: PostgresBackend, table: string) {
  // The backend intentionally exposes no public SQL handle; this test fixture
  // must instrument the private driver boundary to hold COPY open.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the fixture observes the private SQL handle by design
  const { sql } = backend as unknown as { readonly sql: SQL };
  const descriptor = Object.getOwnPropertyDescriptor(sql, 'begin');
  if (descriptor === undefined) throw new Error('SQL.begin must be observable');
  const begin = sql.begin.bind(sql);
  const restore = (): void => {
    Object.defineProperty(sql, 'begin', descriptor);
  };
  let scope: TransactionSQL | undefined;
  // COPY needs the driver's stream, but transaction admission and close stay public.
  Object.defineProperty(sql, 'begin', {
    ...descriptor,
    value: <T>(run: SQL.TransactionContextCallback<T>) =>
      begin((tx) => {
        restore();
        scope = tx;
        return run(tx);
      }),
  });
  const release = deferred<void>();
  // Do not implicitly await COPY startup before the database-state barrier.
  const running = Promise.resolve().then(() =>
    backend.transaction(async () => {
      if (scope === undefined) {
        throw new Error('the transaction scope was not captured');
      }
      const writer = scope
        .unsafe(`COPY ${table} (id) FROM STDIN`)
        .writable()
        .getWriter();
      void writer.closed.catch(() => undefined);
      const aborting = release.promise
        .then(() => writer.abort())
        .catch(() => undefined);
      try {
        await writer.write('1\n');
        // Withhold CopyDone until the test aborts or close terminates the stream.
        await writer.closed;
      } finally {
        release.resolve();
        await aborting;
      }
    }),
  );
  void running.then(restore, restore);
  const settled = Promise.allSettled([running]);
  return {
    running,
    settled,
    release: async (): Promise<void> => {
      release.resolve();
      await settled;
    },
  };
}

export async function copyActivity(monitor: PostgresBackend, table: string) {
  const [activity] = await monitor.transaction((tx) =>
    tx.query<{
      pid: number;
      state: string;
      query: string;
      wait_event: string | null;
    }>(
      read(
        'SELECT pid, state, query, wait_event FROM pg_stat_activity WHERE datname = current_database() AND query = $1',
      ),
      [`COPY ${table} (id) FROM STDIN`],
    ),
  );
  return activity;
}

export async function waitForCopyState(
  monitor: PostgresBackend,
  table: string,
  state: 'active' | 'closed',
): Promise<void> {
  const observer = new AbortController();
  try {
    await withDeadline(
      (async () => {
        while (!observer.signal.aborted) {
          // Polling must stay serial: each probe observes the previous one.
          // oxlint-disable-next-line eslint/no-await-in-loop -- the next database-state probe follows the prior observation
          const activity = await copyActivity(monitor, table);
          if (
            state === 'closed'
              ? activity === undefined
              : activity?.state === 'active' &&
                activity.wait_event === 'ClientRead'
          ) {
            return;
          }
        }
      })(),
      2000,
      `the COPY did not reach ${state} for ${table}`,
    );
  } finally {
    observer.abort();
  }
}

/** Accepts connections and never answers, so a connect stays pending. */
export function silentServer() {
  const firstOpen = Promise.withResolvers<void>();
  let open = 0;
  const onAllClosed: (() => void)[] = [];
  const listener = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open: () => {
        open += 1;
        firstOpen.resolve();
      },
      data: () => undefined,
      close: () => {
        open -= 1;
        if (open === 0) {
          for (const resolve of onAllClosed.splice(0)) {
            resolve();
          }
        }
      },
    },
  });
  return {
    url: `postgresql://test@127.0.0.1:${listener.port}/test`,
    /** Resolves once the client has opened a connection. */
    firstOpen: firstOpen.promise,
    /** Resolves once no connection the client opened is still open. */
    allClosed: (): Promise<void> => {
      if (open === 0) {
        return Promise.resolve();
      }
      const closed = Promise.withResolvers<void>();
      onAllClosed.push(closed.resolve);
      return closed.promise;
    },
    stop: () => {
      listener.stop(true);
    },
  };
}

export type ConnectOutcome =
  | { readonly status: 'resolved' }
  | { readonly status: 'rejected'; readonly error: unknown };

/** Connects and closes again, reporting only how the connect ended. */
export async function connectOutcome(
  options: PostgresConnectOptions,
): Promise<ConnectOutcome> {
  let backend: PostgresBackend;
  try {
    backend = await PostgresBackend.connect(options);
  } catch (error) {
    return { status: 'rejected', error };
  }
  await backend.close();
  return { status: 'resolved' };
}
