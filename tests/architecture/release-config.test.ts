import { expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dir, '../..');
const minimumBun = '1.4.5';

// Canonical source: the public dependency order in docs/RELEASING.md. Keep it
// literal here so every release surface is checked against one contract instead
// of silently becoming canonical itself.
const publicPackages = [
  { name: '@fokink/mud-core', directory: 'core' },
  { name: '@fokink/mud-connector-ws', directory: 'connector-ws' },
  { name: '@fokink/mud-storage-sqlite', directory: 'storage-sqlite' },
  { name: '@fokink/mud-storage-postgres', directory: 'storage-postgres' },
] as const;

const bumpAliases = [
  ['core', 'mud-core', '@fokink/mud-core'],
  ['connector-ws', 'mud-connector-ws', '@fokink/mud-connector-ws'],
  ['storage-sqlite', 'mud-storage-sqlite', '@fokink/mud-storage-sqlite'],
  ['storage-postgres', 'mud-storage-postgres', '@fokink/mud-storage-postgres'],
] as const;

type ReleasePackage = (typeof publicPackages)[number];
type PackageMapping = { name: string; directory: string };
type BumpMapping = {
  labels: string[];
  directory: string;
  name: string;
};
type ScriptRun = {
  exitCode: number | null;
  stderr: string;
  bunInvoked: boolean;
};

const canonicalNames = publicPackages.map(({ name }) => name);
const canonicalDirectories = publicPackages.map(({ directory }) => directory);
const canonicalMappings: PackageMapping[] = publicPackages.map(
  ({ name, directory }) => ({ name, directory }),
);
const canonicalBumpMappings: BumpMapping[] = publicPackages.map(
  ({ name, directory }, index) => ({
    labels: [...bumpAliases[index]],
    directory,
    name,
  }),
);

async function readText(path: string): Promise<string> {
  return Bun.file(join(root, path)).text();
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  const record: Record<string, unknown> = {};
  for (const [key, property] of Object.entries(value)) record[key] = property;
  return record;
}

async function readManifest(
  packageInfo: ReleasePackage,
): Promise<Record<string, unknown>> {
  const value: unknown = await Bun.file(
    join(root, 'packages', packageInfo.directory, 'package.json'),
  ).json();
  return asRecord(value, `${packageInfo.name} package.json`);
}

function parseShellCase(
  source: string,
  variable: string,
  requireNameAssignment = true,
): BumpMapping[] {
  const caseMatches = [
    ...source.matchAll(
      new RegExp(`^[ \\t]*case[ \\t]+([^ \\t]+)[ \\t]+in[ \\t]*$`, 'gm'),
    ),
  ];
  if (caseMatches.length !== 1) {
    throw new Error(`expected one ${variable} case, got ${caseMatches.length}`);
  }
  if (caseMatches[0][1] !== variable) {
    throw new Error(`unsupported case variable ${caseMatches[0][1]}`);
  }
  const start = caseMatches[0].index + caseMatches[0][0].length;
  const end = source.indexOf('esac', start);
  if (end === -1 || /\besac\b/g.test(source.slice(end + 4))) {
    throw new Error('malformed shell case terminator');
  }
  const body = source.slice(start, end);
  const parts = body.split(';;');
  if (parts.length < 2 || parts.at(-1)?.trim() !== '') {
    throw new Error('unterminated shell case branch');
  }
  const mappings: BumpMapping[] = [];
  let defaultBranches = 0;
  for (const part of parts.slice(0, -1)) {
    const arm = /^[ \t\r\n]*([^)\r\n]+?)\)[ \t]*(?:\r?\n)?([\s\S]*)$/.exec(
      part,
    );
    if (!arm) throw new Error('unparsed shell case branch');
    const labels = arm[1].split('|').map((label) => label.trim());
    if (labels.length === 1 && labels[0] === '*') {
      defaultBranches++;
      continue;
    }
    if (labels.some((label) => label === '*' || label.includes('$'))) {
      throw new Error('unsupported non-literal shell case label');
    }
    const directoryMatches = [
      ...arm[2].matchAll(/(?:^|[;\n])[ \t]*package_dir=([A-Za-z0-9_-]+)/g),
    ];
    const nameMatches = [
      ...arm[2].matchAll(/(?:^|[;\n])[ \t]*package_name=(@[A-Za-z0-9_./-]+)/g),
    ];
    if (
      directoryMatches.length !== 1 ||
      (requireNameAssignment && nameMatches.length !== 1) ||
      (!requireNameAssignment && labels.length !== 1)
    ) {
      throw new Error(
        'each non-default branch must assign one package mapping',
      );
    }
    mappings.push({
      labels,
      directory: directoryMatches[0][1],
      name: requireNameAssignment ? nameMatches[0][1] : labels[0],
    });
  }
  if (defaultBranches !== 1)
    throw new Error('expected one default shell branch');
  return mappings;
}

