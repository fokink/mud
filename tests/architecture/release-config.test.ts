import { expect, test } from 'bun:test';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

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
  stdout: string;
  stderr: string;
  bunCalls: string;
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
  variable: '"$package_name"' | '"$1"',
): BumpMapping[] {
  const block =
    /^[ \t]*case[ \t]+(\S+)[ \t]+in[ \t]*\r?\n([\s\S]*?)^[ \t]*esac[ \t]*$/m.exec(
      source,
    );
  if (
    block?.[1] !== variable ||
    source.match(/\bcase\b/g)?.length !== 1 ||
    source.match(/\besac\b/g)?.length !== 1
  ) {
    throw new Error(`expected exactly one complete case for ${variable}`);
  }

  // Consume one whole arm at a time, including its terminator. Never skip
  // unknown commands, directory suffixes or Bash fall-through operators.
  const isBump = variable === '"$1"';
  const branch = isBump
    ? /^([\w@/| -]+)\)\s*package_dir=([\w-]+)[ \t]*(?:;|\r?\n)\s*package_name=(@[\w/-]+)\s*;;(?!&)/
    : /^(@[\w/-]+)\)\s*package_dir=([\w-]+)\s*;;(?!&)/;
  let remaining = block[2].trim();
  const mappings: BumpMapping[] = [];
  while (!remaining.startsWith('*)')) {
    const arm = branch.exec(remaining);
    if (!arm)
      throw new Error(
        `invalid ${variable} branch: ${remaining.split('\n')[0]}`,
      );
    mappings.push({
      labels: arm[1].split('|').map((label) => label.trim()),
      directory: arm[2],
      name: arm[3] ?? arm[1],
    });
    remaining = remaining.slice(arm[0].length).trimStart();
  }
  const fallback =
    /^\*\)\s*echo[ \t]+"[^"\r\n]+"[ \t]+>&2[ \t]*\r?\n\s*exit[ \t]+([12])\s*;;$/.exec(
      remaining,
    );
  if (fallback?.[1] !== (isBump ? '2' : '1')) {
    throw new Error('expected a final rejecting default branch');
  }
  return mappings;
}

const canonicalLatest = [
  { name: '@fokink/mud-core', makeLatest: 'true' },
  { name: '@fokink/mud-connector-ws', makeLatest: 'false' },
  { name: '@fokink/mud-storage-sqlite', makeLatest: 'false' },
  { name: '@fokink/mud-storage-postgres', makeLatest: 'false' },
] as const;

type LatestMapping = (typeof canonicalLatest)[number];

function extractReleaseScript(source: string): string {
  const workflow = asRecord(Bun.YAML.parse(source), 'workflow');
  const jobs = asRecord(workflow.jobs, 'jobs');
  const release = asRecord(jobs.release, 'release');
  const permissions = asRecord(release.permissions, 'release permissions');
  if (permissions.contents !== 'write') {
    throw new Error('release job must retain contents: write');
  }
  if (!Array.isArray(release.steps)) throw new Error('missing release steps');
  const steps = release.steps.map((step) => asRecord(step, 'release step'));
  const createStep = steps.filter(
    (step) => step.name === 'Create GitHub Release',
  );
  if (createStep.length !== 1 || typeof createStep[0].run !== 'string') {
    throw new Error('expected one release creation script');
  }
  return createStep[0].run;
}

