import { runServerProcess } from 'mud-framework-core';

import { openVoteBackend } from './backend.ts';
import { readVoteVersion, VOTE_WORK_LIMITS, voteExtension } from './vote.ts';

const databasePath = process.env.VOTE_DATABASE_PATH;
if (databasePath === undefined || databasePath.length === 0) {
  throw new Error('VOTE_DATABASE_PATH must name the SQLite database file');
}

const vote = voteExtension(readVoteVersion(process.argv[2]));
try {
  await runServerProcess({
    createBackend: () => openVoteBackend(databasePath),
    extensions: [vote],
    allowWork: (extension) => extension === vote,
    ...VOTE_WORK_LIMITS,
    timeoutMs: 5000,
  });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`vote Server stopped abnormally: ${message}\n`);
  process.exitCode = 1;
}
