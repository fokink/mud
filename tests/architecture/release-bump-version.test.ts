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
import {
  type BumpMapping,
  bumpAliases,
  canonicalDirectories,
  parseShellCase,
  publicPackages,
  readText,
  root,
} from './release-contract.ts';

const canonicalBumpMappings: BumpMapping[] = publicPackages.map(
  ({ name, directory }, index) => ({
    labels: [...bumpAliases[index]],
    directory,
    name,
  }),
);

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

type ScriptRun = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  bunCalls: string;
};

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

test('keeps bump-version labels, mappings, and output order canonical', async () => {
  const script = await readText('scripts/bump-version.sh');
  validateBumpVersion(script);
});

// Directory names, short names, then the original five full names.
test.each([
  [1, 0],
  [3, 1],
  [5, 2],
])(
  'suggests a valid commit and one ordered tag and push per package for %i reversed inputs',
  async (count, alias) => {
    const script = await readText('scripts/bump-version.sh');
    const targets = publicPackages.slice(0, count).map(({ name }, index) => ({
      name,
      version: `1.0.${index}`,
    }));
    const requested = targets.toReversed();
    const args = targets
      .map(({ version }, index) => [bumpAliases[index][alias], version])
      .toReversed()
      .flat();
    const run = runBumpInIsolation(script, args);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.bunCalls).toBe('install\n');

    const title = /^Suggested commit: (.+)$/m.exec(run.stdout)?.[1] ?? '';
    const check = Bun.spawnSync([
      process.execPath,
      join(root, '.github/scripts/check-title.ts'),
      title,
    ]);
    expect(check.exitCode, check.stderr.toString()).toBe(0);
    // Keep package details in input order, separate from the bounded subject.
    const details = Array.from(
      run.stdout.matchAll(/^  (\S+): \S+ -> (\S+)$/gm),
      ([, name, version]) => ({ name, version }),
    );
    expect(details).toEqual(requested);
    const commands = targets.flatMap(({ name, version }) => [
      `git tag ${name}@${version}`,
      `git push origin ${name}@${version}`,
    ]);
    const suggestions = run.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /^(?:git\b|Suggested commit:)/.test(line));
    expect(suggestions).toEqual([
      `Suggested commit: chore(release): 更新 ${count} 个公开包的版本`,
      ...commands,
    ]);
  },
);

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
