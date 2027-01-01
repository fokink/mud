import { expect, test } from 'bun:test';
import {
  packageDirectories,
  parseTag,
  semver,
} from '../../.github/scripts/release-notes.ts';
import {
  asRecord,
  canonicalNames,
  parseShellCase,
  publicPackages,
  readText,
  readWorkflow,
  writerPath,
} from './release-contract.ts';

type PackageMapping = { name: string; directory: string };

const canonicalMappings: PackageMapping[] = publicPackages.map(
  ({ name, directory }) => ({ name, directory }),
);

function validateWorkflow(source: string): void {
  const workflow = asRecord(Bun.YAML.parse(source), 'workflow');
  const jobs = asRecord(workflow.jobs, 'jobs');
  const publish = asRecord(jobs.publish, 'publish');
  if (!Array.isArray(publish.steps)) throw new Error('missing publish steps');
  const steps = publish.steps.map((step) => asRecord(step, 'publish step'));
  function script(stepName: string) {
    const matches = steps.filter((step) => step.name === stepName);
    if (matches.length !== 1 || typeof matches[0].run !== 'string') {
      throw new Error(`expected one workflow script for ${stepName}`);
    }
    return { step: matches[0], run: matches[0].run };
  }
  const verify = script('Verify release tag and commit');
  const npm = script('Publish package to npm');
  const mappings = parseShellCase(verify.run, '"$package_name"');
  const actual = mappings.map(({ name, directory }) => ({ name, directory }));
  if (JSON.stringify(actual) !== JSON.stringify(canonicalMappings)) {
    throw new Error('workflow mapping mismatch');
  }
  expect(verify.step.id).toBe('verify');
  expect(verify.run).toContain(
    'echo "package_dir=$package_dir" >> "$GITHUB_OUTPUT"',
  );
  expect(npm.step.env).toEqual({
    PACKAGE_DIR: '${{ steps.verify.outputs.package_dir }}',
  });
  expect(npm.run).not.toMatch(/\bcase\b/);
}

test('keeps the workflow package whitelist and mappings canonical', async () => {
  const workflow = await readText('.github/workflows/publish.yml');
  validateWorkflow(workflow);
  // The writer cannot import prepare code or trust a generated allowlist.
  const writer = await readText(writerPath);
  const names = /^const packages = (\[[^;]+\]);$/m.exec(writer);
  if (!names) throw new Error('Missing Release writer package list');
  expect(Bun.YAML.parse(names[1])).toEqual(canonicalNames);
  expect([...packageDirectories.keys()]).toEqual([...canonicalNames]);
  for (const { name, directory } of publicPackages) {
    expect(parseTag(`${name}@1.0.0`).directory).toBe(directory);
  }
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

test('rejects workflow mutations that lose, mismatch, or hide a branch', async () => {
  const workflow = await readText('.github/workflows/publish.yml');
  const caseStart = workflow.indexOf('case "$package_name" in');
  const caseEnd = workflow.indexOf('esac', caseStart) + 'esac'.length;
  const withoutCase = workflow.slice(0, caseStart) + workflow.slice(caseEnd);
  expect(() => validateWorkflow(withoutCase)).toThrow();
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
    const changed = workflow.replace(
      /package_dir=storage-postgres\s*;;/,
      replacement,
    );
    expect(() => validateWorkflow(changed)).toThrow(
      'invalid "$package_name" branch',
    );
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
