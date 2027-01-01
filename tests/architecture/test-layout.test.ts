import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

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

test('oxlint restricts test imports in every non-test example and benchmark', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'test-imports-'));
  try {
    const config = await Bun.file(join(root, '.oxlintrc.json')).json();
    // These synthetic modules have no project; import restrictions need no types.
    config.options.typeAware = false;
    writeFileSync(join(cwd, '.oxlintrc.json'), JSON.stringify(config));
    const files = [
      ...new Bun.Glob('{examples,benchmarks}/**/*.ts').scanSync({ cwd: root }),
    ].filter((file) => !file.includes('/node_modules/'));
    const imports = [
      "import { test } from 'bun:test';",
      "import { fixture } from './tests/fixture.ts';",
      "import { recordingLogger } from '@fokink/mud-test-support';",
      "import { sleep } from '@fokink/mud-test-support/internal';",
      "import { LineReader } from '../../packages/test-support/src/index.ts';",
    ];
    for (const file of files) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      writeFileSync(join(cwd, file), imports.join('\n'));
    }
    const result = Bun.spawnSync(
      [join(root, 'node_modules/.bin/oxlint'), '--format', 'json', '.'],
      { cwd },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(1);
    const report: {
      diagnostics: { filename: string; code: string; severity: string }[];
      number_of_files: number;
    } = JSON.parse(result.stdout.toString());
    expect(report.number_of_files).toBe(files.length);
    const restricted = report.diagnostics
      .filter(
        ({ code, severity }) =>
          code === 'eslint(no-restricted-imports)' && severity === 'error',
      )
      .map(({ filename }) => filename);
    expect(restricted.toSorted()).toEqual(
      files
        .flatMap((file) => (suite.test(file) ? [] : imports.map(() => file)))
        .toSorted(),
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
