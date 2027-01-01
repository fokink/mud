import { mock } from 'bun:test';
import fs from 'node:fs';
import { basename } from 'node:path';

// Preload only in the load CLI child. Directory setup and ownership stay real.
await mock.module('node:fs', () => ({
  ...fs,
  writeFileSync(path: string) {
    if (process.argv[2] === 'undefined') {
      // oxlint-disable-next-line typescript/only-throw-error -- exercise a caught value indistinguishable from the no-failure sentinel
      throw undefined;
    }
    throw new Error(`${basename(path)} write\r\nfailed`);
  },
  rmSync(path: string) {
    throw new Error(`cannot\nremove ${path}`);
  },
}));
