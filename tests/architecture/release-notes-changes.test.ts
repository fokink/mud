import { expect, test } from 'bun:test';
import {
  History,
  core,
  manifest,
  pkg,
  pulls,
  source,
  ws,
} from './release-history.ts';

const inputsWarning = '::warning::Review package inputs';

test('compares merges to the first parent without listing side commits or unrelated merges', () => {
  using h = new History();
  h.commit('initial', { [manifest]: pkg('1.0.0'), [source]: 'old' });
  h.tag(`${core}@1.0.0`);
  h.git('switch', '-qc', 'docs');
  h.commit('docs: side change (#1)', { 'docs/guide.md': 'guide' });
  h.git('switch', '-q', 'main');
  h.commit('fix: main change (#2)', { 'packages/core/src/main.ts': 'main' });
  h.git('merge', '-q', '--no-ff', '-m', 'docs: merge docs (#3)', 'docs');
  h.git('switch', '-qc', 'feature');
  h.commit('feat: side change (#4)', {
    [source]: 'new',
    [manifest]: pkg('1.0.0', core, { keywords: ['mud'] }),
  });
  h.git('switch', '-q', 'main');
  h.git('merge', '-q', '--no-ff', '-m', 'fix: merge feature (#5)', 'feature');
  h.commit('chore: bump (#6)', {
    [manifest]: pkg('1.0.1', core, { keywords: ['mud'] }),
  });
  h.tag(`${core}@1.0.1`);
  const { notes } = h.generate(`${core}@1.0.1`, { '1.0.0': {}, '1.0.1': {} });
  expect(pulls(notes)).toEqual([2, 5]);
  expect(notes).toContain('merge feature（`keywords`）');
});

test('cross-package rename affects both sides across interleaved versions; shared and private inputs do not', () => {
  using h = new History();
  const otherManifest = 'packages/connector-ws/package.json';
  const moved = 'packages/connector-ws/src/renamed\nfile.ts';
  h.commit('core root', { [manifest]: pkg('1.0.0'), [source]: 'move me' });
  h.tag(`${core}@1.0.0`);
  h.commit('fix(ipc): before connector release (#1)', {
    'packages/core/src/keep.ts': 'keep',
  });
  h.commit('connector root', { [otherManifest]: pkg('0.3.0', ws) });
  h.tag(`${ws}@0.3.0`);
  h.commit('feat(core): shared only (#2)', {
    'tests/integration/fake.ts': 'test',
    'benchmarks/test.ts': 'benchmark',
    'docs/guide.md': 'guide',
    'examples/demo.ts': 'demo',
    '.github/workflows/ci.yml': 'ci',
    'packages/test-support/src/index.ts': 'private',
    'packages/core/tests/test.ts': 'test',
    'packages/connector-ws/tests/test.ts': 'test',
    LICENSE: 'root',
    'README.md': 'readme',
    'tsconfig.json': '{}',
    'bun.lock': 'lock',
  });
  h.commit('refactor(server): move file (#3)', {
    [source]: null,
    [moved]: 'move me',
  });
  h.commit('docs: core license (#4)', { 'packages/core/LICENSE': 'MIT' });
  h.commit('docs: connector readme (#5)', {
    'packages/connector-ws/README.md': 'docs',
  });
  h.commit('chore(release): both (#6)', {
    [manifest]: pkg('1.0.1'),
    [otherManifest]: pkg('0.4.0', ws),
  });
  h.tag(`${ws}@0.4.0`);
  h.tag(`${core}@1.0.1`);
  const a = h.generate(`${core}@1.0.1`, { '1.0.0': {}, '1.0.1': {} });
  const b = h.generate(`${ws}@0.4.0`, { '0.3.0': {}, '0.4.0': {} });
  expect(a.base).toBe(`${core}@1.0.0`);
  expect(b.base).toBe(`${ws}@0.3.0`);
  expect(pulls(a.notes)).toEqual([1, 3, 4]);
  expect(pulls(b.notes)).toEqual([3, 5]);
  // The root LICENSE cannot replace a missing package LICENSE.
  expect(a.log).not.toContain(inputsWarning);
  expect(b.log).toContain(inputsWarning);
});

