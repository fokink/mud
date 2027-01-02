import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const root = join(import.meta.dir, '../..');
const modules = new Bun.Glob('{packages,examples,benchmarks}/**/*.ts');
const suite = /^(?:(?:packages|examples)\/[^/]+|benchmarks)\/tests\//;
const testFile = /\.(?:test|spec|typecheck|support|helpers|fixture)\.ts$/;
const testDirectory = /\/(?:tests?|__tests__|testing|fixtures)\//;

function misplacedTestModules(paths: Iterable<string>) {
  const misplaced = [];
  for (const file of paths) {
    if (file.includes('/node_modules/') || suite.test(file)) continue;
    if (testFile.test(file) || testDirectory.test(file)) misplaced.push(file);
  }
  return misplaced;
}

test('keeps package, example and benchmark test modules under their own tests/ directory', () => {
  expect(misplacedTestModules(modules.scanSync({ cwd: root }))).toEqual([]);
});

test.each([
  [
    'packages/demo/src/queue.helpers.ts',
    'packages/demo/tests/queue.helpers.ts',
  ],
  [
    'examples/demo/src/client.helpers.ts',
    'examples/demo/tests/client.helpers.ts',
  ],
  ['benchmarks/game/load.helpers.ts', 'benchmarks/tests/game/load.helpers.ts'],
])('reports %s as misplaced but allows %s', (outside, inside) => {
  expect(misplacedTestModules([outside, inside])).toEqual([outside]);
});

type Diagnostic = { filename: string; code: string; severity: string };

function sortedDiagnostics(diagnostics: Diagnostic[]) {
  return diagnostics
    .map(({ filename, severity, code }) => `${filename} ${severity} ${code}`)
    .toSorted();
}

