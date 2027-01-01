import { closeSync, writeSync } from 'node:fs';

const mode = process.argv[2];
if (mode === 'control' || mode === 'ws') {
  // Only this child sees the injected failure. In the WS case the real
  // control listener and gated Server must both start and be shut down.
  const serve = Bun.serve;
  let remaining = mode === 'control' ? 0 : 1;
  Bun.serve = (options) => {
    if (remaining-- === 0) {
      throw new Error('Failed to start server. Is port 0 in use?');
    }
    return serve(options);
  };
  await import('../../../examples/game-slice/src/portal.ts');
} else if (mode === 'timeout') {
  // Replay the drill's inherited stderr without waiting for a real 10 s timeout.
  writeSync(2, 'error: Module not found "<private-entry>"\n');
  writeSync(
    2,
    'portal failed: ipc executor failed to start: server did not become ready within 10000ms\n',
  );
  writeSync(2, 'FAIL portal stdout closed before it printed both addresses\n');
  writeSync(
    2,
    'FAIL cleanup: unclean shutdown; preserved <private-directory>\n',
  );
  process.exitCode = 1;
} else if (mode === 'noise') {
  writeSync(2, 'ENOENT\n' + '<private-line>\n'.repeat(5) + 'end');
} else if (mode === 'alive') {
  writeSync(1, 'portal: control on http://127.0.0.1:1234/switch\n');
  closeSync(1);
  setInterval(() => {}, 1000);
} else if (mode === 'signal') {
  writeSync(1, 'portal: ws://127.0.0.1:1234/\n');
  writeSync(2, 'EADDRINUSE\n' + 'x'.repeat(4096) + '\n');
  writeSync(2, 'token=<private-value>\nENOENT\n');
  process.kill(process.pid, 'SIGTERM');
} else {
  throw new Error('unknown publication failure');
}
