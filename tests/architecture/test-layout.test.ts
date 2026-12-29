import { expect, test } from 'bun:test';
import { join } from 'node:path';

const root = join(import.meta.dir, '../..');
const modules = new Bun.Glob('{packages,examples,benchmarks}/**/*.ts');
const suite = /^(?:(?:packages|examples)\/[^/]+|benchmarks)\/tests\//;
const testFile = /\.(?:test|spec|typecheck|support|fixture)\.ts$/;
const testDirectory = /\/(?:tests?|__tests__|testing|fixtures)\//;

test('keeps package, example and benchmark test modules under their own tests/ directory', () => {
  const misplaced = [];
  for (const file of modules.scanSync({ cwd: root })) {
    if (file.includes('/node_modules/') || suite.test(file)) continue;
    if (testFile.test(file) || testDirectory.test(file)) misplaced.push(file);
  }
  expect(misplaced).toEqual([]);
});
