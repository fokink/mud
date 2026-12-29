import { runServerProcess } from 'mud-framework-core';

import { openGameBackend } from './backend.ts';
import { gameExtension } from './game.ts';
import type { GameVersion } from './game.ts';

const DEFAULT_VERSION: GameVersion = 'v1';

/**
 * The version is argv rather than an env var on purpose: the Portal's
 * `spawnBunServer` passes no env, so an env-selected build could not differ
 * between the initial Server and a `switchTo` replacement.
 */
function readVersion(argv: readonly string[]): GameVersion {
  const raw = argv[2];
  if (raw === undefined || raw.length === 0) {
    return DEFAULT_VERSION;
  }
  if (raw === 'v1' || raw === 'v2') {
    return raw;
  }
  throw new Error(
    `unknown server version ${JSON.stringify(raw)}; expected v1 or v2`,
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

try {
  await runServerProcess({
    createBackend: openGameBackend,
    extensions: [gameExtension(readVersion(process.argv))],
    timeoutMs: 5000,
  });
} catch (error) {
  // A non-zero exit is what process management and the Portal use to tell an
  // abnormal stop from the orderly shutdown path.
  process.stderr.write(`server stopped abnormally: ${messageOf(error)}\n`);
  process.exitCode = 1;
}
