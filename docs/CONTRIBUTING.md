# CONTRIBUTING

## 开发环境

开发和验证使用 [.bun-version](../.bun-version) 指定的 Bun 版本。[package.json](../package.json) 的 `engines.bun` 声明最低版本，`@types/bun` 固定类型版本。以下命令均在仓库根目录执行。

1. 运行 `bun install --frozen-lockfile` 按锁文件安装依赖。
2. 运行 `git config --get core.hooksPath`，确认输出为 `.githooks`。若安装时使用了 `--ignore-scripts`，需手动运行 `git config core.hooksPath .githooks`。多个工作树可能共享配置，修改前先确认不会覆盖他人的设置。

### PostgreSQL 测试库

[PostgreSQL 后端测试](../packages/storage-postgres/tests/postgres-backend.test.ts)需要专用的 PostgreSQL 14+ 测试库。会话默认隔离级别须为 `READ COMMITTED`，测试账号须能创建和删除测试表、终止自身连接。不要使用业务库。

将 `MUD_TEST_POSTGRES_URL` 设为测试库地址，或写入仓库根目录的 `.env.test` 供 Bun 测试自动加载。不要提交真实配置或开启 `sh -x`、`set -x`，以免泄露地址和凭据。

## 开发与测试

开发约定见 [AGENTS.md](../AGENTS.md)。改动对外契约前核对[产品承诺](INVARIANTS.md)；涉及线格式、握手或协议语义时，同时核对[协议](PROTOCOL.md)。core 不预留兼容别名或双路径。

### 测试目录

- `packages/<包>/src/` 只放包实现。测试可以引用实现，生产代码不得反向依赖测试目录、`bun:test` 或 `@fokink/mud-test-support`。
- 示例和基准的非测试代码也遵守此限制。为便于静态检查，不得使用 `require()` 或 `createRequire()`，`import()` 只接受字符串字面量，且不得指向共享测试包。仅[规则中列出的游戏基准文件](../.oxlintrc.json)可从共享测试包静态按名导入进程、行读取和计时工具。
- 包内用例放在同级 `tests/`，按 `src/` 的模块层级组织。`*.test.ts` 由 Bun 运行；`*.typecheck.ts` 只由类型检查验证。示例在各自的 `tests/` 下放用例，基准用例放在 `benchmarks/tests/`。
- `tests/support/` 放当前套件复用的辅助函数和装配逻辑；`tests/fixtures/` 放测试替身、数据和子进程入口。需要显式启动的夹具不要命名为 `*.test.ts`，避免 Bun 自动执行。跨包通用助手放在 [@fokink/mud-test-support](../packages/test-support/src/index.ts)，只以 `workspace:*` 声明在 `devDependencies` 中。
- 仓库级架构检查放在 [tests/architecture](../tests/architecture/)，跨包行为放在 [tests/integration](../tests/integration/)。框架核心测试不依赖真实数据库或网络；涉及真实实现的测试放在后端包、传输包或仓库级集成测试中。

全量测试请运行 `bun run test`（与 CI 一致），也可按需运行 `bun run test:unit` 或 `bun run test:integration`。这三个[脚本](../package.json)都通过 [`--parallel`](https://bun.com/docs/test/parallel) 并行执行测试文件。单独验证一个包时也请加上该选项，例如 `bun test ./packages/storage-sqlite/tests --parallel`。

直接运行 `bun test` 不会调用仓库的 `test` 脚本。Bun 1.4.5 默认串行执行测试文件（全量约需 30 秒或更久），`test.concurrent` 只让同一文件内的异步用例并发。

运行完整测试需要 Linux 环境。Oxlint 要加载 TypeScript 规则，发布脚本的架构测试要调用 Node.js 的 `buffer.isUtf8` 和 `jq`，建议使用与 [Publish](../.github/workflows/publish.yml) 一致的 Node.js 24。集成测试要求 `libc.so.6` 提供 [`pidfd_open`](../tests/integration/support/process-exit.ts)，内核支持该调用，且能读取 `/proc` 下相关进程的信息。若无法确认进程已退出并被回收，测试会明确报错，不会将其视为没有残留进程。[无房间表决](../examples/vote/README.md)和[自主通知](INTEGRATION.md#类型中立验证)用例还需要系统支持 `SIGUSR2`。

### 本地门禁

提交前运行 `sh scripts/ci.sh --skip-install`，依次检查格式、lint、类型和测试。[pre-commit](../.githooks/pre-commit) 也会运行[同一脚本](../scripts/ci.sh)。单独运行 `bun run test` 不能代替完整门禁。

[CI](../.github/workflows/ci.yml) 必跑 PostgreSQL 测试。本地若跳过，需配置测试库后重跑，或核对同一提交的 CI 结果。

## 提交与 PR

提交和 PR 标题采用 Conventional Commits 格式 `<type>(<scope>): <中文主题>`，`scope` 可省略。允许的类型和长度见[标题检查脚本](../.github/scripts/check-title.ts)。破坏公共 API、线格式、接口签名或能力字段兼容性的变更，在类型或作用域后加 `!`，不得混入 `docs` 提交。

按 [PR 模板](../.github/PULL_REQUEST_TEMPLATE.md) 说明改动目的与结果、实际验证和未跑项、回退方式与影响范围。如有对应 issue，可用 `Closes #123` 或 `Refs #123` 关联。CI 未通过不合并。

五个公开包独立维护版本。首次配置发布权限、按批次发版及验证结果，见[发布到 npm](RELEASING.md)。
