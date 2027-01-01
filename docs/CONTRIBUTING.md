# CONTRIBUTING

## 开发环境

开发和验证使用 [.bun-version](../.bun-version) 指定的 Bun 版本。[package.json](../package.json) 的 `engines.bun` 声明最低版本，`@types/bun` 固定类型版本。以下命令均在仓库根目录执行。

1. 运行 `bun install --frozen-lockfile` 按锁文件安装依赖。
2. 运行 `git config --get core.hooksPath`，确认输出为 `.githooks`。若安装时使用了 `--ignore-scripts`，需手动运行 `git config core.hooksPath .githooks`。多个工作树可能共享配置，修改前先确认不会覆盖他人的设置。

### PostgreSQL 测试库

[PostgreSQL 后端测试](../packages/storage-postgres/tests/postgres-backend.test.ts)需要专用的 PostgreSQL 14+ 测试库；`MUD_TEST_POSTGRES_URL`、`.env.test`、权限和隔离要求见[测试指南](TESTING.md#输出子进程与系统能力)。不要使用业务库、提交真实配置或开启 `sh -x`、`set -x`。

## 开发与测试

开发约定见 [AGENTS.md](../AGENTS.md)。改动对外契约前核对[产品承诺](INVARIANTS.md)；涉及线格式、握手或协议语义时，同时核对[协议](PROTOCOL.md)。core 不预留兼容别名或双路径。

### 测试目录与入口

测试目录布局、测试文件约定、隔离规则和并发边界见[测试指南](TESTING.md)。全量测试请运行 `bun run test`（与 CI 一致），也可按需运行 `bun run test:unit` 或 `bun run test:integration`。这三个[脚本](../package.json)都通过 `--parallel` 并行执行测试文件；单独验证一个包时也请加上该选项，例如 `bun test ./packages/storage-sqlite/tests --parallel`。

直接运行 `bun test` 不会调用仓库的 `test` 脚本。Bun 1.4.5 默认串行执行测试文件（全量约需 30 秒或更久），`test.concurrent` 只让同一文件内的异步用例并发；入口差异和调试命令见[测试指南](TESTING.md#测试入口)。

运行完整测试需要 Linux 环境。Oxlint 要加载 TypeScript 规则，发布脚本的架构测试要调用 Node.js 的 `buffer.isUtf8` 和 `jq`，建议使用与 [Publish](../.github/workflows/publish.yml) 一致的 Node.js 24。`pidfd_open`、`/proc`、`SIGUSR2` 和其他集成环境要求见[测试指南](TESTING.md#输出子进程与系统能力)。

### 本地门禁

提交前运行 `sh scripts/ci.sh --skip-install`，依次检查格式、lint、类型和测试。[pre-commit](../.githooks/pre-commit) 也会运行[同一脚本](../scripts/ci.sh)。单独运行 `bun run test` 不能代替完整门禁；完整调试和报告用法见[测试指南](TESTING.md#门禁与调试)。

[CI](../.github/workflows/ci.yml) 必跑 PostgreSQL 测试。本地若跳过，需配置测试库后重跑，或核对同一提交的 CI 结果。

## 提交与 PR

提交和 PR 标题采用 Conventional Commits 格式 `<type>(<scope>): <中文主题>`，`scope` 可省略。允许的类型和长度见[标题检查脚本](../.github/scripts/check-title.ts)。破坏公共 API、线格式、接口签名或能力字段兼容性的变更，在类型或作用域后加 `!`，不得混入 `docs` 提交。

按 [PR 模板](../.github/PULL_REQUEST_TEMPLATE.md) 说明改动目的与结果、实际验证和未跑项、回退方式与影响范围。如有对应 issue，可用 `Closes #123` 或 `Refs #123` 关联。CI 未通过不合并。

五个公开包独立维护版本。首次配置发布权限、按批次发版及验证结果，见[发布到 npm](RELEASING.md)。