function validateReleaseLatestPolicy(source: string): void {
  const script = extractReleaseScript(source);
  const caseStart = script.indexOf('case "$package_name" in');
  const caseEnd = script.indexOf('\nesac', caseStart);
  if (caseStart === -1 || caseEnd === -1) {
    throw new Error('missing release Latest package case');
  }
  const caseBody = script.slice(
    caseStart + 'case "$package_name" in'.length,
    caseEnd,
  );
  const mappings: LatestMapping[] = [];
  for (const arm of caseBody.matchAll(
    /^\s*([@\w/-]+(?:\|[@\w/-]+)*)\)\s+make_latest=(true|false)\s*;;/gm,
  )) {
    for (const name of arm[1].split('|')) {
      mappings.push({ name, makeLatest: arm[2] } as LatestMapping);
    }
  }
  if (JSON.stringify(mappings) !== JSON.stringify(canonicalLatest)) {
    throw new Error('release Latest package mapping mismatch');
  }

  if (
    !script.includes(
      'gh release create "$GITHUB_REF_NAME" --generate-notes --verify-tag --latest="$make_latest"',
    )
  ) {
    throw new Error(
      'release creation must retain generated notes, tag verification, and explicit Latest',
    );
  }
  const patch =
    'gh api --method PATCH "repos/{owner}/{repo}/releases/$release_id"';
  const patchIndex = script.indexOf(patch);
  const makeLatestIndex = script.indexOf('-f "make_latest=$make_latest"');
  if (patchIndex === -1 || makeLatestIndex < patchIndex) {
    throw new Error('existing releases must be PATCHed with make_latest');
  }
  if (!script.includes('[[ $protocol != HTTP/* || $code != 200 ]]')) {
    throw new Error('existing release probe must require HTTP 200');
  }
  if (!script.includes('[[ $protocol != HTTP/* || $code != 404 ]]')) {
    throw new Error('only an explicit 404 may enter release creation');
  }
}

function validateLatestDocumentation(source: string): void {
  const bootstrap = extractSection(
    source,
    '## 首次发布（bootstrap）',
    '## 每次发版',
  );
  if (
    !bootstrap.includes(
      '`@fokink/mud-core`：`gh release create "<tag>" --generate-notes --verify-tag --latest=true`',
    ) ||
    !bootstrap.includes(
      '其他公开包：`gh release create "<tag>" --generate-notes --verify-tag --latest=false`',
    )
  ) {
    throw new Error('manual release examples must set Latest by package');
  }
  const latest = extractSection(
    source,
    '### GitHub Release 的 Latest 约定',
    '### 手动运行工作流',
  );
  for (const phrase of [
    '`@fokink/mud-core@*` 对应的 GitHub Release 显式设为 Latest',
    '`make_latest=true`',
    '`@fokink/mud-connector-ws@*`、`@fokink/mud-storage-sqlite@*` 和 `@fokink/mud-storage-postgres@*` 显式设为非 Latest',
    '`make_latest=false`',
    '重跑或手动补建不会直接跳过，而是通过 PATCH 同步',
    '只有 tag 所指提交的 `publish.yml` 包含这套 Latest 逻辑时，该约定才会生效',
    '不会追溯旧 Release 或旧 tag',
    '旧版工作流创建的 Release 不会被自动修正',
  ]) {
    if (!latest.includes(phrase)) {
      throw new Error(`missing Latest documentation: ${phrase}`);
    }
  }
}

