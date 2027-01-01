import { writeFileSync, writeSync } from 'node:fs';

// Never print the requested control address. Keep the probe outside the data
// directory so the test can verify the listener and child after removal.
const { PROBE_FILE, PROBE_HOST, ORPHAN_PID } = process.env;
if (!PROBE_FILE || !PROBE_HOST) throw new Error('missing probe configuration');
const listener = Bun.serve({
  hostname: PROBE_HOST,
  port: 0,
  fetch: () => new Response('listening'),
});
const server = ORPHAN_PID
  ? undefined
  : Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)']);
const pid = server?.pid ?? Number(ORPHAN_PID);
const ready = JSON.stringify({ msg: 'server process ready', pid });
const shutdown = Promise.withResolvers<void>();
process.once('SIGTERM', () => shutdown.resolve());
writeFileSync(PROBE_FILE, `${process.pid} ${pid} ${listener.port}`);
if (server) console.log(ready);
console.log(`portal: listening on ws://${PROBE_HOST}:${listener.port}/`);
await shutdown.promise;
await listener.stop(true);
if (server) {
  server.kill('SIGTERM');
  await server.exited;
} else {
  // Only the final, unterminated line identifies the orphan to the parent.
  writeSync(1, ready);
}
