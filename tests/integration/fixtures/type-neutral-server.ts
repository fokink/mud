import { appendFileSync } from 'node:fs';

import {
  createJsonLogger,
  createProcessChannel,
  runServerProcess,
} from 'mud-framework-core';
import type { Extension, StorageBackend } from 'mud-framework-core';
import { parseJsonLine } from 'mud-framework-test-support';

import { openWorkEntries, rows } from '../support/work-entries.ts';

const database = process.argv[2];
const trace = process.argv[3];
if (!trace || (database !== 'SQLite' && database !== 'PostgreSQL'))
  throw new Error('expected a test backend and trace file');

// Observe commit and publication on the same side of IPC. Neither the order
// in which two pipes drain nor the time of a client read proves commit order.
function record(entry: unknown): void {
  appendFileSync(trace, `${JSON.stringify(entry)}\n`);
}
const logger = createJsonLogger({
  sink(line) {
    const entry = parseJsonLine(line);
    if (entry.code === 'EVENTS_DROPPED') record(entry);
  },
});
const channel = createProcessChannel({ logger });
const send = channel.send.bind(channel);
channel.send = (message) => {
  record(message);
  send(message);
};
const listen = channel.onMessage.bind(channel);
channel.onMessage = (handle) =>
  listen((message) => {
    record(message);
    handle(message);
  });

const signals: Extension = {
  name: 'signals',
  register(registrar) {
    registrar.register(
      'join',
      (ctx, session) => {
        if (session !== 'target' && session !== 'other')
          throw new Error('unknown test session');
        ctx.bindSession(session);
        return Promise.resolve(session);
      },
      { access: 'public', mayChangeSession: true },
    );
    registrar.register('probe', async (ctx) => ({
      session: ctx.sessionId,
      rows: await ctx.storage.read(rows),
    }));
  },
  startWork({ run, stopping }) {
    const signal = () => {
      void run(async (ctx) => {
        await ctx.storage.execute(
          'INSERT INTO work_entries SELECT COUNT(*) + 1 FROM work_entries',
        );
        ctx.emitToSession('target', 'signal', await ctx.storage.read(rows));
      });
    };
    process.on('SIGUSR2', signal);
    stopping.addEventListener('abort', () => process.off('SIGUSR2', signal), {
      once: true,
    });
  },
};

await runServerProcess({
  async createBackend(): Promise<StorageBackend> {
    const db = await openWorkEntries(database);
    return {
      capabilities: () => db.capabilities(),
      async transaction(run) {
        const result = await db.transaction(run);
        record({ type: 'commit' });
        return result;
      },
      close: () => db.close(),
    };
  },
  extensions: [signals],
  allowWork: (extension) => extension === signals,
  timeoutMs: 15_000,
  logger,
  channel,
});