function validateWorkflow(source: string): void {
  const workflow = asRecord(Bun.YAML.parse(source), 'workflow');
  const jobs = asRecord(workflow.jobs, 'jobs');
  const publish = asRecord(jobs.publish, 'publish');
  if (!Array.isArray(publish.steps)) throw new Error('missing publish steps');
  const steps = publish.steps.map((step) => asRecord(step, 'publish step'));
  for (const stepName of [
    'Verify release tag and commit',
    'Publish package to npm',
  ]) {
    const matches = steps.filter((step) => step.name === stepName);
    if (matches.length !== 1 || typeof matches[0].run !== 'string') {
      throw new Error(`expected one workflow script for ${stepName}`);
    }
    const mappings = parseShellCase(matches[0].run, '"$package_name"');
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

const tagOrderSentence = /多包发版时只为实际更新的包打\s+tag[^。]*。/g;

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
  const tagSentences = [...release.matchAll(tagOrderSentence)];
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

const privateBump = ['@fokink/mud-test-support', 'patch'];

function runBumpInIsolation(
  script: string,
  args: string[],
  breakMktemp = false,
): ScriptRun {
  // PATH cannot escape a colon. Use a single absolute component and never
  // fall through to a real bun, even if the stub is missing or not executable.
  const base = resolve(tmpdir());
  const temp = mkdtempSync(
    join(base.includes(':') ? '/tmp' : base, 'release-config-bump-'),
  );
  try {
    const bin = join(temp, 'bin');
    mkdirSync(bin);
    for (const tool of [
      'sh',
      'dirname',
      'mktemp',
      'grep',
      'jq',
      'mv',
      'awk',
      'rm',
    ]) {
      if (tool === 'mktemp' && breakMktemp) {
        writeFileSync(join(bin, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        continue;
      }
      const path = Bun.which(tool);
      if (!path) throw new Error(`bump-version requires ${tool}`);
      symlinkSync(path, join(bin, tool));
    }
    const calls = join(temp, 'bun-calls');
    writeFileSync(calls, '');
    writeFileSync(
      join(bin, 'bun'),
      '#!/bin/sh\nprintf "%s\\n" "$*" >> "$BUN_CALLS"\n',
      { mode: 0o755 },
    );
    mkdirSync(join(temp, 'scripts'));
    const entry = join(temp, 'scripts', 'bump-version.sh');
    writeFileSync(entry, script);
    for (const directory of [...canonicalDirectories, 'test-support']) {
      const packageDir = join('packages', directory);
      mkdirSync(join(temp, packageDir), { recursive: true });
      const manifest = join(packageDir, 'package.json');
      copyFileSync(join(root, manifest), join(temp, manifest));
    }
    const result = Bun.spawnSync({
      cmd: [join(bin, 'sh'), entry, ...args],
      cwd: temp,
      env: { PATH: bin, TMPDIR: temp, BUN_CALLS: calls },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      bunCalls: readFileSync(calls, 'utf8'),
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

type ReleaseFixture = {
  response: string;
  error?: string;
  probeStatus?: number;
  patchStatus?: number;
};

async function runReleaseInIsolation(tag: string, fixture: ReleaseFixture) {
  const script = extractReleaseScript(
    await readText('.github/workflows/publish.yml'),
  );
  const base = resolve(tmpdir());
  const temp = mkdtempSync(
    join(base.includes(':') ? '/tmp' : base, 'release-config-release-'),
  );
  try {
    const bin = join(temp, 'bin');
    mkdirSync(bin);
    for (const tool of ['bash', 'awk', 'jq', 'mktemp', 'rm', 'cat']) {
      const path = Bun.which(tool);
      if (!path) throw new Error(`release workflow requires ${tool}`);
      symlinkSync(path, join(bin, tool));
    }
    const calls = join(temp, 'gh-calls');
    writeFileSync(calls, '');
    writeFileSync(
      join(bin, 'gh'),
      `#!/bin/sh
set -eu
# Keep argv boundaries: "$*" would hide merged flags and empty arguments.
jq -cn --args '$ARGS.positional' -- "$@" >> "$GH_CALLS"
case "$1 $2" in
  'api --include')
    printf '%s' "$GET_RESPONSE"
    printf '%s' "$GET_ERROR" >&2
    exit "$GET_STATUS" ;;
  'api --method')
    if [ "$PATCH_STATUS" != 0 ]; then
      printf '%s\\n' 'gh fixture PATCH error' >&2
    fi
    exit "$PATCH_STATUS" ;;
  'release create') exit 0 ;;
  *) exit 99 ;;
esac
`,
      { mode: 0o755 },
    );
    const entry = join(temp, 'release.sh');
    writeFileSync(entry, script);
    const result = Bun.spawnSync({
      cmd: [join(bin, 'bash'), entry],
      cwd: temp,
      env: {
        PATH: bin,
        TMPDIR: temp,
        GITHUB_REF_NAME: tag,
        GH_TOKEN: 'fixture-token',
        GH_REPO: 'fokink/mud',
        GH_CALLS: calls,
        GET_RESPONSE: fixture.response,
        GET_ERROR: fixture.error ?? '',
        GET_STATUS: String(fixture.probeStatus ?? 0),
        PATCH_STATUS: String(fixture.patchStatus ?? 0),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      ghCalls: readFileSync(calls, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line): unknown => JSON.parse(line)),
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function getReleaseCall(tag: string): string[] {
  return [
    'api',
    '--include',
    `repos/{owner}/{repo}/releases/tags/${encodeURIComponent(tag)}`,
  ];
}

function patchReleaseCall(id: number, makeLatest: string): string[] {
  return [
    'api',
    '--method',
    'PATCH',
    `repos/{owner}/{repo}/releases/${id}`,
    '-f',
    `make_latest=${makeLatest}`,
  ];
}

function assertPrivateRejection(run: ScriptRun): void {
  expect(run.bunCalls).toBe('');
  expect(run.exitCode).toBe(2);
  expect(run.stderr).toContain('Unknown or non-public package');
}

test('keeps the workflow package whitelist and mappings canonical', async () => {
  const workflow = await readText('.github/workflows/publish.yml');
  validateWorkflow(workflow);
});

test('keeps GitHub Release Latest policy and idempotent updates canonical', async () => {
  const workflow = await readText('.github/workflows/publish.yml');
  validateReleaseLatestPolicy(workflow);
  const releasing = await readText('docs/RELEASING.md');
  validateLatestDocumentation(releasing);
});

const coreTag = '@fokink/mud-core@0.2.0';

for (const [index, { name, makeLatest }] of canonicalLatest.entries()) {
  const tag = `${name}@0.2.0`;
  test(`synchronizes existing and creates missing releases in an offline fixture: ${name}`, async () => {
    const id = 42 + index;
    const existing = await runReleaseInIsolation(tag, {
      response: `HTTP/2 200 OK\r\nContent-Type: application/json\r\n\r\n{"id":${id}}\n`,
    });
    expect(existing.exitCode, existing.stderr).toBe(0);
    expect(existing.ghCalls).toEqual([
      getReleaseCall(tag),
      patchReleaseCall(id, makeLatest),
    ]);

    const missing = await runReleaseInIsolation(tag, {
      response: 'HTTP/2 404 Not Found\n\n{"message":"Not Found"}\n',
      probeStatus: 1,
    });
    expect(missing.exitCode, missing.stderr).toBe(0);
    expect(missing.ghCalls).toEqual([
      getReleaseCall(tag),
      [
        'release',
        'create',
        tag,
        '--generate-notes',
        '--verify-tag',
        `--latest=${makeLatest}`,
      ],
    ]);
  });
}

test('preserves non-404 GET failures without updating or creating a release', async () => {
  const response =
    'HTTP/2 500 Internal Server Error\n\n{"message":"GET failed"}\n';
  const error = 'gh fixture GET error\n';
  const run = await runReleaseInIsolation(coreTag, {
    response,
    error,
    probeStatus: 7,
  });
  expect(run).toEqual({
    exitCode: 7,
    stdout: response,
    stderr: error,
    ghCalls: [getReleaseCall(coreTag)],
  });
});

test('propagates PATCH failures without falling back to release creation', async () => {
  const run = await runReleaseInIsolation(coreTag, {
    response: 'HTTP/2 200 OK\n\n{"id":99}\n',
    patchStatus: 9,
  });
  expect(run).toEqual({
    exitCode: 9,
    stdout: '',
    stderr: 'gh fixture PATCH error\n',
    ghCalls: [getReleaseCall(coreTag), patchReleaseCall(99, 'true')],
  });
});

test.each([
  ['201 Created', '{"id":42}\n'],
  ['204 No Content', ''],
])('rejects HTTP %s even when gh GET succeeds', async (status, body) => {
  const response = `HTTP/2 ${status}\n\n${body}`;
  const error = 'gh fixture GET warning\n';
  const run = await runReleaseInIsolation(coreTag, { response, error });
  expect(run).toEqual({
    exitCode: 1,
    stdout: response,
    stderr: error,
    ghCalls: [getReleaseCall(coreTag)],
  });
});

test.each([
  '@fokink/mud-test-support@0.2.0',
  '@fokink/mud-core-extra@0.2.0',
  '@fokink/mud-core',
])('rejects tag %s before calling gh', async (tag) => {
  const run = await runReleaseInIsolation(tag, { response: '' });
  expect(run).toEqual({
    exitCode: 1,
    stdout: '',
    stderr: `Tag ${tag} does not name a public package\n`,
    ghCalls: [],
  });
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
  const duplicateCase =
    workflow.slice(0, caseEnd) + '\n          ' + workflow.slice(caseStart);
  expect(() => validateWorkflow(duplicateCase)).toThrow(
    'exactly one complete case',
  );

  for (const replacement of [
    'package_dir=storage-postgres.old ;;',
    'package_dir=storage-postgres; echo unexpected ;;',
    'package_dir=storage-postgres ;&\n            @fokink/mud-test-support) package_dir="test-support" ;;',
    'package_dir=storage-postgres ;;&',
  ]) {
    const changed = workflow
      .slice(secondStart)
      .replace(/package_dir=storage-postgres\s*;;/, replacement);
    expect(() =>
      validateWorkflow(workflow.slice(0, secondStart) + changed),
    ).toThrow('invalid "$package_name" branch');
  }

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

test('suggests exactly one tag and push per package in dependency order for reversed input', async () => {
  const script = await readText('scripts/bump-version.sh');
  const targets = publicPackages.map(({ name }, index) => ({
    name,
    version: `1.0.${index}`,
  }));
  const requested = targets.toReversed();
  const args = requested.flatMap(({ name, version }) => [name, version]);
  const run = runBumpInIsolation(script, args);
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.bunCalls).toBe('install\n');

  // The commit lists the requested changes; only the git commands are sorted.
  const commit = requested
    .map(({ name, version }) => `${name}@${version}`)
    .join(', ');
  const commands = targets.flatMap(({ name, version }) => [
    `git tag ${name}@${version}`,
    `git push origin ${name}@${version}`,
  ]);
  const suggestions = run.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^(?:git\b|Suggested commit:)/.test(line));
  expect(suggestions).toEqual([
    `Suggested commit: chore(release): ${commit}`,
    ...commands,
  ]);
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

  const withPrivateTag = releasing.replaceAll(tagOrderSentence, (sentence) =>
    sentence.replace('`core`', '`core`、`mud-test-support`'),
  );
  expect(() => validateReleasing(withPrivateTag)).toThrow(
    'tag dependency order mismatch',
  );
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
  const minimum = /\bBun\s*>=\s*\d+\.\d+\.\d+/i;
  const prerelease = releasing.replace(minimum, '$&-beta.1');
  expect(() => validateMinimumBun({ releasing: prerelease })).toThrow();

  const conflicting = releasing.replace(
    minimum,
    '$&\n另一个入口仅支持 Bun >= 1.4.6',
  );
  expect(() => validateMinimumBun({ releasing: conflicting })).toThrow();
});

test('rejects private packages in an isolated bump-version run', async () => {
  const script = await readText('scripts/bump-version.sh');
  assertPrivateRejection(runBumpInIsolation(script, privateBump));
});

test('rejects bun invocation even with the expected private-package diagnostic', async () => {
  const script = await readText('scripts/bump-version.sh');
  const run = runBumpInIsolation(`bun install\n${script}`, privateBump);
  expect(run.exitCode).toBe(2);
  expect(run.stderr).toContain('Unknown or non-public package');
  expect(run.bunCalls).toBe('install\n');
  expect(() => assertPrivateRejection(run)).toThrow();
});

test('does not treat environment failures as private-package rejection', async () => {
  const script = await readText('scripts/bump-version.sh');
  const brokenEnvironment = runBumpInIsolation(script, privateBump, true);
  expect(() => assertPrivateRejection(brokenEnvironment)).toThrow();
  expect(brokenEnvironment.exitCode).not.toBe(2);
});
