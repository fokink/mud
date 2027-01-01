import { describe, expect, spyOn, test, vi } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { rejectionOf, withFakeTimers } from '@fokink/mud-test-support';
import * as ts from 'typescript/ast';
import { API } from 'typescript/async';

const core = join(import.meta.dir, '../../packages/core');

// Review new external inputs rather than guessing adapter names (or npm aliases).
function checkDependencies(manifest: Record<string, unknown>): void {
  for (const [field, value] of Object.entries(manifest)) {
    if (!/dependencies$/i.test(field)) continue;
    if (typeof value !== 'object' || value === null) {
      throw new Error(`package.json: unexpected ${field}`);
    }
    for (const [name, version] of Object.entries(value)) {
      if (
        field !== 'devDependencies' ||
        name !== '@fokink/mud-test-support' ||
        version !== 'workspace:*'
      ) {
        throw new Error(`package.json: unexpected ${field}.${name}`);
      }
    }
  }
}

const modules = new Bun.Glob('**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}');
// New platform APIs also need review: e.g. node:sqlite and Bun.SQL bypass
// package dependencies, whereas Promise inspection and child IPC are neutral.
const builtins = new Set([
  'node:buffer',
  'node:crypto',
  'node:os',
  'node:util/types',
]);
const ipcTypes = new Set(['FileSink', 'Subprocess']);
const bunGlobals = new Set(['peek', 'spawn', 'stdout', 'stderr']);
const testGlobals = new Set([
  'file',
  'sleepSync',
  'resolveSync',
  'Transpiler',
  'spawnSync',
  'Spawn',
]);
const testImports = new Set([
  'bun:test',
  '@fokink/mud-test-support',
  'node:fs',
  'node:path',
]);
// Only the package's tests/ tree may use test dependencies or implement doubles.
const testOnly = /^tests\//;

// The same runtime supplies both IPC (allowed) and concrete SQL/WS/TCP drivers.
function isIpcTypeImport(node: ts.Node): boolean {
  if (!ts.isImportDeclaration(node)) return false;
  const clause = node.importClause;
  const bindings = clause?.namedBindings;
  return (
    clause?.phaseModifier === ts.SyntaxKind.TypeKeyword &&
    !clause.name &&
    !!bindings &&
    ts.isNamedImports(bindings) &&
    bindings.elements.every((item) =>
      ipcTypes.has((item.propertyName ?? item.name).text),
    )
  );
}

// No dependency is needed to implement a port inline. Check explicit contracts
// and typical structural implementations, not just class names. This cannot
// infer arbitrary compositions (e.g. methods assembled by object spreads).
function embeddedPort(node: ts.Node): string | undefined {
  if (
    ts.isHeritageClause(node) &&
    node.token === ts.SyntaxKind.ImplementsKeyword
  ) {
    for (const type of node.types) {
      if (!ts.isTypeReferenceNode(type)) continue;
      const name = ts.isIdentifier(type.typeName)
        ? type.typeName.text
        : type.typeName.right.text;
      if (name === 'Transport' || name === 'StorageBackend') return name;
    }
  }
  const object = ts.isObjectLiteralExpression(node);
  if (!object && !ts.isClassLikeDeclaration(node)) return undefined;
  const members = object ? node.properties : node.members;
  const names = new Set<string>();
  for (const member of members) {
    const name = ts.getNameOfDeclaration(member);
    if (!name || !ts.isPropertyNameLiteral(name)) continue;
    // ConnectionLayer and ParentWatch have start()/stop(), but do not take
    // transport handlers. An explicit implements clause is checked above.
    if (
      !object &&
      name.text === 'start' &&
      ts.isMethodDeclaration(member) &&
      member.parameters.length === 0
    ) {
      continue;
    }
    names.add(name.text);
  }
  if (names.has('start') && names.has('stop')) return 'Transport';
  if (
    names.has('capabilities') &&
    names.has('transaction') &&
    names.has('close')
  ) {
    return 'StorageBackend';
  }
  return undefined;
}