async function lintImports(sources: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), 'test-imports-'));
  try {
    const config = await Bun.file(join(root, '.oxlintrc.json')).json();
    // These synthetic modules have no project; import restrictions need no types.
    config.options.typeAware = false;
    config.jsPlugins = config.jsPlugins.map((path: string) => join(root, path));
    writeFileSync(join(cwd, '.oxlintrc.json'), JSON.stringify(config));
    for (const [file, source] of Object.entries(sources)) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      writeFileSync(join(cwd, file), source);
    }
    const result = Bun.spawnSync(
      [
        join(root, 'node_modules/.bin/oxlint'),
        '--deny-warnings',
        '--format',
        'json',
        '.',
      ],
      { cwd },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(1);
    const report: {
      diagnostics: Diagnostic[];
      number_of_files: number;
    } = JSON.parse(result.stdout.toString());
    expect(report.number_of_files).toBe(Object.keys(sources).length);
    return report.diagnostics;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('pins the benchmark files and named test-support exports allowed by oxlint', async () => {
  const config = await Bun.file(join(root, '.oxlintrc.json')).json();
  const exceptions = [];
  for (const { files, rules } of config.overrides) {
    const options = rules['eslint/no-restricted-imports']?.[1];
    for (const { name, allowImportNames } of options?.paths ?? []) {
      if (name === '@fokink/mud-test-support' && allowImportNames) {
        exceptions.push({
          files: files.toSorted(),
          names: allowImportNames.toSorted(),
        });
      }
    }
  }
  expect(exceptions).toEqual([
    {
      files: [
        'benchmarks/game/index.ts',
        'benchmarks/game/load/backlog.ts',
        'benchmarks/game/load/client.ts',
        'benchmarks/game/load/orchestrator.ts',
        'benchmarks/game/restart.ts',
        'benchmarks/game/support.ts',
        'benchmarks/game/switch/index.ts',
        'benchmarks/game/switch/support.ts',
      ],
      names: ['LineReader', 'isProcessAlive', 'sleep', 'withDeadline'],
    },
  ]);
});

const files = [
  ...new Bun.Glob('{examples,benchmarks}/**/*.ts').scanSync({ cwd: root }),
].filter((file) => !file.includes('/node_modules/'));
const dynamic = 'fokink-restrictions(no-dynamic-test-support)';

test('oxlint restricts test imports in every non-test example and benchmark', async () => {
  const imports = [
    "import { test } from 'bun:test';",
    "import { fixture } from './tests/fixture.ts';",
    "import { recordingLogger } from '@fokink/mud-test-support';",
    "import { sleep } from '@fokink/mud-test-support/internal';",
    "import { LineReader } from '../../packages/test-support/src/index.ts';",
  ];
  const diagnostics = await lintImports(
    Object.fromEntries(files.map((file) => [file, imports.join('\n')])),
  );
  const restricted = diagnostics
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
});

test.each([
  [
    'local require',
    `import { createRequire } from 'node:module';
     const require = createRequire(import.meta.url);
     export default require('@fokink/mud-test-support');`,
  ],
  [
    'template import',
    `const { recordingLogger } = await import(\`@fokink/mud-test-support\`);
     export const logger = recordingLogger();`,
  ],
])(
  'oxlint rejects %s outside example and benchmark tests',
  async (_, source) => {
    const diagnostics = await lintImports(
      Object.fromEntries(files.map((file) => [file, source])),
    );
    expect(sortedDiagnostics(diagnostics)).toEqual(
      files
        .filter((file) => !suite.test(file))
        .map((file) => `${file} error ${dynamic}`)
        .toSorted(),
    );
  },
);

test('benchmark exceptions allow only static named test-support utilities', async () => {
  const diagnostics = await lintImports({
    'benchmarks/game/index.ts':
      "const { recordingLogger } = await import('@fokink/mud-test-support'); export const logger = recordingLogger();",
    'benchmarks/game/load/backlog.ts':
      "const { openClient } = await import('@fokink/mud-test-support'); export const client = openClient;",
    'benchmarks/game/restart.ts':
      'export const helpers = import(`@fokink/mud-test-support`);',
    'benchmarks/game/switch/index.ts':
      "const pkg = '@fokink/mud-test-support'; export const helpers = import(pkg);",
    'benchmarks/game/load/client.ts': `
      const { sleep } = require('@fokink/mud-test-support');
      export const delay = sleep;
      export const helpers = require('@fokink/mud-test-support/internal');
    `,
    'benchmarks/game/load/orchestrator.ts': `
      import { createRequire as makeLoader } from 'node:module';
      export const one = module.require('@fokink/mud-test-support');
      export const two = import.meta.require('@fokink/mud-test-support');
      export const three = makeLoader(import.meta.url)('@fokink/mud-test-support');
      const loader = await import('node:module');
      export const four = loader.createRequire(import.meta.url)('@fokink/mud-test-support');
    `,
    'benchmarks/game/switch/support.ts':
      "import { openClient } from '@fokink/mud-test-support'; export const client = openClient;",
    'benchmarks/game/support.ts': `
      import { isProcessAlive, LineReader, sleep, withDeadline } from '@fokink/mud-test-support';
      import { isBuiltin } from 'node:module';
      export { isProcessAlive, LineReader, sleep, withDeadline, isBuiltin };
      export const fs = import('node:fs');
    `,
  });
  const commonjs = 'eslint(no-restricted-globals)';
  const member = 'eslint(no-restricted-properties)';
  expect(sortedDiagnostics(diagnostics)).toEqual([
    `benchmarks/game/index.ts error ${dynamic}`,
    `benchmarks/game/load/backlog.ts error ${dynamic}`,
    `benchmarks/game/load/client.ts error ${commonjs}`,
    `benchmarks/game/load/client.ts error ${commonjs}`,
    `benchmarks/game/load/orchestrator.ts error ${member}`,
    `benchmarks/game/load/orchestrator.ts error ${member}`,
    `benchmarks/game/load/orchestrator.ts error ${member}`,
    `benchmarks/game/load/orchestrator.ts error ${dynamic}`,
    `benchmarks/game/restart.ts error ${dynamic}`,
    `benchmarks/game/switch/index.ts error ${dynamic}`,
    'benchmarks/game/switch/support.ts error eslint(no-restricted-imports)',
  ]);
});
