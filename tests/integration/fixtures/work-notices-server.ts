import { appendFileSync } from 'node:fs';
import { runServerProcess } from 'mud-framework-core';
import type { Extension, WorkSource } from 'mud-framework-core';
import { silentLogger } from 'mud-framework-test-support';
import { openWorkEntries, rows } from '../support/work-entries.ts';

const backend = process.argv[2];
const path = process.argv[3];
if (!path || (backend !== 'SQLite' && backend !== 'PostgreSQL'))
  throw new Error('expected a test backend and trace file');
const record = (what: string) => appendFileSync(path, `${what}\n`);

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
  createBackend() {
    record('opening');
    return openWorkEntries(backend);
  },
  extensions: [writer],
  allowWork: (extension) => extension === writer,
  logger: silentLogger(),
  timeoutMs: 15000,
});