function checkCode(file: string, source: ts.SourceFile): void {
  const testing = testOnly.test(file);
  function visit(node: ts.Node): void {
    // Non-literal imports and require aliases can escape the compiler's
    // literal import list. This ESM package needs neither.
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      (!node.arguments[0] || !ts.isStringLiteralLikeNode(node.arguments[0]))
    ) {
      throw new Error(`${file} -> non-literal import()`);
    }
    if (
      ts.isIdentifier(node) ||
      (ts.isStringLiteralLikeNode(node) &&
        ts.isElementAccessExpression(node.parent) &&
        node.parent.argumentExpression === node)
    ) {
      if (node.text === 'require' || node.text === 'WebSocket') {
        throw new Error(`${file} -> ${node.text}`);
      }
      if (node.text === 'Bun') {
        const parent = node.parent;
        const member = ts.isPropertyAccessExpression(parent)
          ? parent.name.text
          : ts.isQualifiedName(parent)
            ? parent.right.text
            : undefined;
        if (
          !member ||
          (!bunGlobals.has(member) && !(testing && testGlobals.has(member)))
        ) {
          throw new Error(`${file} -> ${member ? `Bun.${member}` : 'Bun'}`);
        }
      }
    }
    if (!testing) {
      const port = embeddedPort(node);
      if (port) throw new Error(`${file} -> ${port}`);
    }
    node.forEachChild(visit);
  }
  source.forEachChild(visit);
}

// Prove closure by checking every edge, not only those a bundler retains.
// Every entry and every local edge from production must resolve to another
// checked production module. This covers cycles and disconnected files too.
type CheckStage = 'creation' | 'inspection' | 'release' | 'close';

type CheckProgress = {
  file: string;
  stage: CheckStage;
  completed: number;
  total: number;
  elapsedMs: number;
};

type ProgressSink = (progress: CheckProgress) => void;

const progressClock = {
  now: () => performance.now(),
  schedule(report: () => void, delayMs: number) {
    const timer = setTimeout(report, delayMs);
    return () => clearTimeout(timer);
  },
};

async function checkPackage(
  root: string,
  onProgress?: ProgressSink,
  clock = progressClock,
): Promise<void> {
  const manifest: Record<string, unknown> = await Bun.file(
    join(root, 'package.json'),
  ).json();
  checkDependencies(manifest);
  const files = new Set(
    [...modules.scanSync({ cwd: root, dot: true })].filter(
      (file) => !file.split('/').includes('node_modules'),
    ),
  );

  function checkEdge(from: string, specifier: string): void {
    const testing = testOnly.test(from);
    const edge = `${from} -> ${specifier}`;
    if (/^\.{1,2}\//.test(specifier)) {
      let target: string;
      try {
        const resolved = Bun.resolveSync(specifier, dirname(join(root, from)));
        target = relative(root, realpathSync(resolved));
      } catch {
        // Keep machine-specific resolver paths out of failure diagnostics.
        throw new Error(`unresolved: ${edge}`);
      }
      if (files.has(target) && (testing || target.startsWith('src/'))) return;
    } else if (
      from !== 'package.json' &&
      (builtins.has(specifier) || (testing && testImports.has(specifier)))
    ) {
      return;
    }
    throw new Error(edge);
  }

  function checkEntry(value: unknown): void {
    if (typeof value === 'string') {
      checkEdge('package.json', value);
    } else if (value && typeof value === 'object') {
      Object.values(value).forEach(checkEntry);
    }
  }
  for (const key of [
    'main',
    'exports',
    'imports',
    'types',
    'typesVersions',
    'typings',
    'module',
    'browser',
  ]) {
    checkEntry(manifest[key]);
  }

  let currentFile = files.values().next().value ?? 'package.json';
  let stage: CheckStage = 'creation';
  let completed = 0;
  const startedAt = clock.now();
  let reported = false;
  const cancelProgress = onProgress
    ? clock.schedule(() => {
        if (reported) return;
        reported = true;
        onProgress({
          file: currentFile,
          stage,
          completed,
          total: files.size,
          elapsedMs: Math.round(clock.now() - startedAt),
        });
      }, 4500)
    : undefined;

  try {
    await using api = new API();
    for (const file of files) {
      currentFile = file;
      stage = 'creation';
      {
        await using lease = await api.createSourceFileFromFile(
          join(root, file),
        );
        const source = lease.sourceFile;
        stage = 'inspection';
        checkCode(file, source);
        // TypeScript retains type-only imports, re-exports and import('...').T.
        for (const node of source.imports) {
          if (!ts.isStringLiteralLikeNode(node))
            throw new Error(`${file}: unknown import`);
          if (node.text === 'bun' && isIpcTypeImport(node.parent)) continue;
          checkEdge(file, node.text);
        }
        for (const reference of [
          ...source.referencedFiles,
          ...source.typeReferenceDirectives,
        ]) {
          checkEdge(file, reference.fileName);
        }
        stage = 'release';
      }
      completed++;
    }
    stage = 'close';
  } finally {
    cancelProgress?.();
  }
}