function validateWorkflow(source: string): void {
  const steps = ['Verify release tag and commit', 'Publish package to npm'];
  for (const stepName of steps) {
    const marker = `- name: ${stepName}`;
    const start = source.indexOf(marker);
    if (start === -1) throw new Error(`missing workflow step ${stepName}`);
    const nextStep = source.indexOf('\n      - name:', start + marker.length);
    const step = source.slice(
      start,
      nextStep === -1 ? source.length : nextStep,
    );
    const mappings = parseShellCase(step, '"$package_name"', false);
    const actual = mappings.map(({ name, directory }) => ({ name, directory }));
    if (JSON.stringify(actual) !== JSON.stringify(canonicalMappings)) {
      throw new Error(`workflow mapping mismatch in ${stepName}`);
    }
  }
}

function validateBumpVersion(source: string): void {
  const functionStart = source.indexOf('resolve_package()');
  const functionEnd = source.indexOf('\n}\n', functionStart);
  if (functionStart === -1 || functionEnd === -1) {
    throw new Error('missing resolve_package function');
  }
  const mappings = parseShellCase(
    source.slice(functionStart, functionEnd),
    '"$1"',
  );
  if (JSON.stringify(mappings) !== JSON.stringify(canonicalBumpMappings)) {
    throw new Error('bump-version allowlist mapping mismatch');
  }
  const loops = [
    ...source.matchAll(/for[ \t]+package_dir[ \t]+in[ \t]+([^;]+);[ \t]*do/g),
  ];
  if (loops.length !== 1) {
    throw new Error(`expected one package output loop, got ${loops.length}`);
  }
  const outputOrder = loops[0][1].match(/[A-Za-z0-9][A-Za-z0-9_-]*/g) ?? [];
  if (JSON.stringify(outputOrder) !== JSON.stringify(canonicalDirectories)) {
    throw new Error('bump-version output order mismatch');
  }
}

function extractSection(
  source: string,
  heading: string,
  nextHeading: string,
): string {
  const start = source.indexOf(heading);
  const end = source.indexOf(nextHeading, start + heading.length);
  if (start === -1 || end === -1)
    throw new Error(`missing document section ${heading}`);
  return source.slice(start, end);
}

function extractCodeFences(source: string): string[] {
  return [...source.matchAll(/```(?:sh|shell)?\s*([\s\S]*?)```/g)].map(
    ([, body]) => body,
  );
}

function parseDirectoryList(list: string): string[] {
  return list.match(/[A-Za-z0-9][A-Za-z0-9_-]*/g) ?? [];
}

function validateReleasing(source: string): void {
  const opening = /发布顺序为\s+(.+?)，/.exec(source);
  if (!opening) throw new Error('missing documented package order');
  const openingNames = [...opening[1].matchAll(/`([^`]+)`/g)].map(
    ([, name]) => name,
  );
  if (JSON.stringify(openingNames) !== JSON.stringify(canonicalNames)) {
    throw new Error('documented package order mismatch');
  }

  const bootstrap = extractSection(
    source,
    '## 首次发布（bootstrap）',
    '## 每次发版',
  );
  const bootstrapFences = extractCodeFences(bootstrap);
  const bootstrapLoops: RegExpMatchArray[] = [];
  for (const fence of bootstrapFences) {
    bootstrapLoops.push(
      ...fence.matchAll(/for[ \t]+pkg[ \t]+in[ \t]+([^;]+);[ \t]*do/g),
    );
  }
  if (bootstrapLoops.length !== 1) {
    throw new Error(
      `expected one bootstrap package loop, got ${bootstrapLoops.length}`,
    );
  }
  if (
    JSON.stringify(parseDirectoryList(bootstrapLoops[0][1])) !==
    JSON.stringify(canonicalDirectories)
  ) {
    throw new Error('bootstrap package order mismatch');
  }

  const release = extractSection(source, '## 每次发版', '## 发布验证');
  const tagSentences = [
    ...release.matchAll(/多包发版时只为实际更新的包打 tag[^。]*。/g),
  ];
  if (tagSentences.length !== 1) {
    throw new Error(
      `expected one tag order sentence, got ${tagSentences.length}`,
    );
  }
  const tagOrder = /按\s+(.+?)\s+的依赖顺序/.exec(tagSentences[0][0]);
  if (!tagOrder) throw new Error('missing tag dependency order list');
  const tagItems = [...tagOrder[1].matchAll(/`([^`]+)`/g)].map(
    ([, item]) => item,
  );
  if (JSON.stringify(tagItems) !== JSON.stringify(canonicalDirectories)) {
    throw new Error('tag dependency order mismatch');
  }
}

