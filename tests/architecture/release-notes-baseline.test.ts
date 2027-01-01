import { expect, test } from 'bun:test';
import {
  History,
  type Inventory,
  core,
  manifest,
  pkg,
  pulls,
  source,
  web,
} from './release-history.ts';

test('an annotated first tag includes the root, and a pure bump has its own empty summary', () => {
  using h = new History();
  const root = h.commit('Initial commit', {
    [manifest]: pkg('1.0.0'),
    [source]: 'v1',
    'packages/core/LICENSE': 'MIT',
  });
  h.tag(`${core}@1.0.0`, true);
  const first = h.generate(`${core}@1.0.0`, { '1.0.0': {} });
  expect(first.base).toBe('root');
  expect(first.notes).toContain(`[${root.slice(0, 7)}](${web}/commit/${root})`);
  h.commit('chore(release): bump (#99)', {
    [manifest]: pkg('1.0.1'),
    'bun.lock': 'new',
  });
  h.tag(`${core}@1.0.1`);
  const next = h.generate(`${core}@1.0.1`, { '1.0.0': {}, '1.0.1': {} });
  expect(next.base).toBe(`${core}@1.0.0`);
  expect(next.notes).toContain(
    '本包仅更新版本，未检测到发布源码、公开元数据或直接依赖范围变化。',
  );
  expect(next.notes).not.toContain('/pull/99');
});

test('RCs are incremental within a series; a stable version includes all of its RCs', () => {
  using h = new History();
  const versions: Inventory = {};
  for (const [version, pr, base, ids] of [
    ['1.0.0', 1, 'root', [1]],
    ['1.1.0-rc.2', 2, `${core}@1.0.0`, [2]],
    ['1.1.0-rc.10', 3, `${core}@1.1.0-rc.2`, [3]],
    ['1.1.0', 4, `${core}@1.0.0`, [2, 3, 4]],
  ] as const) {
    h.commit(`feat(server): ${version} (#${pr})`, {
      [manifest]: pkg(version),
      [source]: version,
    });
    const tag = `${core}@${version}`;
    h.tag(tag);
    versions[version] = {};
    const result = h.generate(tag, versions);
    expect(result.base).toBe(base);
    expect(pulls(result.notes)).toEqual([...ids]);
  }
});

test('only confirmed failed earlier tags can be crossed, and a delayed publication cannot shift a pinned base', () => {
  using h = new History();
  h.commit('first', { [manifest]: pkg('1.0.0') });
  h.tag(`${core}@1.0.0`);
  const sha = h.commit('fix: retained (#11)', {
    [manifest]: pkg('1.0.1'),
    [source]: 'fix',
  });
  const previous = { sha, tag: `${core}@1.0.1`, conclusion: 'failure' };
  h.tag(previous.tag);
  const tag = `${core}@1.0.2`;
  h.commit('chore(release): retry (#12)', { [manifest]: pkg('1.0.2') });
  h.tag(tag);
  const versions = { '1.0.0': {}, '1.0.2': {} };
  const first = h.generate(tag, versions, { previous });
  expect(first.base).toBe(`${core}@1.0.0`);
  expect(pulls(first.notes)).toEqual([11]);
  for (const conclusion of [null, 'success']) {
    expect(() =>
      h.generate(tag, versions, { previous: { ...previous, conclusion } }),
    ).toThrow('Unresolved earlier publication');
  }
  const delayed = { ...versions, '1.0.1': {} };
  expect(h.generate(tag, delayed).base).toBe(previous.tag);
  const rerun = h.generate(tag, delayed, {
    body: first.notes.replaceAll('\n', '\r\n'),
  });
  expect(rerun.notes).toBe(first.notes);
  const edited = first.notes.replace('retained', 'manually edited');
  expect(h.generate(tag, delayed, { body: edited }).base).toBe(previous.tag);
  expect(() =>
    h.generate(tag, delayed, { body: first.notes.replace('sha=', 'sha=b') }),
  ).toThrow('different commit');
  expect(() =>
    h.generate(tag, delayed, {
      body: first.notes.replace('base=@fokink/mud-core@1.0.0', 'base=missing'),
    }),
  ).toThrow('Pinned baseline');
  expect(() => h.generate(tag, { ...delayed, '0.9.0': {} })).toThrow(
    'Missing ancestor tag',
  );
});

test('checks unpublished tags only between the effective baseline and target, including pinned reruns', () => {
  using h = new History();
  h.commit('first', { [manifest]: pkg('1.0.0') });
  h.tag(`${core}@1.0.0`);
  const sha = h.commit('fix: earlier attempt (#1)', {
    [manifest]: pkg('1.0.1'),
    [source]: 'fix',
  });
  const previous = { sha, tag: `${core}@1.0.1` };
  h.tag(previous.tag);
  const delayed = h.commit('bump', { [manifest]: pkg('1.0.2') });
  h.commit('bump', { [manifest]: pkg('1.0.3') });
  const tag = `${core}@1.0.3`;
  h.tag(tag);
  const versions = { '1.0.0': {}, '1.0.3': {} };
  const failed = { ...previous, conclusion: 'cancelled' };
  const first = h.generate(tag, versions, { previous: failed });
  expect(first.base).toBe(`${core}@1.0.0`);
  h.git('tag', `${core}@1.0.2`, delayed);
  const current = { ...versions, '1.0.2': {} };
  // No HTTP route for 1.0.1: even querying that old run would fail.
  expect(h.generate(tag, current).base).toBe(`${core}@1.0.2`);
  expect(() =>
    h.generate(tag, current, { body: first.notes, previous }),
  ).toThrow(`Unresolved earlier publication: ${previous.tag}`);
  expect(
    h.generate(tag, current, { body: first.notes, previous: failed }).notes,
  ).toBe(first.notes);
});

test('a root baseline checks lower unpublished versions but not higher ones', () => {
  using h = new History();
  h.commit('higher', { [manifest]: pkg('1.0.10') });
  h.tag(`${core}@1.0.10`);
  const sha = h.commit('earlier', { [manifest]: pkg('1.0.1') });
  const previous = { sha, tag: `${core}@1.0.1` };
  h.tag(previous.tag);
  h.commit('first published', { [manifest]: pkg('1.0.2') });
  const tag = `${core}@1.0.2`;
  h.tag(tag);
  const versions = { '1.0.2': {} };
  expect(() => h.generate(tag, versions, { previous })).toThrow(
    `Unresolved earlier publication: ${previous.tag}`,
  );
  for (const conclusion of ['skipped', 'timed_out', 'startup_failure']) {
    expect(
      h.generate(tag, versions, { previous: { ...previous, conclusion } }).base,
    ).toBe('root');
  }
});
