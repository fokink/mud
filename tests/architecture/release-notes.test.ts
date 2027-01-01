import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  compareVersions,
  semver,
} from '../../.github/scripts/release-notes.ts';

// Only these four packages existed at the 0.1.0 and 0.1.1 releases in #16 and #23.
const historicalDirs = [
  'core',
  'connector-ws',
  'storage-sqlite',
  'storage-postgres',
];
const core = '@fokink/mud-core';
const ws = '@fokink/mud-connector-ws';
const repo = 'fokink/mud';
const api = `https://api.github.com/repos/${repo}`;
const web = `https://github.com/${repo}`;
const entry = join(import.meta.dir, '../../.github/scripts/release-notes.ts');
const preload = join(import.meta.dir, 'fixtures/release-http.ts');
const bun = [process.execPath, '--no-install', '--no-env-file'];
const manifest = 'packages/core/package.json';
const source = 'packages/core/src/index.ts';
const staged = {
  '0.0.0-stage': {
    stub: true,
    description: 'Temporary package placeholder for staged publishing',
  },
};

type Files = Record<string, string | null>;
type Metadata = Record<string, unknown>;
type Inventory = Record<string, Metadata>;
type Scenario = {
  body?: string;
  previous?: { tag: string; sha: string; conclusion?: string | null };
};

function pkg(version: string, name = core, extra: Metadata = {}) {
  return JSON.stringify({
    name,
    version,
    files: ['src'],
    main: './src/index.ts',
    exports: { '.': './src/index.ts' },
    ...extra,
  });
}

function runs(sha: string, tag: string, conclusion: string | null) {
  return {
    total_count: 1,
    workflow_runs: [
      {
        id: 42,
        run_attempt: 1,
        head_sha: sha,
        head_branch: tag,
        display_title: `Publish refs/tags/${tag}`,
        repository: { full_name: repo },
        event: 'push',
        path: '.github/workflows/publish.yml',
        status: conclusion === null ? 'queued' : 'completed',
        conclusion,
      },
    ],
  };
}

// Isolate cwd, refs, identity, hooks and credentials even under `bun test --parallel`.
// A local origin exercises the same fetch and main reachability checks as CI.
class History {
  readonly dir = mkdtempSync(join(tmpdir(), 'release-notes-'));
  readonly env = {
    PATH: process.env.PATH,
    HOME: this.dir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };

  constructor() {
    this.git('init', '-q', '-b', 'main');
    this.git('remote', 'add', 'origin', '.');
  }

  [Symbol.dispose]() {
    rmSync(this.dir, { recursive: true, force: true });
  }

  git(...args: string[]) {
    return execFileSync('git', args, {
      cwd: this.dir,
      env: this.env,
      encoding: 'utf8',
    }).trim();
  }