function extractBunMinimums(source: string): string[] {
  return [
    ...source.matchAll(
      /\bBun\s*>=\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?![0-9A-Za-z.-])/gi,
    ),
  ].map(([, version]) => version);
}

function validateMinimumBun(sourceByLabel: Record<string, string>): void {
  for (const [label, source] of Object.entries(sourceByLabel)) {
    const versions = extractBunMinimums(source);
    if (versions.length !== 1 || versions[0] !== minimumBun) {
      throw new Error(
        `${label} has inconsistent Bun minimum: ${versions.join(', ')}`,
      );
    }
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function runBumpInIsolation(script: string, breakMktemp = false): ScriptRun {
  const temp = mkdtempSync(join(tmpdir(), 'release-config-bump-'));
  const scripts = join(temp, 'scripts');
  const packages = join(temp, 'packages', 'test-support');
  const bin = join(temp, 'bin');
  const marker = join(temp, 'bun-invoked');
  mkdirSync(scripts, { recursive: true });
  mkdirSync(packages, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(scripts, 'bump-version.sh'), script, { mode: 0o755 });
  writeFileSync(
    join(packages, 'package.json'),
    '{"name":"@fokink/mud-test-support","version":"0.1.0"}\n',
  );
  const bunStub = join(bin, 'bun');
  writeFileSync(
    bunStub,
    `#!/bin/sh\nprintf 'invoked\\n' > ${shellQuote(marker)}\nexit 99\n`,
    { mode: 0o755 },
  );
  if (breakMktemp) {
    writeFileSync(join(bin, 'mktemp'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  }
  chmodSync(join(scripts, 'bump-version.sh'), 0o755);
  const path = `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`;
  try {
    const result = Bun.spawnSync({
      cmd: [
        'sh',
        join(scripts, 'bump-version.sh'),
        '@fokink/mud-test-support',
        'patch',
      ],
      cwd: temp,
      env: { PATH: path, TMPDIR: temp },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return {
      exitCode: result.exitCode,
      stderr: result.stderr ? new TextDecoder().decode(result.stderr) : '',
      bunInvoked: existsSync(marker),
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function assertPrivateRejection(run: ScriptRun): void {
  expect(run.exitCode).toBe(2);
  expect(run.stderr).toContain('Unknown or non-public package');
  expect(run.bunInvoked).toBe(false);
}

test('keeps the workflow package whitelist and mappings canonical', async () => {
  const workflow = await readText('.github/workflows/publish.yml');
  validateWorkflow(workflow);
});

test('rejects workflow mutations that lose, mismatch, or hide a branch', async () => {
  const workflow = await readText('.github/workflows/publish.yml');
  const secondCase = 'Publish package to npm';
  const secondStart = workflow.indexOf(`- name: ${secondCase}`);
  const caseStart = workflow.indexOf('case "$package_name" in', secondStart);
  const caseEnd = workflow.indexOf('esac', caseStart) + 'esac'.length;
  const withoutSecondCase =
    workflow.slice(0, caseStart) + workflow.slice(caseEnd);
  expect(() => validateWorkflow(withoutSecondCase)).toThrow();

  const mismatched = workflow.replace(
    '@fokink/mud-storage-postgres) package_dir=storage-postgres',
    '@fokink/mud-storage-postgres) package_dir=storage-sqlite',
  );
  expect(() => validateWorkflow(mismatched)).toThrow();

  const multilineMismatch = workflow.replace(
    '@fokink/mud-storage-postgres) package_dir=storage-postgres',
    '@fokink/mud-storage-postgres)\n              package_dir=storage-sqlite',
  );
  expect(() => validateWorkflow(multilineMismatch)).toThrow();

  const unsupportedVariable = workflow.replace(
    'case "$package_name" in',
    'case "${package_name}" in',
  );
  expect(() => validateWorkflow(unsupportedVariable)).toThrow();
});

test('keeps bump-version labels, mappings, and output order canonical', async () => {
  const script = await readText('scripts/bump-version.sh');
  validateBumpVersion(script);
});

test('rejects bump-version mapping and alias mutations', async () => {
  const script = await readText('scripts/bump-version.sh');
  const wrongDirectory = script.replace(
    'package_dir=storage-postgres',
    'package_dir=storage-sqlite',
  );
  expect(() => validateBumpVersion(wrongDirectory)).toThrow();

  const privateAlias = script.replace(
    'storage-postgres|mud-storage-postgres|@fokink/mud-storage-postgres)',
    'storage-postgres|mud-storage-postgres|mud-test-support|@fokink/mud-storage-postgres)',
  );
  expect(() => validateBumpVersion(privateAlias)).toThrow();
});

test('keeps documented release order canonical', async () => {
  const releasing = await readText('docs/RELEASING.md');
  validateReleasing(releasing);
});

test('rejects documented order mutations without pre-filtering unknown items', async () => {
  const releasing = await readText('docs/RELEASING.md');
  const bootstrap = extractSection(
    releasing,
    '## 首次发布（bootstrap）',
    '## 每次发版',
  );
  const loop = /[ \t]*for[ \t]+pkg[ \t]+in[^\n]+\n/.exec(bootstrap);
  expect(loop).not.toBeNull();
  const withoutBootstrapLoop = releasing.replace(loop?.[0] ?? '', '');
  expect(() => validateReleasing(withoutBootstrapLoop)).toThrow();

  const withPrivateTag = releasing.replace(
    '多包发版时只为实际更新的包打 tag，并按 `core`、`connector-ws`、`storage-sqlite`、`storage-postgres`',
    '多包发版时只为实际更新的包打 tag，并按 `core`、`connector-ws`、`storage-sqlite`、`mud-test-support`、`storage-postgres`',
  );
  expect(() => validateReleasing(withPrivateTag)).toThrow();
});

test('keeps package metadata and documentation on the same minimum Bun version', async () => {
  const releasing = await readText('docs/RELEASING.md');
  const sources: Record<string, string> = { 'docs/RELEASING.md': releasing };
  for (const packageInfo of publicPackages) {
    const manifest = await readManifest(packageInfo);
    const engines = asRecord(
      manifest.engines,
      `${packageInfo.name} package.json engines`,
    );
    expect(manifest.name).toBe(packageInfo.name);
    expect(engines.bun).toBe(`>=${minimumBun}`);
    sources[`${packageInfo.name} README.md`] = await readText(
      join('packages', packageInfo.directory, 'README.md'),
    );
  }
  validateMinimumBun(sources);
});

test('rejects prerelease and conflicting Bun minimum mutations', async () => {
  const releasing = await readText('docs/RELEASING.md');
  const prerelease = releasing.replace('Bun >= 1.4.5', 'Bun >= 1.4.5-beta.1');
  expect(() => validateMinimumBun({ releasing: prerelease })).toThrow();

  const conflicting = releasing.replace(
    'Bun >= 1.4.5',
    'Bun >= 1.4.5\n另一个入口仅支持 Bun >= 1.4.6',
  );
  expect(() => validateMinimumBun({ releasing: conflicting })).toThrow();
});

test('rejects private packages in an isolated bump-version run', async () => {
  const script = await readText('scripts/bump-version.sh');
  assertPrivateRejection(runBumpInIsolation(script));
});

test('does not treat environment failures as private-package rejection', async () => {
  const script = await readText('scripts/bump-version.sh');
  const brokenEnvironment = runBumpInIsolation(script, true);
  expect(() => assertPrivateRejection(brokenEnvironment)).toThrow();
  expect(brokenEnvironment.exitCode).not.toBe(2);
});