async function checkFixture(
  files: Record<string, string>,
  fields: Record<string, unknown> = {},
  onProgress?: ProgressSink,
  clock = progressClock,
) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'core-boundary-')));
  const root = join(temp, 'core');
  const main = './src/index.ts';
  try {
    const contents = {
      'package.json': JSON.stringify({
        main,
        exports: { '.': main },
        ...fields,
      }),
      'src/index.ts': '',
      ...files,
    };
    for (const [path, text] of Object.entries(contents)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    await checkPackage(root, onProgress, clock);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

describe('core package boundary (INV-015, INV-016)', () => {
  test('keeps the public graph and all production and type modules independent', async () => {
    await checkPackage(core, (progress) => {
      console.warn(
        `[core-boundary] slow path: file=${progress.file} stage=${progress.stage} ` +
          `completed=${progress.completed}/${progress.total} ` +
          `elapsed=${progress.elapsedMs}ms`,
      );
    });
  }, 15_000);

  test('reports the current scan once at 4500ms even if the timer fires again', async () => {
    await withFakeTimers(async () => {
      const reports: CheckProgress[] = [];
      // Start off zero to distinguish elapsed time from the clock reading.
      vi.advanceTimersByTime(100);
      await checkFixture({}, {}, (progress) => reports.push(progress), {
        ...progressClock,
        schedule(report, delayMs) {
          const cancel = progressClock.schedule(report, delayMs);
          vi.advanceTimersByTime(4499);
          expect(reports).toEqual([]);
          vi.advanceTimersByTime(1);
          expect(reports).toHaveLength(1);
          vi.advanceTimersByTime(4500);
          report();
          return cancel;
        },
      });
      expect(reports).toEqual([
        {
          file: 'src/index.ts',
          stage: 'creation',
          completed: 0,
          total: 1,
          elapsedMs: 4500,
        },
      ]);
    });
  });

  test('reports the completed scan while the TypeScript API is closing', async () => {
    await withFakeTimers(async () => {
      const reports: CheckProgress[] = [];
      using closing = spyOn(API.prototype, 'close').mockImplementation(
        function (this: API) {
          closing.mockRestore();
          vi.advanceTimersByTime(4500);
          return this.close();
        },
      );
      await checkFixture({}, {}, (progress) => reports.push(progress));
      expect(reports).toEqual([
        {
          file: 'src/index.ts',
          stage: 'close',
          completed: 1,
          total: 1,
          elapsedMs: 4500,
        },
      ]);
    });
  });

  test.each(['success', 'failure'])(
    'clears the pending progress timer on early %s',
    async (outcome) => {
      await withFakeTimers(async () => {
        using arm = spyOn(globalThis, 'setTimeout');
        using clear = spyOn(globalThis, 'clearTimeout');
        const reports: CheckProgress[] = [];
        const report: ProgressSink = (progress) => reports.push(progress);
        if (outcome === 'success') {
          await checkFixture({}, {}, report);
        } else {
          const error = await rejectionOf(
            checkFixture({ 'src/index.ts': "import 'pg';" }, {}, report),
          );
          expect(error.message).toBe('src/index.ts -> pg');
        }
        vi.advanceTimersByTime(4500);
        expect(reports).toEqual([]);
        const index = arm.mock.calls.findIndex(([, ms]) => ms === 4500);
        expect(index).not.toBe(-1);
        const timer = arm.mock.results[index].value;
        expect(clear.mock.calls.filter(([id]) => id === timer)).toHaveLength(1);
      });
    },
  );

  test('rejects a backend re-export behind a local barrel', async () => {
    const error = await rejectionOf(
      checkFixture({
        'src/index.ts': "export * from './relay';",
        'src/relay.ts':
          "export { SqliteBackend } from '@fokink/mud-storage-sqlite';",
      }),
    );
    expect(error.message).toBe('src/relay.ts -> @fokink/mud-storage-sqlite');
  });

  test('rejects a lazy relative edge into a sibling package', async () => {
    const error = await rejectionOf(
      checkFixture({
        'src/index.ts':
          "export const load = () => import('../../connector-ws');",
        '../connector-ws/index.ts': 'export class WsTransport {}',
      }),
    );
    expect(error.message).toBe('src/index.ts -> ../../connector-ws');
  });

  test('checks a type module not reachable from the public entry', async () => {
    const error = await rejectionOf(
      checkFixture({
        'src/private.d.ts':
          "export type WS = import('@fokink/mud-connector-ws').WsTransport;",
      }),
    );
    expect(error.message).toBe('src/private.d.ts -> @fokink/mud-connector-ws');
  });

  test('rejects a type-only edge to a test double, even via an extensionless directory', async () => {
    const error = await rejectionOf(
      checkFixture({
        'src/index.ts': "export type { Fake } from '../tests/fixtures';",
        'tests/fixtures/index.ts': 'export class Fake {}',
      }),
    );
    expect(error.message).toBe('src/index.ts -> ../tests/fixtures');
  });

  test('rejects a lazy production import of a test helper', async () => {
    const error = await rejectionOf(
      checkFixture({
        'src/index.ts':
          "export const load = () => import('../tests/support/setup.ts');",
        'tests/support/setup.ts': '',
      }),
    );
    expect(error.message).toBe('src/index.ts -> ../tests/support/setup.ts');
  });

  test('checks every public entry including conditional exports', async () => {
    const error = await rejectionOf(
      checkFixture(
        { 'tests/support/fake.ts': '' },
        {
          exports: {
            '.': {
              default: './src/index.ts',
              types: './tests/support/fake.ts',
            },
          },
        },
      ),
    );
    expect(error.message).toBe('package.json -> ./tests/support/fake.ts');
  });

  test.each([
    ["import '@fokink/mud-connector-ws';", '@fokink/mud-connector-ws'],
    [
      "import { TelnetTransport } from '@fokink/mud-connector-telnet';",
      '@fokink/mud-connector-telnet',
    ],
    ["import '@fokink/mud-test-support';", '@fokink/mud-test-support'],
    ["import type { Driver } from 'pg';", 'pg'],
    ["export * from 'node:sqlite';", 'node:sqlite'],
    ["import { createServer } from 'node:net';", 'node:net'],
    [
      "void import('@fokink/mud-storage-postgres');",
      '@fokink/mud-storage-postgres',
    ],
    ['void import(`bun:sqlite`);', 'bun:sqlite'],
    ["const path = 'ws'; void import(path);", 'non-literal import()'],
    ["void require('pg');", 'require'],
    ["void import.meta.require?.('ws');", 'require'],
    ["void import.meta['require']('ws');", 'require'],
  ])('rejects %s', async (source, reason) => {
    const error = await rejectionOf(checkFixture({ 'src/index.ts': source }));
    expect(error.message).toBe(`src/index.ts -> ${reason}`);
  });

  test.each([
    ["import { SQL as Driver } from 'bun';", 'bun'],
    ["export { serve } from 'bun';", 'bun'],
    ['Bun.serve({});', 'Bun.serve'],
    ['Bun.listen({});', 'Bun.listen'],
    ['new Bun.SQL();', 'Bun.SQL'],
    ['const { listen } = Bun;', 'Bun'],
    ['new WebSocket(url);', 'WebSocket'],
    ["globalThis['Bun'].serve({});", 'Bun'],
    [
      'class Local implements Transport { async start() {} async stop() {} }',
      'Transport',
    ],
    [
      'export const adapter = { async start(handlers) {}, async stop() {} };',
      'Transport',
    ],
    [
      'class Local { capabilities() {} transaction() {} close() {} }',
      'StorageBackend',
    ],
    [
      'export const driver = { capabilities, transaction, close };',
      'StorageBackend',
    ],
  ])('detects an embedded adapter: %s', async (source, reason) => {
    const error = await rejectionOf(checkFixture({ 'src/local.ts': source }));
    expect(error.message).toBe(`src/local.ts -> ${reason}`);
  });

  test('allows local cycles, test doubles, IPC and inert text', async () => {
    await checkFixture({
      'src/index.ts': `import type { Subprocess } from 'bun';
        export const load = () => import('./relay');
        // void import('bun:sqlite');
        export const message = "require('ws')";`,
      'src/relay.ts': "export * from './index.ts';",
      'tests/example.test.ts': `import 'bun:test';
        import '../src/index.ts';
        import './fixtures/fake.ts';`,
      'tests/fixtures/fake.ts': `import '@fokink/mud-test-support';
        export const fake = { async start() {}, async stop() {} };`,
    });
  });

  test.each([
    ['dependencies', { '@fokink/mud-connector-ws': 'workspace:*' }],
    ['devDependencies', { '@fokink/mud-connector-telnet': 'workspace:*' }],
    ['optionalDependencies', { '@fokink/mud-storage-sqlite': 'workspace:*' }],
    ['peerDependencies', { pg: '*' }],
    ['devDependencies', { '@fokink/mud-test-support': 'npm:ws' }],
    ['bundledDependencies', ['@fokink/mud-storage-postgres']],
  ] as const)('rejects adapters declared in %s: %j', async (field, value) => {
    const error = await rejectionOf(checkFixture({}, { [field]: value }));
    expect(error.message).toContain(`package.json: unexpected ${field}`);
  });
});
