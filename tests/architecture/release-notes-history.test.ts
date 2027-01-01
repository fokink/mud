import { expect, test } from 'bun:test';
import {
  type Files,
  History,
  core,
  manifest,
  pkg,
  pulls,
  web,
  ws,
} from './release-history.ts';

// Only these four packages existed at the 0.1.0 and 0.1.1 releases in #16 and #23.
const historicalDirs = [
  'core',
  'connector-ws',
  'storage-sqlite',
  'storage-postgres',
];
const staged = {
  '0.0.0-stage': {
    stub: true,
    description: 'Temporary package placeholder for staged publishing',
  },
};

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
