# 测试指南

本文说明仓库测试的入口、目录、隔离约定、并发边界、耗时来源和调试方式。命令均从仓库根目录执行。核对基线：`main` `0ee8688`，Bun `1.4.5`；测试耗时会随机器、负载和测试库配置变化，文中的耗时仅作当前基线的参考。

## 测试入口

仓库使用 Bun 的文件级并行，而不是把所有用例默认改成文件内并发。入口定义在 [`package.json`](../package.json)，CI 通过 [`scripts/ci.sh`](../scripts/ci.sh) 使用同一入口：

| 目的           | 命令                       | 说明                                                                              |
| -------------- | -------------------------- | --------------------------------------------------------------------------------- |
| 全量测试       | `bun run test`             | 等价于 `bun test --parallel`，与 CI 一致；当前基线全量约 5.7 秒。                 |
| 单元与架构测试 | `bun run test:unit`        | 测试 `packages`、`tests/architecture`、`examples` 和 `benchmarks`，并行执行文件。 |
| 集成测试       | `bun run test:integration` | 测试 `tests/integration`，并行执行文件；需要满足集成环境要求。                    |

单独跑包、目录或文件时也显式加 `--parallel`，例如：

```sh
bun test ./packages/core/tests --parallel
bun test ./tests/architecture --parallel
bun test ./tests/integration/minimal-client.test.ts --parallel
```

不要把裸 `bun test` 当作 `bun run test` 的缩写：它不会调用仓库的 `test` 脚本。Bun `1.4.5` 在未指定并行选项时默认串行执行测试文件，全量通常约 30 秒或更久；`test.concurrent` 只影响同一文件中的异步用例。`--parallel` 才会并行调度测试文件，并隐含文件级隔离；不要为追求速度添加 `--no-isolate`。

### 文件内并发选项