  commit(subject: string, files: Files) {
    for (const [path, contents] of Object.entries(files)) {
      const file = join(this.dir, path);
      if (contents === null) rmSync(file);
      else {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, contents);
      }
    }
    this.git('add', '-A');
    this.git('commit', '-qm', subject);
    return this.git('rev-parse', 'HEAD');
  }

  tag(tag: string, annotated = false) {
    this.git('tag', ...(annotated ? ['-a', '-m', 'release'] : []), tag);
  }

  generate(tag: string, published: Inventory, scenario: Scenario = {}) {
    const sha = this.git('rev-parse', 'HEAD');
    const name = tag.slice(0, tag.lastIndexOf('@'));
    const versions = Object.fromEntries(
      Object.entries(published).map(([version, fields]) => [
        version,
        { name, version, ...fields },
      ]),
    );
    const runURL = (commit: string) =>
      `${api}/actions/workflows/publish.yml/runs?event=push&head_sha=${commit}&per_page=100&page=1`;
    const routes: [string, unknown][] = [
      [runURL(sha), runs(sha, tag, 'success')],
      [
        `${api}/actions/runs/42/attempts/1/jobs?per_page=100&page=1`,
        {
          total_count: 1,
          jobs: [
            {
              id: 75,
              run_id: 42,
              run_attempt: 1,
              head_sha: sha,
              name: 'publish',
              status: 'completed',
              conclusion: 'success',
            },
          ],
        },
      ],
      [
        `https://registry.npmjs.org/${name.replaceAll('/', '%2f')}`,
        { name, versions },
      ],
      [
        `${api}/releases/tags/${encodeURIComponent(tag)}`,
        scenario.body === undefined
          ? null
          : { tag_name: tag, body: scenario.body },
      ],
    ];
    if (scenario.previous) {
      const prev = scenario.previous;
      routes.push([
        runURL(prev.sha),
        prev.conclusion === undefined
          ? { total_count: 0, workflow_runs: [] }
          : runs(prev.sha, prev.tag, prev.conclusion),
      ]);
    }
    const output = join(this.dir, '.git', 'output');
    writeFileSync(output, '');
    const result = Bun.spawnSync({
      cmd: [...bun, '--preload', preload, entry],
      cwd: this.dir,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 10_000,
      env: {
        ...this.env,
        GITHUB_REPOSITORY: repo,
        GITHUB_REF_NAME: tag,
        GITHUB_REF: `refs/tags/${tag}`,
        GITHUB_SHA: sha,
        GH_TOKEN: 'fixture',
        GITHUB_OUTPUT: output,
        FIXTURE_ROUTES: JSON.stringify(routes),
      },
    });
    const text = readFileSync(output, 'utf8');
    if (result.exitCode !== 0) {
      expect(text).toBe('');
      throw new Error(result.stderr.toString());
    }
    const outputs = Object.fromEntries(
      text
        .trimEnd()
        .split('\n')
        .map((line) => {
          const i = line.indexOf('=');
          return [line.slice(0, i), line.slice(i + 1)];
        }),
    );
    expect(text.split('\n')).toHaveLength(5);
    expect(outputs.package).toBe(name);
    expect(outputs.sha).toBe(sha);
    const notes = Buffer.from(outputs.notes, 'base64').toString();
    expect(Buffer.byteLength(notes)).toBeLessThanOrEqual(32768);
    const [marker, ...lines] = notes.split('\n');
    expect(lines.pop()).toBe('<!-- /package-notes -->');
    const digest = createHash('sha256').update(lines.join('\n')).digest('hex');
    expect(marker).toBe(
      `<!-- package-notes:v1 base=${outputs.base} sha=${sha} digest=${digest} -->`,
    );
    return { notes, base: outputs.base, log: result.stderr.toString() };
  }
}