test('omits fully reverted files and fields; retains mixed bumps, consumer contracts and partial reverts', () => {
  using h = new History();
  const original = pkg('1.0.0');
  h.commit('first', { [manifest]: original, [source]: 'old' });
  h.tag(`${core}@1.0.0`);
  h.commit('feat: transient (#1)', {
    [source]: 'transient',
    [manifest]: pkg('1.0.0', core, { description: 'temporary' }),
  });
  h.commit('revert: transient (#2)', { [source]: 'old', [manifest]: original });
  const dev = {
    devDependencies: { tool: '^2' },
    scripts: { test: 'bun test' },
  };
  h.commit('chore: development only (#3)', {
    [manifest]: pkg('1.0.0', core, dev),
  });
  h.commit('chore: whitespace (#4)', {
    [manifest]: `${pkg('1.0.0', core, dev)}\n`,
  });
  const part = 'packages/core/src/partial.ts';
  h.commit('feat: partial (#5)', { [part]: 'a+b' });
  h.commit('revert: b (#6)', { [part]: 'a' });
  h.commit('chore(release): update engine (#7)', {
    [manifest]: pkg('1.0.1', core, { ...dev, engines: { bun: '>=1.4.5' } }),
  });
  h.commit('fix(server): mixed (#8)', {
    [manifest]: pkg('1.0.2', core, {
      ...dev,
      engines: { bun: '>=1.4.5' },
      keywords: ['mud'],
    }),
    'packages/core/src/mixed.ts': 'fix',
  });
  h.tag(`${core}@1.0.2`);
  const { notes } = h.generate(`${core}@1.0.2`, { '1.0.0': {}, '1.0.2': {} });
  expect(pulls(notes)).toEqual([5, 8, 6, 7]);
  expect(notes).toContain('可能包含部分回退');
  expect(notes).toContain('## 消费者契约');
  expect(notes).toContain('update engine（`engines`）');
  expect(notes).toContain('mixed（`keywords`）');
});

test('dependency-only summaries use sorted effective npm ranges, not lockfiles or workspace declarations', () => {
  using h = new History();
  for (const version of ['0.2.0', '0.3.0']) {
    h.commit('chore(release): bump', {
      'packages/connector-ws/package.json': pkg(version, ws, {
        dependencies: { [core]: 'workspace:^' },
      }),
    });
    h.tag(`${ws}@${version}`);
  }
  const tag = `${ws}@0.3.0`;
  const before = {
    dependencies: { z: '1', [core]: '^0.2.0' },
    peerDependencies: { a: '1' },
    devDependencies: { dev: '1' },
  };
  const after = {
    dependencies: { [core]: '^0.3.0' },
    optionalDependencies: { x: '2' },
    peerDependencies: { a: '2' },
    peerDependenciesMeta: { a: { optional: true } },
  };
  const { notes } = h.generate(tag, { '0.2.0': before, '0.3.0': after });
  expect(notes).toContain('仅依赖范围调整。');
  expect(notes.split('\n').filter((line) => line.startsWith('- '))).toEqual([
    '- 运行依赖 `@fokink/mud-core`：`^0.2.0` → `^0.3.0`',
    '- 运行依赖 `z`：删除 `1`',
    '- 可选依赖 `x`：新增 `2`',
    '- 对等依赖 `a`：`1` → `2`',
    '- 对等依赖元数据 `a`：新增 `{"optional":true}`',
  ]);
  expect(() =>
    h.generate(tag, {
      '0.2.0': before,
      '0.3.0': { dependencies: { [core]: 'workspace:^' } },
    }),
  ).toThrow('Invalid published npm range');
});

test('escapes untrusted subjects, deduplicates PRs and omits oversize entries without losing the link', () => {
  using h = new History();
  h.commit('initial', {
    [manifest]: pkg('1.0.0'),
    [source]: 'start',
    'packages/core/LICENSE': 'MIT',
  });
  h.tag(`${core}@1.0.0`);
  h.commit(
    'feat: @team <span> [link](url) `code` person@example.invalid (#1)',
    { [source]: 'feature' },
  );
  h.commit('fix: duplicate (#1)', { [source]: 'another edit' });
  h.commit(
    'perf: replace implementation (#2)\n\nBREAKING CHANGE: API changed',
    { [source]: 'changed' },
  );
  h.commit(`feat: ${'超'.repeat(11000)} (#3)`, { [source]: 'large' });
  h.commit('fix: small follow-up (#4)', {
    [source]: 'small',
    [manifest]: pkg('1.1.0', core, { files: ['src', 'other'] }),
  });
  h.tag(`${core}@1.1.0`);
  const { notes, log } = h.generate(`${core}@1.1.0`, {
    '1.0.0': {},
    '1.1.0': {},
  });
  expect(pulls(notes)).toEqual([2, 1, 4]);
  expect(notes).toContain('## 破坏性变更');
  expect(notes).not.toMatch(
    /@team|<span>|\[link\]|`code`|example\.invalid|duplicate|超/,
  );
  expect(notes).toContain('省略 1 项');
  expect(notes).toContain(
    '/compare/%40fokink/mud-core%401.0.0...%40fokink/mud-core%401.1.0',
  );
  expect(log).toContain(inputsWarning);
});