- `--concurrent` 把文件中的普通测试都按 `test.concurrent` 调度；仓库默认不启用，也不应作为全局提速开关。
- `test.concurrent` 和 `test.concurrent.each` 只适合明确满足[并发规则](#并发规则)的用例。
- `--max-concurrency` 控制一个测试文件内同时运行的异步用例数，默认是 `20`。它不是跨 worker 的全局资源信号量；试点先使用 `--max-concurrency=2`。
- `--parallel` 控制文件 worker 数，默认按 CPU 核数决定。它与 `--max-concurrency` 是两层不同的并发度，不能用后者代替前者。

## 测试布局与文件约定

- `packages/<包>/tests/`：包级测试，按实现模块的层级组织；`packages/<包>/src/` 只放生产实现。
- `tests/support/`：仓库级测试辅助；按具体套件划分的辅助目前位于 `tests/integration/support/`。
- `tests/fixtures/`：仓库级测试替身和夹具；架构与集成套件的专用夹具分别位于 `tests/architecture/fixtures/` 和 `tests/integration/fixtures/`。
- `tests/architecture/`：仓库结构、发布脚本和边界规则的架构测试。
- `tests/integration/`：跨包、真实进程、传输和数据库等集成测试。
- `benchmarks/tests/`：基准工具及其协议、负载和统计测试；基准运行入口在 `benchmarks/`。
- `examples/*/tests/`：示例的测试，示例的非测试代码仍不得依赖测试目录或共享测试包。

`*.test.ts` 是 Bun 测试运行器发现并执行的用例文件；`*.typecheck.ts` 只由 TypeScript 类型检查验证，不是 Bun 测试。需要显式启动的夹具不要使用 `*.test.ts` 后缀，避免被测试运行器自动执行。

跨包的测试辅助集中在 [`@fokink/mud-test-support`](../packages/test-support/src/index.ts)，它只作为 workspace `devDependencies` 使用，不发布为生产依赖。生产代码不得反向依赖测试目录、`bun:test` 或 `@fokink/mud-test-support`；测试辅助也不能被生产入口导入。相关静态边界由架构测试和 lint 规则检查。

## 写测试时的隔离规则

并行 worker 只隔离测试文件的全局对象和模块注册表，不能隔离操作系统端口、文件系统、CPU、文件描述符、PostgreSQL 连接或同一文件内的共享状态。因此每个测试必须自行拥有并清理资源：

- 网络监听使用 `127.0.0.1:0`（或等价的动态端口），从监听器取得实际端口；不要在测试之间约定固定端口。
- 文件和数据库目录使用 `mkdtemp` 创建独立临时目录；用例结束后删除目录和临时表。
- 每个用例创建自己的实例、连接、进程和观察器。无论成功、断言失败还是超时，都要在 `finally` 中关闭连接、停止子进程、清理定时器并等待退出完成。
- 不要依赖共享模块状态、全局 `process.env`、全局 `cwd`、全局 spy/mock 或共享数据库表。需要改动这些全局对象时，应把用例保持串行并完整恢复；仅使用 `beforeEach`/`afterEach` 不等于获得每例独立的全局环境。

### 假时钟

使用 [`packages/test-support/src/timing.ts`](../packages/test-support/src/timing.ts) 提供的 `withFakeTimers`、`advanceTimersByTime` 和 `nextTurn`，不要在各测试中复制时钟接管和恢复逻辑。`withFakeTimers` 会在失败路径清理并恢复真实时钟；`sleep` 会跟随当前活动的时钟。

假时钟是进程级共享状态，`withFakeTimers` 带有互斥检查；同一测试文件中的假时钟用例不要使用 `test.concurrent`。`nextTurn` 用于让异步工作先挂起或让计时器回调完成，推进时钟后按需再次让出一轮。需要验证真实时间窗口时不要用假时钟替代目标行为，也不要因并发而删除资源清理。

### 输出、子进程与系统能力

- Bun 并行 worker 在 TTY 下会强制 `FORCE_COLOR=1`。不要用 `console.log` 的 ANSI 颜色或带颜色的日志做断言；断言原始 stdout/stderr，或在子进程环境中显式设置颜色策略。
- 需要验证子进程时，保留 stdout/stderr 的排空和退出确认；不要只发送终止信号就结束测试。涉及 Linux 进程回收的用例需要 `pidfd_open`、`/proc` 等系统能力，测试应明确报告无法确认退出的情况。
- [投票示例](../examples/vote/README.md)和相关集成用例需要 `SIGUSR2`。在不支持该信号语义的环境中不要把跳过当成通过。
- 集成测试需要 Linux。PostgreSQL 后端测试需要 PostgreSQL 14+ 测试库，会话使用 `READ COMMITTED`，测试账号需要创建、删除测试表并终止自身连接的权限；不得使用业务库。
- 通过 `MUD_TEST_POSTGRES_URL` 指定测试库，或把它写入仓库根目录的 `.env.test` 供 Bun 自动加载。不要提交真实地址、凭据，也不要使用 `sh -x` 或 `set -x`。CI 会启动 PostgreSQL 并运行这部分测试，不能因为本地未配置而把 CI 必跑的测试从门禁中移除。

## 并发规则

### 适合并发的用例

只有同时满足以下条件的 A 类用例，才考虑 `test.concurrent` 或 `test.concurrent.each`：每例拥有独立资源，主要等待独立 I/O，且不会修改进程级共享对象、全局时钟、全局环境或共享夹具。先在一个明确的文件或分组中试点，并以 `--max-concurrency=2` 运行；确认资源余量、失败归属、退出清理和墙钟收益后再扩大范围。

```sh
bun test ./path/to/isolated.test.ts --parallel --max-concurrency=2
```

已有独立端口、临时目录、子进程和结果目录的负载场景可以重叠独立窗口；PR #52 已将 generator 的独立场景改为文件内并发。并发改动仍需按正常门禁验证，不要把一次成功运行当成资源容量证明。

### 保持串行的用例

以下 C 类用例保持普通 `test` 串行：使用假时钟或共享模块状态，修改全局环境/cwd/spy/mock，依赖注册或执行顺序，断言时序边界或测量窗口，复用共享夹具或数据库，或验证进程级信号/错误观察器。把用例放进不同 `describe` 或依赖 hooks 不能隔离这些状态；需要并发时先重构为每例独立资源，再单独试点。

不要启用全局 `--concurrent`。共享状态文件可先按隔离边界拆分、将独立的 A 类用例改造并验证，再评估剩余部分；不要为并发删除顺序断言、缩短真实窗口或放宽清理。

### 并发结果的判读

Bun `1.4.5` 的 JUnit reporter 对成组并发用例可能把逐例断言数记录为 `0`，即使控制台已执行断言并且用例通过。此时以控制台断言、退出码、失败项和用例名称为准，并保留 JUnit 的时长和失败信息。脱离测试 Promise 的拒绝会作为全局 `error`，不一定归属于发起它的用例；必须查看进程输出，不能只看 JUnit 的 failure 数。

Bun 的快照匹配器不支持并发测试。使用快照或依赖全局快照状态的文件保持串行；不要仅因 `--max-concurrency=1` 暂时通过就把并发标记视为安全。

## 慢测试与时间窗口

串行全量基线中，11 个耗时超过 1 秒的用例约占全部用例的 0.44%，却占测试时间约 65.5%。主要原因是有意保留的行为窗口：

- `benchmarks/tests/game/load/generator.test.ts` 的 9 个场景包含约 1 秒测量窗口和 2 秒事件排空；排空用于接收在途尾帧、晚到帧和重复帧。
- `tests/integration/minimal-client.test.ts` 包含一次无响应握手的真实 5 秒超时断言；这验证生产默认超时，不是无效的等待。
- `benchmarks/tests/game/switch/probe.test.ts` 包含约 2 秒运行窗口和 1 秒排空，用于核对乱序、重复和缺失尾帧。

不要缩短真实测量窗口、生产基准时长或用于验证默认值的超时来追求本地速度。优先让拥有独立资源的窗口重叠；PR #52 已完成 generator 场景的并发化。若要把默认值断言拆成短夹具，先评估其是否仍覆盖真实默认配置和端到端行为，再决定是否保留一个真实窗口测试。

## 门禁与调试

### 提交前门禁

首次或依赖变更后使用锁文件安装：

```sh
bun install --frozen-lockfile
```

提交前运行与 CI 相同的门禁：

```sh
sh scripts/ci.sh --skip-install
```

脚本依次运行 `bun run fmt:check`、`bun run lint`、`bun run typecheck` 和 `bun run test`。`.githooks/pre-commit` 也会调用这组门禁；PR checks 必须通过，CI 同时执行 PostgreSQL 测试。只跑 `bun run test` 不能代替完整门禁。

PR/提交标题可用以下命令预先检查：

```sh
bun .github/scripts/check-title.ts 'docs: 更新测试指南'
```

### 单例复现与报告

先用路径和名称缩小范围，再恢复同一文件的完整组合确认是否由交错引起：

```sh
bun test tests/integration/minimal-client.test.ts --parallel -t 'handshake'
bun test packages/core/tests/portal/connection-layer.events.test.ts --parallel --rerun-each=3
```

`--rerun-each=3` 会重复运行每个选中的测试文件，适合发现偶发失败；它不是替代隔离分析的修复。查看慢文件和调度顺序时可写入每文件计时：

```sh
mkdir -p .tmp
bun test ./tests/architecture --parallel --timings=.tmp/test-timings.json
```

需要机器可读的 JUnit 报告时：

```sh
mkdir -p .tmp
bun test ./tests/architecture --parallel \
  --reporter=junit --reporter-outfile=.tmp/architecture.xml
```

并发用例的 JUnit 断言计数可能为零，按[并发结果的判读](#并发结果的判读)同时核对控制台和退出码。调试期间可使用 `--timeout=<毫秒>` 或 `--bail=<数量>` 缩小反馈范围，但不要用更短的 runner 超时替换生产行为窗口；最终仍应运行完整门禁。

更多开发环境、钩子和提交约定见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。
