import { expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  compareVersions,
  semver,
} from '../../.github/scripts/release-notes.ts';
import { History, bun, core, entry, manifest, pkg } from './release-history.ts';

test('only a direct Bun invocation requires release environment variables', () => {
  const env = { PATH: process.env.PATH };
  const imported = Bun.spawnSync({
    cmd: [...bun, '--eval', "import './.github/scripts/release-notes.ts'"],
    cwd: join(import.meta.dir, '../..'),
    env,
  });
  expect(imported.exitCode, imported.stderr.toString()).toBe(0);
  expect(imported.stdout.toString()).toBe('');
  expect(imported.stderr.toString()).toBe('');
  const cli = Bun.spawnSync({ cmd: [...bun, entry], env });
  expect(cli.exitCode).toBe(1);
  expect(cli.stdout.toString()).toBe('');
  expect(cli.stderr.toString()).toContain('Missing GITHUB_REPOSITORY');
});

test('orders SemVer identifiers numerically or by ASCII, then by prerelease length', () => {
  const versions = [
    '1.0.0-0',
    '1.0.0-10',
    '1.0.0--',
    '1.0.0-01a',
    '1.0.0-A',
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.beta',
    '1.0.0-beta',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-rc.1',
    '1.0.0-rc-10',
    '1.0.0-rc-2',
    '1.0.0',
    '1.0.2',
    '1.0.10-alpha',
    '1.2.0',
    '1.10.0',
    '2.0.0',
    '10.0.0',
  ];
  for (const [i, left] of versions.entries()) {
    for (const [j, right] of versions.entries()) {
      expect(compareVersions(left, right), `${left} vs ${right}`).toBe(
        Math.sign(i - j),
      );
    }
  }
});

test('compares large numeric identifiers exactly and ignores build metadata', () => {
  expect(compareVersions('9007199254740992.0.0', '9007199254740993.0.0')).toBe(
    -1,
  );
  expect(
    compareVersions('1.2.3-rc.9007199254740993', '1.2.3-rc.9007199254740992'),
  ).toBe(1);
  const below = '9'.repeat(20);
  const above = `1${'0'.repeat(20)}`;
  expect(compareVersions(`${below}.0.0`, `${above}.0.0`)).toBe(-1);
  expect(compareVersions(`1.0.0-${below}`, `1.0.0-${above}`)).toBe(-1);
  expect(compareVersions('1.2.3-rc.1+linux', '1.2.3-rc.1+mac')).toBe(0);
});

test('validates each prerelease identifier, including long hyphenated sequences', () => {
  const prefix = `1.2.3-01a.0.00-.${'--.'.repeat(1000)}`;
  expect(semver.test(`${prefix}01Z`)).toBe(true);
  expect(semver.test(prefix)).toBe(false);
  for (const id of ['01', 'rc.00', '', '.rc', 'rc..1', 'rc.', 'a_b', 'rc.β']) {
    expect(semver.test(`1.2.3-${id}`)).toBe(false);
  }
});

test('rejects invalid tags, private or mismatched manifests and unmerged commits before producing output', () => {
  using h = new History();
  const versions = { '1.0.0': {} };
  h.commit('main', { [manifest]: pkg('1.0.0') });
  for (const bad of [
    `${core}@v1.0.0`,
    `${core}@01.0.0`,
    `${core}@1.0.0+build`,
    `${core}@1.0.0-rc.01`,
    '@fokink/mud-test-support@1.0.0',
  ]) {
    expect(() => h.generate(bad, versions)).toThrow(
      'Invalid public package tag',
    );
  }
  h.tag(`${core}@1.0.0`);
  h.tag(`${core}@1.0.1`);
  expect(() => h.generate(`${core}@1.0.1`, versions)).toThrow(
    'Expected a public manifest',
  );
  h.commit('private', { [manifest]: pkg('1.0.2', core, { private: true }) });
  h.tag(`${core}@1.0.2`);
  expect(() => h.generate(`${core}@1.0.2`, versions)).toThrow(
    'Expected a public manifest',
  );
  expect(() => h.generate(`${core}@1.0.0`, versions)).toThrow(
    'Tag does not resolve',
  );
  h.git('switch', '-qc', 'feature');
  h.commit('unmerged', { [manifest]: pkg('1.0.3') });
  h.tag(`${core}@1.0.3`);
  expect(() => h.generate(`${core}@1.0.3`, versions)).toThrow(
    'merge-base --is-ancestor',
  );
});
