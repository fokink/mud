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
import { dirname, join, resolve } from 'node:path';
import {
  parseTag,
  renderNotes,
  semver,
} from '../../.github/scripts/release-notes.ts';

const root = join(import.meta.dir, '../..');
const writerPath = '.github/scripts/release-write.ts';
const minimumBun = '1.4.5';

// Canonical source: the public dependency order in docs/RELEASING.md. Keep it
// literal here so every release surface is checked against one contract instead
// of silently becoming canonical itself.
const publicPackages = [
  { name: '@fokink/mud-core', directory: 'core' },
  { name: '@fokink/mud-connector-ws', directory: 'connector-ws' },
  { name: '@fokink/mud-connector-telnet', directory: 'connector-telnet' },
  { name: '@fokink/mud-storage-sqlite', directory: 'storage-sqlite' },
  { name: '@fokink/mud-storage-postgres', directory: 'storage-postgres' },
] as const;

const bumpAliases = [
  ['core', 'mud-core', '@fokink/mud-core'],
  ['connector-ws', 'mud-connector-ws', '@fokink/mud-connector-ws'],
  ['connector-telnet', 'mud-connector-telnet', '@fokink/mud-connector-telnet'],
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

async function readWorkflow(file: 'publish' | 'release') {
  const source = await readText(`.github/workflows/${file}.yml`);
  const config = asRecord(Bun.YAML.parse(source), file);
  const jobs = asRecord(config.jobs, 'jobs');
  function job(name: string) {
    const data = asRecord(jobs[name], name);
    if (!Array.isArray(data.steps)) throw new Error(`missing ${name} steps`);
    const steps = data.steps.map((step) => asRecord(step, `${name} step`));
    return { data, steps };
  }
  return { source, config, jobs, job };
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

function inlineCodeList(list: string): string[] {
  return Array.from(list.matchAll(/`([^`]+)`/g), ([, item]) => item);
}

const tagOrderSentence = /多包发版时只为实际更新的包打\s+tag[^。]*。/g;

function validateReleasing(source: string): void {
  const opening = /发布顺序为\s+(.+?)，/.exec(source);
  if (!opening) throw new Error('missing documented package order');
  const openingNames = inlineCodeList(opening[1]);
  if (JSON.stringify(openingNames) !== JSON.stringify(canonicalNames)) {
    throw new Error('documented package order mismatch');
  }

  const bootstrap = extractSection(
    source,
    '## 首次发布（bootstrap）',
    '## 每次发版',
  );
  const smoke = source.slice(source.indexOf('## 发布验证'));
  for (const [label, section] of Object.entries({ bootstrap, smoke })) {
    const loops: RegExpMatchArray[] = [];
    for (const fence of extractCodeFences(section)) {
      loops.push(
        ...fence.matchAll(/for[ \t]+pkg[ \t]+in[ \t]+([^;]+);[ \t]*do/g),
      );
    }
    if (loops.length !== 1) {
      throw new Error(
        `expected one ${label} package loop, got ${loops.length}`,
      );
    }
    if (
      JSON.stringify(parseDirectoryList(loops[0][1])) !==
      JSON.stringify(canonicalDirectories)
    ) {
      throw new Error(`${label} package order mismatch`);
    }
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
  const tagItems = inlineCodeList(tagOrder[1]);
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

function assertPrivateRejection(run: ScriptRun): void {
  expect(run.bunCalls).toBe('');
  expect(run.exitCode).toBe(2);
  expect(run.stderr).toContain('Unknown or non-public package');
}

test('keeps the workflow package whitelist and mappings canonical', async () => {
  const workflow = await readText('.github/workflows/publish.yml');
  validateWorkflow(workflow);
});

test('separates tag triggers, permissions and queues without changing npm publishing', async () => {
  const publish = await readWorkflow('publish');
  const release = await readWorkflow('release');
  const push = { tags: ['@fokink/*@*'] };
  const queue = { queue: 'max', 'cancel-in-progress': false };
  const read = { contents: 'read' };
  expect(publish.config.on).toEqual({ push, workflow_dispatch: null });
  expect(publish.config['run-name']).toBe('Publish ${{ github.ref }}');
  expect(publish.config.permissions).toEqual(read);
  expect(publish.config.concurrency).toEqual({
    group: 'npm-publish',
    ...queue,
  });
  expect(Object.keys(publish.jobs).toSorted()).toEqual(['publish', 'test']);
  const gates = publish.job('test');
  const npm = publish.job('publish');
  expect(gates.data.permissions).toEqual(read);
  const gateActions = gates.steps.filter((step) => step.uses);
  expect(gateActions).toHaveLength(2);
  const bun = gateActions[1];
  expect(bun.uses).toMatch(/^oven-sh\/setup-bun@[a-f0-9]{40}$/);
  expect(bun.run).toBeUndefined();
  expect(bun.with).toEqual({ 'bun-version-file': '.bun-version' });
  expect(
    gates.steps.some((step) => step.run === 'sh scripts/ci.sh --skip-install'),
  ).toBe(true);
  expect(npm.data.needs).toBe('test');
  expect(npm.data.permissions).toEqual({ ...read, 'id-token': 'write' });
  expect(publish.source).not.toMatch(/gh release|\/releases\/|contents: write/);
  expect(publish.source).toContain('npm install -g npm@11.21.3');
  expect(publish.source).toContain('bun pm pack --destination');
  expect(publish.source).toMatch(
    /^[ \t]*npm publish "\$out\/\$package_dir"\/\*\.tgz --access public$/m,
  );

  expect(release.config.on).toEqual({ push });
  expect(release.config.permissions).toEqual({});
  expect(release.config.concurrency).toBeUndefined();
  expect(Object.keys(release.jobs).toSorted()).toEqual(['prepare', 'release']);
  const prepare = release.job('prepare');
  expect(prepare.data.if).toBe(
    "github.ref_type == 'tag' && !github.event.deleted",
  );
  expect(prepare.data.permissions).toEqual({ ...read, actions: 'read' });
  expect(prepare.data.concurrency).toBeUndefined();
  expect(prepare.data.needs).toBeUndefined();
  expect(release.source).not.toMatch(/\bnode\b|<</i);
  expect(prepare.steps).toHaveLength(3);
  const [prepareCheckout, prepareBun, generate] = prepare.steps;
  expect(prepareCheckout.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
  expect(prepareCheckout.run).toBeUndefined();
  expect(prepareCheckout.with).toEqual({
    'fetch-depth': 0,
    'persist-credentials': false,
  });
  expect(gateActions[0].uses).toBe(prepareCheckout.uses);
  expect(prepareBun).toEqual(bun);
  expect(generate.id).toBe('prepare');
  expect(generate.uses).toBeUndefined();
  expect(generate.env).toEqual({ GH_TOKEN: '${{ github.token }}' });
  expect(generate.run).toBe(
    'bun --no-install --no-env-file .github/scripts/release-notes.ts',
  );
  expect(prepare.data.outputs).toEqual({
    package: '${{ steps.prepare.outputs.package }}',
    sha: '${{ steps.prepare.outputs.sha }}',
    base: '${{ steps.prepare.outputs.base }}',
    notes: '${{ steps.prepare.outputs.notes }}',
  });

  const writer = release.job('release');
  expect(writer.data.needs).toBe('prepare');
  expect(writer.data.if).toBeUndefined();
  expect(writer.data.permissions).toEqual({ contents: 'write' });
  expect(writer.data.concurrency).toEqual({
    group: 'github-release-write',
    ...queue,
  });
  expect(writer.data['timeout-minutes']).toBe(10);
  expect(writer.steps).toHaveLength(3);
  const [writerCheckout, writerBun, write] = writer.steps;
  expect(writerCheckout.uses).toBe(prepareCheckout.uses);
  expect(writerCheckout.run).toBeUndefined();
  expect(writerCheckout.with).toEqual({
    ref: '${{ github.sha }}',
    'sparse-checkout': `/.bun-version\n${writerPath}\n`,
    'sparse-checkout-cone-mode': false,
    'persist-credentials': false,
  });
  expect(writerBun).toEqual(bun);
  expect(write.name).toBe('Create GitHub Release');
  expect(write.uses).toBeUndefined();
  expect(write.shell).toBe('bash');
  expect(write.env).toEqual({
    GH_TOKEN: '${{ github.token }}',
    GH_REPO: '${{ github.repository }}',
    PACKAGE_NAME: '${{ needs.prepare.outputs.package }}',
    PREPARED_SHA: '${{ needs.prepare.outputs.sha }}',
    BASE_TAG: '${{ needs.prepare.outputs.base }}',
    NOTES_BASE64: '${{ needs.prepare.outputs.notes }}',
  });
  expect(write.run).toBe(`bun --no-install --no-env-file ${writerPath}`);
  const writerSource = await readText(writerPath);
  expect(writerSource).not.toMatch(
    /\$\{\{|\b(?:git checkout|bun|Bun|npm|npx|eval|Function|require|export)\b|scripts\/|\bimport\b(?!\s*\{)/,
  );
  expect(writerSource).toContain(
    "import { spawnSync } from 'node:child_process';",
  );
  expect(writerSource.match(/\bspawnSync\s*\(/g)).toHaveLength(1);
  expect(writerSource).toContain("spawnSync('gh', args,");
  const { imports } = new Bun.Transpiler({ loader: 'ts' }).scan(writerSource);
  expect(imports.map(({ path }) => path).toSorted()).toEqual([
    'node:child_process',
    'node:crypto',
    'node:fs',
    'node:os',
    'node:path',
  ]);
  for (const flag of [
    '--notes-file',
    '--verify-tag',
    '--latest=',
    '--prerelease',
  ])
    expect(writerSource).toContain(flag);
  for (const text of [
    publish.source,
    release.source,
    writerSource,
    await readText('docs/RELEASING.md'),
  ]) {
    expect(text).not.toContain('--generate-notes');
  }
});

test('the isolated Release writer uses the exact prepare SemVer rule', async () => {
  const source = await readText(writerPath);
  const literal = /^const semver =\s*\/(.+)\/([a-z]*);$/m.exec(source);
  if (!literal) throw new Error('Missing Release writer SemVer literal');
  const writer = new RegExp(literal[1], literal[2]);
  expect(writer.source).toBe(semver.source);
  expect(writer.flags).toBe(semver.flags);

  const prefix = `1.2.3-${'--.'.repeat(1000)}`;
  for (const [version, valid] of [
    ['0.0.0', true],
    ['1.2.3-rc.0', true],
    [`${prefix}01a`, true],
    [prefix, false],
    ['01.2.3', false],
    ['1.2.3-rc.01', false],
    ['1.2.3-rc_1', false],
    ['1.2.3+build', false],
  ] as const) {
    expect(semver.test(version), version).toBe(valid);
    expect(writer.test(version), version).toBe(valid);
  }
});

test('documents independent triggers, per-package notes and safe Latest recovery', async () => {
  const doc = await readText('docs/RELEASING.md');
  const bootstrap = extractSection(
    doc,
    '## 首次发布（bootstrap）',
    '## 每次发版',
  );
  for (const value of ['true', 'false']) {
    expect(bootstrap).toContain(
      `gh release create "<tag>" --verify-tag --title "<tag>" --notes-file "<本包说明文件>" --latest=${value}`,
    );
  }
  const release = extractSection(doc, '## 每次发版', '## 发布验证');
  for (const term of [
    'publish.yml',
    'release.yml',
    'Set up Bun',
    'bun --no-install --no-env-file',
    writerPath,
    'persist-credentials: false',
    'ref: ${{ github.sha }}',
    'run_attempt',
    'workspace:^',
    'make_latest=true',
    'make_latest=false',
    'prerelease=true',
    '不覆盖正文',
    '不追溯',
  ]) {
    expect(release).toContain(term);
  }
});

test('documents stable-only npm publishing and passive prerelease sync', async () => {
  const doc = await readText('docs/RELEASING.md');
  const policy = extractSection(doc, '## 每次发版', '### 等待 Publish 成功');
  expect(policy).toContain('当前发布链只支持稳定版');
  expect(policy).toContain('未配置预发布 dist-tag');
  expect(policy).toMatch(/Publish 未成功[^。]*不会创建或更新 GitHub Release/);
  expect(policy).toMatch(/精确预发布版本[^。]*npm[^。]*`Skip` 并成功退出/);
  expect(policy).toContain('被动同步');
  const latest = extractSection(
    doc,
    '### GitHub Release 的 Latest 约定',
    '### 写入与人工编辑保护',
  );
  expect(latest).toContain(
    '只有 `@fokink/mud-core` 的稳定新版显式设为 Latest（`make_latest=true`）',
  );
  const nonLatest = /^- (.+) 均显式设为非 Latest（`make_latest=false`）/m.exec(
    latest,
  );
  expect(inlineCodeList(nonLatest?.[1] ?? '')).toEqual(canonicalNames.slice(1));
  expect(latest).toMatch(
    /npm 已有[^。]*`Skip`[^。]*`prerelease=true`、`make_latest=false`/,
  );
});

// Run the actual YAML shell with a closed PATH and only the writer checked out
// for Release. The gh/npm response tape checks the complete argv in order.
type Call = { argv: string[]; stdout: string; exit?: number };

async function runStep(
  cli: 'gh' | 'npm',
  tape: Call[],
  env: Record<string, string>,
) {
  const github = cli === 'gh';
  const job = github ? 'release' : 'publish';
  const { steps } = (await readWorkflow(job)).job(job);
  const script = steps.find(
    (step) =>
      step.name ===
      (github ? 'Create GitHub Release' : 'Publish package to npm'),
  )?.run;
  if (typeof script !== 'string') throw new Error(`Missing ${cli} script`);
  const base = resolve(tmpdir());
  const temp = mkdtempSync(
    join(base.includes(':') ? '/tmp' : base, `release-${cli}-`),
  );
  try {
    if (github) {
      const entry = join(temp, writerPath);
      mkdirSync(dirname(entry), { recursive: true });
      copyFileSync(join(root, writerPath), entry);
    }
    const bin = join(temp, 'bin');
    mkdirSync(bin);
    if (github) symlinkSync(process.execPath, join(bin, 'bun'));
    for (const name of ['bash', 'jq', 'cat', 'mktemp', 'rm']) {
      const path = Bun.which(name);
      if (!path) throw new Error(`release fixture requires ${name}`);
      symlinkSync(path, join(bin, name));
    }
    writeFileSync(join(temp, 'calls'), '');
    writeFileSync(join(temp, 'notes'), '');
    for (const [n, call] of tape.entries()) {
      writeFileSync(join(temp, `${n}.out`), call.stdout);
      writeFileSync(join(temp, `${n}.exit`), String(call.exit ?? 0));
    }
    writeFileSync(
      join(bin, cli),
      `#!/bin/sh
set -eu
n=0
while read -r line; do n=$((n + 1)); done < calls
jq -cn --args '$ARGS.positional' -- "$@" >> calls
if [ "$1 $2" = 'release create' ]; then cat "$5" > notes; fi
cat "$n.out"
exit "$(cat "$n.exit")"
`,
      { mode: 0o755 },
    );
    const result = Bun.spawnSync({
      cmd: [join(bin, 'bash'), '-c', script],
      cwd: temp,
      env: { PATH: bin, TMPDIR: temp, ...env },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stderr = result.stderr.toString();
    const calls = readFileSync(join(temp, 'calls'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line): unknown => JSON.parse(line));
    expect(calls, stderr).toEqual(tape.map((call) => call.argv));
    return {
      exit: result.exitCode,
      stdout: result.stdout.toString(),
      stderr,
      notes: readFileSync(join(temp, 'notes'), 'utf8'),
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const coreTag = '@fokink/mud-core@0.2.0';
const sha = 'a'.repeat(40);
const rootApi = 'repos/{owner}/{repo}';
const response = (value: unknown, headers: string[] = []) =>
  [
    'HTTP/2 200 OK',
    'Content-Type: application/json',
    ...headers,
    '',
    `${JSON.stringify(value)}\n`,
  ].join('\r\n');

const api = (path: string) => ['api', '--include', `${rootApi}/${path}`];

function writerFixture(tag = coreTag) {
  const target = { ...parseTag(tag), sha };
  const notes = renderNotes('fokink/mud', target, undefined, [], []);
  const prerelease = target.version.includes('-');
  const item = { id: 42, tag_name: tag, draft: false, prerelease, body: notes };
  const get = {
    argv: api(`releases/tags/${encodeURIComponent(tag)}`),
    stdout: response(item),
  };
  const missing = {
    ...get,
    stdout: 'HTTP/2 404 Not Found\n\n{"message":"Not Found"}\n',
    exit: 1,
  };
  const ref = `refs/tags/${tag}`;
  const remote = (type = 'commit', object = sha) => ({
    argv: api(`git/ref/tags/${tag.replaceAll('@', '%40')}`),
    stdout: response({ ref, object: { type, sha: object } }),
  });
  return {
    notes,
    item,
    get,
    missing,
    remote,
    list: (items: unknown[], page = 1, headers?: string[]) => ({
      argv: api(`releases?per_page=100&page=${page}`),
      stdout: response(items, headers),
    }),
    patch: (latest: boolean) => ({
      argv: [
        ...api('releases/42'),
        '--method',
        'PATCH',
        '-f',
        `make_latest=${latest}`,
      ],
      stdout: response(item),
    }),
    create: (latest: boolean) => ({
      argv: [
        'release',
        'create',
        tag,
        '--notes-file',
        expect.stringMatching(/\/notes\.md$/),
        '--verify-tag',
        '--title',
        tag,
        `--latest=${latest}`,
        ...(prerelease ? ['--prerelease'] : []),
      ],
      stdout: '',
    }),
    run: (tape: Call[], overrides: Record<string, string> = {}) =>
      runStep('gh', tape, {
        GH_REPO: 'fokink/mud',
        GITHUB_REF_NAME: tag,
        GITHUB_REF: ref,
        GITHUB_SHA: sha,
        PACKAGE_NAME: target.name,
        PREPARED_SHA: sha,
        BASE_TAG: 'root',
        NOTES_BASE64: Buffer.from(notes).toString('base64'),
        ...overrides,
      }),
  };
}

async function expectPublishSkip(tag: string, version: string) {
  const run = await runStep(
    'npm',
    [
      {
        argv: ['view', tag, 'version', '--json', '--silent'],
        stdout: `"${version}"\n`,
      },
    ],
    { GITHUB_REF_NAME: tag },
  );
  expect(run.exit, run.stderr).toBe(0);
  expect(run.stdout).toContain(`Skip ${tag}: already published`);
}

test('an exact already-published version exits successfully without packing or publishing', async () => {
  await expectPublishSkip(coreTag, '0.2.0');
});

test('passively syncs a prerelease without Latest after Publish skips the exact version already on npm', async () => {
  const tag = `${coreTag}-rc.1`;
  await expectPublishSkip(tag, '0.2.0-rc.1');
  const w = writerFixture(tag);
  const created = await w.run([w.missing, w.remote(), w.create(false)]);
  expect(created.exit, created.stderr).toBe(0);
  expect(created.notes).toBe(w.notes);
  const existing = await w.run([w.get, w.remote(), w.patch(false)]);
  expect(existing.exit, existing.stderr).toBe(0);
  expect(existing.stderr).toBe('');

  const mismatch = await w.run([
    { ...w.get, stdout: response({ ...w.item, prerelease: false }) },
    w.remote(),
  ]);
  expect(mismatch.exit).not.toBe(0);
  expect(mismatch.stderr).toContain('Invalid Release identity');
});

for (const name of canonicalNames) {
  const tag = `${name}@0.2.0`;
  test(`creates only on 404 and PATCHes only Latest on 200: ${tag}`, async () => {
    const w = writerFixture(tag);
    const latest = tag === coreTag;
    const list = latest
      ? [
          w.list([
            { ...w.item, tag_name: '@fokink/mud-core@1.0.0', draft: true },
            {
              ...w.item,
              id: 43,
              tag_name: '@fokink/mud-core@1.0.0-rc.1',
              prerelease: true,
            },
            { ...w.item, id: 44, tag_name: '@fokink/mud-connector-ws@9.0.0' },
          ]),
        ]
      : [];
    const created = await w.run([
      ...list,
      w.missing,
      w.remote(),
      w.create(latest),
    ]);
    expect(created.exit, created.stderr).toBe(0);
    expect(created.notes).toBe(w.notes);
    const existing = await w.run([...list, w.get, w.remote(), w.patch(latest)]);
    expect(existing.exit, existing.stderr).toBe(0);
    expect(existing.stderr).toBe('');
  });
}

test('keeps a newer stable core on page two Latest and peels annotated tags before writing', async () => {
  const w = writerFixture();
  const older = Array.from({ length: 100 }, (_, id) => ({
    ...w.item,
    id: id + 100,
    tag_name: `@fokink/mud-core@0.1.${id}`,
  }));
  const pages = [
    w.list(older),
    w.list([{ ...w.item, tag_name: '@fokink/mud-core@0.10.0' }], 2),
  ];
  const annotation = 'b'.repeat(40);
  const peel = {
    argv: ['api', '--include', `${rootApi}/git/tags/${annotation}`],
    stdout: response({ sha: annotation, object: { type: 'commit', sha } }),
  };
  const update = await w.run([
    ...pages,
    w.get,
    w.remote('tag', annotation),
    peel,
    w.patch(false),
  ]);
  expect(update.exit, update.stderr).toBe(0);
  const create = await w.run([
    ...pages,
    w.missing,
    w.remote(),
    w.create(false),
  ]);
  expect(create.exit, create.stderr).toBe(0);
  const broken = await w.run([w.list(older), w.list([older[0]], 2)]);
  expect(broken.stderr).toContain('Invalid release in listing');
  expect(broken.exit).not.toBe(0);
});

test('follows a short page with a next Link before deciding Latest', async () => {
  const w = writerFixture();
  const run = await w.run([
    w.list([w.item], 1, [
      'Link: <https://api.github.com/repos/fokink/mud/releases?per_page=100&page=2>; rel="next"',
    ]),
    w.list([{ ...w.item, id: 43, tag_name: '@fokink/mud-core@0.3.0' }], 2),
    w.get,
    w.remote(),
    w.patch(false),
  ]);
  expect(run.exit, run.stderr).toBe(0);
  expect(run.stdout).toContain('make_latest=false');
});

const downstream = writerFixture('@fokink/mud-connector-ws@0.2.0');

test('rejects an invalid annotated tag object SHA before requesting git/tags', async () => {
  const w = downstream;
  for (const invalid of [
    'b'.repeat(39),
    'b'.repeat(41),
    'B'.repeat(40),
    'g'.repeat(64),
  ]) {
    const run = await w.run([w.missing, w.remote('tag', invalid)]);
    expect(run.exit).not.toBe(0);
    expect(run.stderr).toContain('Invalid tag object SHA');
  }
});

test.each([
  [401, 1],
  [403, 1],
  [500, 7],
  [201, 0],
  [204, 0],
  [404, 0],
  [200, 1],
])(
  'fails closed on unexpected probe HTTP %i / exit %i',
  async (status, exit) => {
    const w = downstream;
    const run = await w.run([
      { ...w.get, stdout: `HTTP/2 ${status}\n\n{"message":"probe"}`, exit },
    ]);
    expect(run.exit).not.toBe(0);
    expect(run.stderr).toContain(`HTTP ${status}, exit ${exit}`);
  },
);

test('bad JSON, an ambiguous 404, a moved ref or a bad Release cannot authorize a write', async () => {
  const w = downstream;
  for (const tape of [
    [{ ...w.get, stdout: 'HTTP/2 200 OK\n\n{' }],
    [{ ...w.missing, stdout: 'HTTP/2 404 Not Found\n\n{}' }],
    [w.missing, w.remote('commit', 'b'.repeat(40))],
    ...[
      { draft: true },
      { tag_name: coreTag },
      { id: 0 },
      { prerelease: true },
      { body: 42 },
    ].map((fields) => [
      { ...w.get, stdout: response({ ...w.item, ...fields }) },
      w.remote(),
    ]),
  ])
    expect((await w.run(tape)).exit).not.toBe(0);
});

test('PATCH failures or a different returned Release do not trigger creation', async () => {
  const w = downstream;
  for (const failure of [
    { stdout: 'HTTP/2 500 Error\n\n{}', exit: 9 },
    { stdout: 'HTTP/2 204 No Content\n\n' },
    { stdout: response({ ...w.item, id: 99 }) },
  ]) {
    const run = await w.run([
      w.get,
      w.remote(),
      { ...w.patch(false), ...failure },
    ]);
    expect(run.exit).not.toBe(0);
  }
});

test('a failed create is verified once and never retried or assumed successful', async () => {
  const w = downstream;
  for (const body of [w.notes, 'manual']) {
    const run = await w.run([
      w.missing,
      w.remote(),
      { ...w.create(false), exit: 1 },
      { ...w.get, stdout: response({ ...w.item, body }) },
    ]);
    expect(run.exit).not.toBe(0);
    expect(run.stderr).toContain(
      body === w.notes ? 'rerun Release' : 'Conflicting GitHub Release',
    );
  }
});

test('manual or unverifiable text is preserved even when Latest needs synchronization', async () => {
  const w = downstream;
  for (const body of [
    null,
    'manual',
    `preface\n${w.notes}`,
    w.notes + w.notes,
    w.notes.replace('本包', 'edited'),
  ]) {
    const stdout = response({ ...w.item, body });
    const run = await w.run([
      { ...w.get, stdout },
      w.remote(),
      { ...w.patch(false), stdout },
    ]);
    expect(run.exit, run.stderr).toBe(0);
    expect(run.stderr).toContain('preserving existing Release text');
  }
});

test('a valid digest pinned to a different commit or baseline prevents even a Latest PATCH', async () => {
  const w = downstream;
  for (const body of [
    w.notes.replace(`sha=${sha}`, `sha=${'b'.repeat(40)}`),
    w.notes.replace('base=root', 'base=@fokink/mud-connector-ws@0.1.0'),
  ]) {
    const run = await w.run([
      { ...w.get, stdout: response({ ...w.item, body }) },
      w.remote(),
    ]);
    expect(run.exit).not.toBe(0);
    expect(run.stderr).toContain('Pinned base or SHA changed');
  }
});

test('enforces the encoded and decoded notes limits independently before any gh call', async () => {
  const w = writerFixture();
  // Both byte counts encode to 43692 characters. At the inclusive limits
  // unmarked text must reach the marker check, not either size error.
  const atLimit = Buffer.alloc(32768, 'a').toString('base64');
  const overBytes = Buffer.alloc(32769, 'a').toString('base64');
  expect(atLimit).toHaveLength(43692);
  expect(overBytes).toHaveLength(43692);
  for (const [NOTES_BASE64, error] of [
    [atLimit, 'Invalid generated notes marker or digest'],
    [overBytes, 'Invalid notes encoding or size'],
    [`${overBytes}A`, 'Missing or invalid notes output'],
  ]) {
    const run = await w.run([], { NOTES_BASE64 });
    expect(run.exit).not.toBe(0);
    expect(run.stderr).toContain(error);
  }
});

test('rejects invalid or private tags and broken prepare outputs before any gh call', async () => {
  const w = writerFixture();
  for (const tag of [
    '@fokink/mud-test-support@0.2.0',
    '@fokink/mud-core-extra@0.2.0',
    '@fokink/mud-core',
    `${coreTag}+meta`,
    `${coreTag}-rc.01`,
  ]) {
    const run = await w.run([], {
      GITHUB_REF_NAME: tag,
      GITHUB_REF: `refs/tags/${tag}`,
      PACKAGE_NAME: tag.slice(0, tag.lastIndexOf('@')),
    });
    expect(run.exit).not.toBe(0);
  }
  const invalidOutputs: Record<string, string>[] = [
    { GITHUB_REF: 'refs/heads/main' },
    { PREPARED_SHA: 'b'.repeat(40) },
    { BASE_TAG: '@fokink/mud-storage-postgres@0.1.0' },
    ...[
      '',
      '***',
      Buffer.from(w.notes.replace('本包', 'edited')).toString('base64'),
    ].map((NOTES_BASE64) => ({ NOTES_BASE64 })),
  ];
  for (const fields of invalidOutputs)
    expect((await w.run([], fields)).exit).not.toBe(0);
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

  const smoke = releasing.slice(releasing.indexOf('## 发布验证'));
  const withoutTelnet = releasing.replace(
    smoke,
    smoke.replace(' connector-telnet ', ' '),
  );
  expect(() => validateReleasing(withoutTelnet)).toThrow(
    'smoke package order mismatch',
  );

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
