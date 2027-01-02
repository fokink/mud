# 测试指南

先用一句话写出用例名，说明**触发条件、操作和预期结果**。例如「没有收到 `close` 事件时，`client.close()` 应等到超时才完成」。只检查最终完成，会漏掉提前返回的错误，所以还要[在到期前做一次断言](#用假时钟验证超时边界)。

写回归测试时，先在旧代码上复现问题，确认失败的是目标断言，再用同一用例验证修复。

## 选择测试文件

- 测一个包，在 `packages/<包>/tests/` 下按 `src/` 的模块层级放置用例。core 测试用[内存后端](../packages/core/tests/fixtures/memory-backend.ts)等替身，不依赖真实网络和数据库；要验证真实实现，就把测试放到对应的传输包或存储包。
- 测跨包协作或完整进程链路，放在 [tests/integration/](../tests/integration/)；检查依赖边界、目录或发布规则，放在 [tests/architecture/](../tests/architecture/)。
- 测示例，放在 `examples/<示例>/tests/`；测基准工具，放在 [benchmarks/tests/](../benchmarks/tests/)。

运行时行为写在 `*.test.ts`，从 `bun:test` 导入 `test` 和 `expect`。只验证类型约束时用 `*.typecheck.ts`，由 TypeScript 检查，Bun 不执行。可参考[存储类型用例](../packages/core/tests/storage/types.typecheck.ts)，同时写出合法调用和预期编译失败的调用。

包内的辅助文件按复用范围放置：

- 只供同一主题的测试使用时，放在用例所在目录，按主题命名为 [`*.support.ts`](../packages/core/tests/portal/connection-layer.events.support.ts) 或 [`*.helpers.ts`](../packages/storage-postgres/tests/postgres-backend.helpers.ts)。
- 跨主题复用的装配逻辑和辅助函数移到 [tests/support/](../packages/core/tests/support/)，通用替身、测试数据和子进程入口放在 [tests/fixtures/](../packages/core/tests/fixtures/)。集成套件有自己的 [support/](../tests/integration/support/) 和 [fixtures/](../tests/integration/fixtures/)。

辅助文件和显式启动的夹具不要命名为 `*.test.ts`，否则 Bun 会自动执行它们。

不要为绕过 lint 移动文件。只有下一轮依赖上一轮的结果时，才可在对应的 `await` 上一行写 `// oxlint-disable-next-line eslint/no-await-in-loop -- 原因`，说明并行会破坏什么。

跨包复用的辅助函数放在 [`@fokink/mud-test-support`](../packages/test-support/src/index.ts)，只以 `workspace:*` 声明在 `devDependencies` 中。生产代码和示例的非测试代码不得依赖测试目录、`bun:test` 或共享测试包。基准的非测试代码中，只有 [lint 规则](../.oxlintrc.json)列出的文件可按名静态导入指定工具。

为便于静态检查，示例和基准的非测试代码不得使用 `require()` 或 `createRequire()`；[动态 `import()`](../tests/architecture/restrict-test-support-imports.ts) 只接受字符串字面量，且不得指向共享测试包。

## 让每个用例都能单独运行

每例创建自己的实例、连接、子进程和观察器。不要让前一个用例负责准备数据，也不要假设另一个文件还没开始运行。

- **普通回环监听**：绑定 `127.0.0.1:0`，把监听器返回的实际端口传给客户端。不要先找空闲端口再绑定，以免被别的用例抢占。
- **高密度网络测试**：`port: 0` 避免了先找空闲端口再绑定的竞争，但同一网络命名空间内，`TIME_WAIT` 和 `LISTEN` 仍可能占满同一地址的临时端口区间。重复批次优先按作业隔离网络命名空间，或避免在同一宿主、同一区间叠跑。CI 可记录端口区间、占用的不同端口数和连接状态；不要用固定端口、重试、吞错或 `reusePort` 掩盖耗尽。
- **重绑同一端口**：验证 [`EADDRINUSE` 后重试](../packages/connector-telnet/tests/telnet-transport.lifecycle.test.ts)等场景时，各次绑定都用 [`rebindHostname()`](../packages/test-support/src/process.ts) 返回的同一地址。它依赖 Linux 的 `127/8` 回环路由，按 PID 生成独立地址，避免并行测试进程抢占刚释放的端口。
- **文件和数据**：用 `mkdtemp` 为每例创建临时目录。SQLite 可直接用 [tempDatabase](../packages/test-support/src/temp-db.ts)，关库后调用 `remove()`。不要共享数据库表或结果目录。
- **全局状态**：不要共享可变的模块变量、`process.env`、工作目录（`cwd`）、spy 或 mock。优先给子进程单独传 `env` 和 `cwd`。必须改全局状态时，保持串行并恢复原值；`beforeEach`、`afterEach` 只是钩子，不会隔离全局状态。

取得资源后立即进入 `try`，在 `finally` 中移除监听器、清除定时器、关闭连接和进程，等清理完成再删除临时文件。成功、断言失败和等待超时都要走这条路径。为异步等待设定比测试本身更短的期限，给清理留出时间；[withDeadline](../packages/test-support/src/assertions.ts) 只限制等待，不会取消底层操作。

## 控制异步操作的先后

先注册监听器，再触发动作，最后 `await` 结果并断言。比如[等待 WebSocket 关闭](../packages/test-support/tests/ws-client.test.ts)时，先监听 `close` 再调用 `socket.close()`，否则可能错过事件。没有事件可等时，在期限内[检查具体条件](../packages/connector-ws/tests/support/ws-transport.ts)，不要靠固定的 `sleep` 猜测操作已经完成。

### 用假时钟验证超时边界

从 `@fokink/mud-test-support` 导入[时钟工具](../packages/test-support/src/timing.ts)。先启动操作，推进时间后再等它完成；如果一开始就 `await client.close()`，测试会卡在尚未触发的定时器上。

下面复用[游戏客户端测试](../examples/game-slice/tests/client-lib.test.ts)中的导入和 `withClient` 夹具。让模拟的 WebSocket 不发出 `close` 事件，检查真实客户端在到期前一毫秒和到期时的状态：

```ts
test('close waits until its deadline without a close event', async () => {
  await withFakeTimers(async () => {
    await withClient(async (client) => {
      const closing = client.close();
      await advanceTimersByTime(CLOSE_WAIT_MS - 1);
      expect(Bun.peek.status(closing)).toBe('pending');

      await advanceTimersByTime(1);
      expect(Bun.peek.status(closing)).toBe('fulfilled');
      await closing;
    });
  });
});
```

`advanceTimersByTime` 会给异步代码机会注册定时器并处理回调；只想让出一轮、不推进时间时用 `await nextTurn()`。

假时钟是进程级共享状态。`withFakeTimers` 在退出时清理定时器并恢复真实时钟，互斥检查会拒绝重复接管。不要嵌套使用，也不要把假时钟用例标为并发。

### 保留真实时间窗口

如果测的就是[默认握手超时](../tests/integration/minimal-client.test.ts)或真实负载的测量与排空窗口，不要用假时钟代替，也不要为了提速缩短窗口或生产默认超时。优先让[彼此独立的场景](#判断能否并发)重叠运行。把默认值检查拆成配置断言和短超时用例前，先确认谁来验证真实调用链确实使用了这个默认值。

## 测试真实进程和数据库

### 子进程与信号

- 子进程启动后就同时排空管道中的 stdout、stderr 并等待 `child.exited`，避免管道写满导致双方互等。可参考[最小客户端的 `runClient`](../tests/integration/minimal-client.test.ts)。失败或超时时，在 `finally` 中终止仍在运行的进程并确认退出；发出信号不等于进程已经退出。
- 在 TTY 下，Bun 并行运行测试时可能设置 `FORCE_COLOR=1`。不要匹配 `console.log` 的彩色输出。用 [`process.stdout.write`](../packages/core/tests/ipc/bun-child.test.ts) 写出原始值，或在[子进程环境](../packages/storage-sqlite/tests/storage-contract.test.ts)中显式关闭颜色。
- Linux 上验证进程回收时，复用[退出观察器](../tests/integration/support/process-exit.ts)。需要可读的 `/proc`，以及 `libc.so.6` 和内核支持的 `pidfd_open`。无法确认回收时应报错。[无房间表决](../examples/vote/README.md)等信号用例还需要 `SIGUSR2`；只向本例启动的目标进程发信号。

### PostgreSQL 测试库

将 `MUD_TEST_POSTGRES_URL` 设为专用 PostgreSQL 14+ 测试库地址，也可写进仓库根目录的 `.env.test`。会话默认隔离级别须为 `READ COMMITTED`，测试账号须能建表、删表和终止自身连接。不要使用业务库、提交真实配置或开启 `sh -x`、`set -x`。

参考[后端测试的 `withTable`](../packages/storage-postgres/tests/postgres-backend.test.ts)：为每例生成唯一表名，在 `finally` 中删表，即使删表失败也要关闭连接池。本地未配置测试库时，跳过的用例不算通过；[CI 必跑这些用例](CONTRIBUTING.md#本地门禁)。

## 判断能否并发

默认写普通 `test`，不要全局启用 `--concurrent`。判断同一文件中的两例能否重叠时，先看它们在等什么、会改动什么：

- **可以试并发（A 类）**：每例独占资源，主要等待独立 I/O，不共享可变状态或夹具，也不改全局时钟和环境。比如[独立负载场景](../benchmarks/tests/game/load/generator.test.ts)各用自己的端口、子进程和结果目录，测量窗口可以重叠。先选一小组改为 `test.concurrent` 或 `test.concurrent.each`，加 `--max-concurrency=2` 试跑，确认资源够用、失败能定位、退出能清理且确实省时。
- **保持串行（C 类）**：只要用例使用假时钟、全局 spy/mock、进程级观察器或信号，修改环境或工作目录，或与其他用例共用夹具、数据库，就保留普通 `test`。对执行顺序、时序边界敏感的用例，以及测量窗口会受其他负载干扰的用例，也要串行。快照匹配器不支持并发测试。

并发用例要 `await` 或返回所有异步断言。脱离测试 Promise 的拒绝可能只记为全局 `error`。成组并发时 JUnit 的逐例断言数也可能为 `0`，要同时核对控制台输出、退出码和失败项。

## 按需诊断

以下命令在仓库根目录运行，只用于本地调试。这些按需入口不改变权威门禁：`bun run test`、`tsc`、oxfmt、oxlint 和 `sh scripts/ci.sh` 保持不变；`bun run test` 和 CI 默认都不开启 profile，也不生成 JUnit 报告。不要用清单或报告代替全量测试。

### 按文件复跑

给[清单脚本](../scripts/test-files.ts)至少一个已跟踪的 `*.test.ts` 仓库相对路径，可以带 `./`。例如只复跑两个文件，成功或失败都清理清单：

```sh
(
  set -e
  lists=$(bun scripts/test-files.ts \
    packages/core/tests/shared/validation.test.ts \
    packages/core/tests/shared/event-list.test.ts)
  trap 'rm -rf -- "$lists"' EXIT
  bun test --parallel --files-from "$lists/selected.lst"
)
```

脚本每次从 `git ls-files -- '*.test.ts'` 重新划分测试。标准输出是仓库外的新私有临时目录，标准错误列出清单路径和文件数。`selected.lst` 和 `complement.lst` 各自排序、去重，互不重叠，合起来恰好覆盖所有已跟踪的 `*.test.ts`。选中全部时补集为空，不要把空清单传给 Bun。要复跑其余文件，在上面子 shell 的 `)` 前加上：

```sh
if [ -s "$lists/complement.lst" ]; then
  bun test --parallel --files-from "$lists/complement.lst"
fi
```

- 新增的测试先 `git add` 或移出仓库；已跟踪但缺失的文件先恢复，或确认删除后暂存删除。否则即使没选中这些文件，脚本也会报错。
- 测试路径不能以空白开头，也不能含回车、换行、`?` 或反斜杠（`\`）。Bun 1.5.0 按行读取清单时会去掉行首空白；解析路径时可能忽略 `?` 及其后缀，或把反斜杠当作目录分隔符，导致执行其他文件。当前仓库没有这类测试路径。脚本在创建输出目录前检查所有已跟踪的测试，包括补集。
- 清单只供本次使用，不入库、不提交。新增、删除或重命名后要重新生成。已跟踪的新路径默认进入补集；要选它就传新路径，旧路径会报错。空选择、仓库外路径和非测试文件也会报错。
- `*.typecheck.ts` 不进入任何清单，仍由完整的 `bun run typecheck`（tsc）检查。

### 定位慢文件和采样

每次采样或生成下节的 XML 前，在独立 shell 中创建私有临时目录。profile 和堆快照可能包含源码、路径和对象内容，XML 也可能包含失败现场。只在本机短时保存，不提交、不上传、不贴到公开日志、PR 或 issue。查看完用 `rm -rf -- "$out"` 删除整个目录。

```sh
umask 077
out=$(mktemp -d) || exit 1
```

先按文件查看耗时（毫秒），再选耗时长的文件采样。下面用一个目录和其中两个文件示范：

```sh
bun test --parallel --timings "$out/timings.json" --update-timings ./packages/core/tests/shared
jq '.files | to_entries | sort_by(.value) | reverse | .[:5]' "$out/timings.json"

bun test --parallel=2 --parallel-delay=0 --cpu-prof --heap-prof \
  --cpu-prof-dir "$out" --heap-prof-dir "$out" \
  ./packages/core/tests/shared/validation.test.ts ./packages/core/tests/shared/event-list.test.ts
```

Bun 1.5.0 实测两个 worker 各生成一对 JSON，按文件名中的 PID 配对：`CPU.<日期>.<时间>.<PID>.0.001.cpuprofile` 有 `nodes`、`samples` 和 `timeDeltas`，`Heap.<日期>.<时间>.<PID>.0.002.heapprofile` 有 `snapshot`、`nodes` 和 `edges`。短测试的 CPU 样本可能很少，堆文件的 `samples` 也可能为空，不能据此判断内存泄漏。要定位单个长文件，改用 `--parallel=1` 并只传该路径。

### 另存 JUnit 报告

先按[上节](#定位慢文件和采样)创建新的私有目录。用 `--reporter-junit-suites=nested`（默认）让每个 `describe` 对应嵌套的 `<testsuite>`；若读取工具只认文件一级的套件，改为 `--reporter-junit-suites=flat`，块名会加到用例名前。

```sh
bun test --parallel --reporter=junit --reporter-outfile "$out/results.xml" \
  --reporter-junit-suites=nested \
  ./packages/core/tests/shared/validation.test.ts ./packages/core/tests/shared/event-list.test.ts
```

**以 `bun test` 的原始退出码为准**。即使生成了 XML 也可能失败，脚本中要在解析或清理前保存退出码并原样返回。Bun 1.5.0 实测断言失败写入 `<failure>`，文件加载时抛错则在名为 `(unhandled error)` 的 `<testcase>` 下写入 `<failure>`，两者都退出 1。仅为核对标记而试验一次重试时，第二次通过会写入 `<flakyFailure>` 并退出 0；仍失败则写入 `<failure>` 和 `<rerunFailure>` 并退出 1。不要为提高通过率开启自动重试。

## 提交前验证

在仓库根目录先跑改动的文件，例如 `bun test ./examples/game-slice/tests/client-lib.test.ts --parallel`。全量用 `bun run test` 按文件并行；裸 `bun test` 默认串行执行文件。

提交前运行 `sh scripts/ci.sh --skip-install`。`sh scripts/ci.sh` 默认先按锁文件安装依赖；CI 单独安装依赖后也用 `--skip-install`。门禁依次执行 oxfmt、oxlint、tsc 和完整的 `bun run test`。环境准备、门禁和提交约定见[贡献指南](CONTRIBUTING.md)。