function pulls(notes: string) {
  return [
    ...notes.matchAll(
      /\[#[0-9]+\]\(https:\/\/github.com\/fokink\/mud\/pull\/(\d+)\)/g,
    ),
  ].map(([, id]) => Number(id));
}

// The CI and Publish test jobs use shallow clones. Replay the recorded subjects
// and representative changed paths, not the checkout's mutable refs or network.
const firstChanges = [
  [
    'fix(portal): 避免切换失败时向控制端返回内部异常信息 (#1)',
    'benchmarks/game/switch/portal.ts',
  ],
  [
    'ci(security): 在合并队列中强制检查 CodeQL 告警 (#2)',
    '.github/workflows/codeql.yml',
  ],
  ['ci: 拆分 PR 标题检查并取消主分支常规 CI (#3)', '.github/workflows/ci.yml'],
  [
    'ci: 使用 GitHub Runner 预装的 PostgreSQL 运行测试 (#4)',
    '.github/workflows/ci.yml',
  ],
  [
    'test: 新增无房间表决与观测行为回归用例 (#5)',
    'packages/core/tests/server/server-process.shutdown.work.test.ts',
  ],
  [
    'refactor(server)!: 统一请求与内部工作执行并分阶段释放资源 (#6)',
    'packages/core/src/server/dispatcher.ts',
  ],
  [
    'feat(ipc)!: 增加运行许可、自主通知与代际额度 (#7)',
    'packages/core/src/ipc/protocol.ts',
  ],
  ['test: 验证双示例类型中立与信号触发提交后通知 (#8)', 'docs/INTEGRATION.md'],
  [
    'refactor(core): 清理旧路径并补齐发布回退与验收说明 (#9)',
    'packages/core/src/ipc/protocol.ts',
  ],
  [
    'fix(vote): 防止计票越界并限制订阅租约与快照容量 (#10)',
    'examples/vote/server.ts',
  ],
  [
    'fix(server): 限制未实际收尾的客户端请求尝试数 (#11)',
    'packages/core/src/server/dispatcher.ts',
  ],
  [
    'fix(server): 修复激活重入关闭后继续启动 (#14)',
    'packages/core/src/server/server-process.ts',
  ],
  [
    'fix(test): 修复 waitForFile 漏唤醒 (#13)',
    'tests/integration/support/two-process-harness.ts',
  ],
  ['docs(benchmarks): 补记尾延迟复测结论 (#15)', 'benchmarks/README.md'],
  [
    'test(integration): 补强 type-neutral 测试并澄清容量说明 (#12)',
    'tests/integration/type-neutral.test.ts',
  ],
];

function historicalManifests(version: string, keywords: boolean) {
  const files: Files = {};
  for (const dir of historicalDirs) {
    files[`packages/${dir}/package.json`] = pkg(version, `@fokink/mud-${dir}`, {
      ...(dir === 'core' ? {} : { dependencies: { [core]: 'workspace:^' } }),
      ...(keywords ? { keywords: ['bun', 'mud'] } : {}),
    });
  }
  return files;
}

test('replays the eight 0.1.0/0.1.1 package histories, not the repository changelog', () => {
  using h = new History();
  const initial: Files = {};
  const bootstrap = historicalManifests('0.1.0', false);
  for (const dir of historicalDirs) {
    initial[`packages/${dir}/src/index.ts`] = 'initial';
    initial[`packages/${dir}/package.json`] = JSON.stringify({
      name: `mud-framework-${dir}`,
      version: '0.0.0',
      private: true,
    });
    bootstrap[`packages/${dir}/README.md`] = dir;
    bootstrap[`packages/${dir}/LICENSE`] = 'MIT';
  }
  const root = h.commit('Initial commit', initial);
  for (const [subject, path] of firstChanges)
    h.commit(subject, { [path]: subject });
  h.commit('chore(release): 配置 @fokink npm 公开发布 (#16)', bootstrap);
  for (const dir of historicalDirs) h.tag(`@fokink/mud-${dir}@0.1.0`);
  for (const dir of historicalDirs) {
    const tag = `@fokink/mud-${dir}@0.1.0`;
    const first = h.generate(tag, {
      ...staged,
      '0.1.0': dir === 'core' ? {} : { dependencies: { [core]: '^0.1.0' } },
    });
    expect(first.base).toBe('root');
    expect(first.notes).toContain(
      `[${root.slice(0, 7)}](${web}/commit/${root})`,
    );
    expect(first.notes).toContain(
      `[本包源码树](${web}/tree/%40fokink/mud-${dir}%400.1.0/packages/${dir})`,
    );
    expect(first.notes).not.toContain('/compare/');
    expect(pulls(first.notes).toSorted((a, b) => a - b)).toEqual(
      dir === 'core' ? [6, 7, 9, 11, 14, 16] : [16],
    );
  }

  h.commit('fix(test): 延长 core-boundary 主用例超时并加慢路径进度 (#17)', {
    'tests/architecture/core-boundary.test.ts': 'test',
  });
  h.commit('fix(release): 补充发布队列顺序说明并拒绝控制字符参数 (#18)', {
    'scripts/bump-version.sh': 'script',
  });
  h.commit(
    'test(architecture): 为 core-boundary 慢路径进度增加可注入时钟测试 (#19)',
    { 'tests/architecture/core-boundary.test.ts': 'clock' },
  );
  h.commit(
    'chore(release): 为公开包补充 npm keywords (#22)',
    historicalManifests('0.1.0', true),
  );
  h.commit('feat(release): 发布成功后自动创建 GitHub Release (#21)', {
    '.github/workflows/publish.yml': 'workflow',
  });
  h.commit('test(architecture): 增加发布配置一致性校验 (#20)', {
    'tests/architecture/release-config.test.ts': 'test',
  });
  h.commit('chore(release): 发布 0.1.1 (#23)', {
    ...historicalManifests('0.1.1', true),
    'bun.lock': 'bump',
  });
  for (const dir of historicalDirs) h.tag(`@fokink/mud-${dir}@0.1.1`);
  for (const dir of historicalDirs) {
    const name = `@fokink/mud-${dir}`;
    const next = h.generate(`${name}@0.1.1`, {
      ...staged,
      '0.1.0': dir === 'core' ? {} : { dependencies: { [core]: '^0.1.0' } },
      '0.1.1': dir === 'core' ? {} : { dependencies: { [core]: '^0.1.1' } },
    });
    expect(next.base).toBe(`${name}@0.1.0`);
    expect(pulls(next.notes)).toEqual([22]);
    expect(next.notes).toContain('本包 `src/` 无变化。');
    expect(next.notes).toContain('## 文档与包元数据');
    expect(next.notes).toContain('补充 npm keywords（`keywords`）');
    expect(next.notes).not.toContain('发布 0.1.1');
    expect(next.notes).toContain(
      `[仓库完整差异（含其他包）](${web}/compare/%40fokink/mud-${dir}%400.1.0...%40fokink/mud-${dir}%400.1.1)`,
    );
    if (dir === 'core') expect(next.notes).not.toContain('## 直接依赖');
    else
      expect(next.notes).toContain(
        '运行依赖 `@fokink/mud-core`：`^0.1.0` → `^0.1.1`',
      );
  }
}, 20_000);

test('the first Telnet release includes only its own history and published core range', () => {
  using h = new History();
  h.commit('feat: existing packages (#1)', historicalManifests('0.1.1', true));
  h.tag(`${ws}@0.1.1`);
  const name = '@fokink/mud-connector-telnet';
  const tag = `${name}@0.1.0`;
  h.commit('feat: add Telnet (#2)', {
    'packages/connector-telnet/package.json': pkg('0.1.0', name, {
      dependencies: { [core]: 'workspace:^' },
    }),
    'packages/connector-telnet/src/index.ts': 'transport',
    'packages/connector-telnet/LICENSE': 'MIT',
  });
  h.tag(tag);
  const { base, notes } = h.generate(tag, {
    '0.1.0': { dependencies: { [core]: '^0.1.1' } },
  });
  expect(base).toBe('root');
  expect(pulls(notes)).toEqual([2]);
  expect(notes).toContain('运行依赖 `@fokink/mud-core`：新增 `^0.1.1`');
  expect(notes).toContain(
    `[本包源码树](${web}/tree/%40fokink/mud-connector-telnet%400.1.0/packages/connector-telnet)`,
  );
});

test('0.1.2 ignores the staged npm placeholder but requires every real lower version to have a tag', () => {
  using h = new History();
  for (const version of ['0.1.0', '0.1.1', '0.1.2']) {
    h.commit('chore: bump', { [manifest]: pkg(version) });
    h.tag(`${core}@${version}`);
  }
  const tag = `${core}@0.1.2`;
  const versions = { ...staged, '0.1.0': {}, '0.1.1': {}, '0.1.2': {} };
  expect(h.generate(tag, versions).base).toBe(`${core}@0.1.1`);
  expect(() => h.generate(tag, { ...versions, '0.1.2-rc.1': {} })).toThrow(
    'Missing ancestor tag for npm versions: 0.1.2-rc.1',
  );
  expect(() => h.generate(tag, { ...versions, '0.0.0-stage': {} })).toThrow(
    'Missing ancestor tag for npm versions: 0.0.0-stage',
  );
});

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
  h.commit('initial', { [manifest]: pkg('1.0.0'), [source]: 'start' });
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
  expect(log).toContain('::warning::Review package inputs');
});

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
