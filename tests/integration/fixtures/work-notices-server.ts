import { appendFileSync } from 'node:fs';
import { read, runServerProcess } from 'mud-framework-core';
import type { Extension, StorageBackend, WorkSource } from 'mud-framework-core';
import { SqliteBackend } from 'mud-framework-storage-sqlite';
import { silentLogger } from 'mud-framework-test-support';
import { PostgresBackend } from '../../../packages/storage-postgres/src/index.ts';

const backend = process.argv[2];
const path = process.argv[3];
if (!path || (backend !== 'SQLite' && backend !== 'PostgreSQL'))
  throw new Error('expected a test backend and trace file');
const record = (what: string) => appendFileSync(path, `${what}\n`);
const rows = read('SELECT id FROM work_entries ORDER BY id');

async function open(): Promise<StorageBackend> {
  record('opening');
  const url = process.env.MUD_TEST_POSTGRES_URL?.trim();
  if (backend === 'PostgreSQL' && !url)
    throw new Error('test PostgreSQL URL missing');
  const db =
    backend === 'SQLite'
      ? SqliteBackend.open()
      : PostgresBackend.open({ url, max: 1 });
  try {
    await db.transaction((tx) =>
      tx.execute('CREATE TEMP TABLE work_entries (id INTEGER PRIMARY KEY)'),
    );
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}

async function trigger({ run, stopping }: WorkSource) {
  const failed = await run(async (ctx) => {
    await ctx.storage.execute('INSERT INTO work_entries VALUES (2)');
    ctx.emitToSession('s', 'rolled-back', null);
    throw new Error('roll back');
  });
  const cancel = new AbortController();
  const suppressed = await run(
    async (ctx) => {
      await ctx.storage.execute('INSERT INTO work_entries VALUES (3)');
      ctx.emitToSession('s', 'cancelled', null);
      cancel.abort();
    },
    { signal: cancel.signal },
  );
  record(
    [failed, suppressed]
      .map((result) => (result.ok ? 'unexpected' : result.code))
      .join(' '),
  );
  await run(async (ctx) => {
    await ctx.storage.execute('INSERT INTO work_entries VALUES (4)');
    ctx.emitToSession('s', 'drained', await ctx.storage.read(rows));
    const release = Promise.withResolvers<void>();
    stopping.addEventListener('abort', () => release.resolve(), { once: true });
    record('held');
    appendFileSync(`${path}.held`, 'ready');
    await release.promise;
    const refused = await run(() => undefined);
    record(refused.ok ? 'unexpected' : refused.code);
  });
}

const writer: Extension = {
  name: 'writer',
  register(registrar, context) {
    record('registered');
    context.onDispose(() => record('disposed'));
    registrar.register(
      'login',
      async (ctx) => {
        await ctx.storage.execute('INSERT INTO work_entries VALUES (1)');
        ctx.bindSession('s');
        ctx.emit('should-not-send', null);
        return 'cannot-encode';
      },
      { access: 'public', mayChangeSession: true },
    );
    registrar.register('probe', async (ctx) => ({
      session: ctx.sessionId,
      rows: await ctx.storage.read(rows),
    }));
  },
  startWork(source) {
    const signal = () => {
      void trigger(source);
    };
    process.once('SIGUSR2', signal);
    source.stopping.addEventListener(
      'abort',
      () => {
        process.off('SIGUSR2', signal);
        record('stopping');
      },
      { once: true },
    );
    record(`running ${process.pid}`);
  },
};

await runServerProcess({
  createBackend: open,
  extensions: [writer],
  allowWork: (extension) => extension === writer,
  logger: silentLogger(),
  timeoutMs: 15000,
});
