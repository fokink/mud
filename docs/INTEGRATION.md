# 双进程装配

责任归属见 [RESPONSIBILITY](RESPONSIBILITY.md)，产品承诺见 [INVARIANTS](INVARIANTS.md)，线格式、握手与错误码见 [PROTOCOL](PROTOCOL.md)。

## 进程装配

先按[贡献指南](CONTRIBUTING.md#开发环境)安装依赖，再按[最小示例](../examples/minimal/README.md#运行)分别启动 Portal 与客户端，检查登录、登出后的访问控制和[健康端点](../examples/minimal/README.md#数据与健康检查)。只由 Portal 启动 Server。下文参数、对象形状与方法调用均说明相应组件的使用上下文，只有标明运行方式的代码块是独立示例。

- [Portal 入口](../examples/minimal/src/portal.ts)用 `spawn`、`timeoutMs` 构造 [IpcExecutor](../packages/core/src/portal/executor/ipc-executor.ts)，把它和具体 `Transport` 注入 [ConnectionLayer](../packages/core/src/portal/connection-layer.ts)。执行器就绪后才启动传输。
- [Server 入口](../examples/minimal/src/server.ts)每个 OS 进程只调用一次 `runServerProcess`，传入 `createBackend`、`extensions` 和 `timeoutMs`。可选 `authorize`、[`maxPendingRequests`](#server-请求准入)、`maxEventsPerRequest`、[`allowWork` 与内部工作上限](#server-内部工作)、`logger` 和 `channel` 见 [ServerProcessOptions](../packages/core/src/server/server-process-options.ts)。
- 自定义 [RequestExecutor](../packages/core/src/shared/executor.ts) 须实现[带通知入口的启动](#迁移执行器与-ipc-对端)、执行、取消、关闭与健康快照。`execute` 必须在请求时限内结算，失败返回 `ok: false`；`execute` 和 `cancel` 均不得抛错。连接层对[执行器抛错或返回畸形结果](../packages/core/tests/portal/connection-layer.request.outcome.test.ts)的保护不能代替执行器履约。
- [`spawnBunServer`](../packages/core/src/ipc/bun-spawn.ts) 只支持 Bun 子进程；使用裸命令名时，部署环境的 `PATH` 必须包含 Bun。
- 目录、schema、迁移与种子在 Server 的 `createBackend` 中完成，不在 Portal 或[准备阶段](PROTOCOL.md#启动与恢复)执行；后端成功返回后由 Server 独占关闭责任；`createBackend` 自身失败时，应用须关闭未交给 Server 的后端。
- `createBackend(context)` 与 Extension 的 `register(registrar, context)` 共用一个 `context.signal`。启动中的 `shutdown`、链路断开或父进程丢失在接管启动的同一轮 abort 它，`reason` 为 `ServerStartupAbortedError`（`code` 为 `SERVER_STARTUP_ABORTED`，`trigger` 为 `shutdown`、`channel-closed` 或 `parent-gone`）。signal 只覆盖启动：ready 之后的停止与启动失败都不 abort 它，运行期关闭由停收、排空和[资源释放](#停止与故障)负责，绑在 signal 上的资源不会在排空中途被拆。应用在 signal 上注册的 abort 监听器不得抛错：抛出的异常按未捕获异常处理；未安装 `uncaughtException` 处理器时，Server 进程以退出码 1 退出。该轮内关闭可能已发出 `closed`，也可能被截断；框架不保证抛错后的关闭完整，入口或父进程可能同时观察到 `closed` 与退出码 1。
- `runServerProcess` 正常关闭时 resolve；启动失败、[触发源安装或许可确认失败](PROTOCOL.md#许可与通知控制日志)、关闭前丢失父进程、IPC 断链或 [IPC 回调故障](PROTOCOL.md#ipc-handler-故障日志)时 reject。它不负责退出进程。[Server 入口](../examples/minimal/src/server.ts)等待结算，正常结束用退出码 0，捕获失败后设置 `process.exitCode = 1`。
- 子进程 stdout、stderr 默认继承 Portal 对应流，框架默认日志写 stdout；要求纯结构化输出的装配须分离应用裸输出与日志流。
- `stderrTailLines` 捕获并转发子进程 stderr 尾部，尾部只经 `SpawnedServer.stderrTail()` 与切换失败详情提供诊断，不参与退出确认；`exited` 与 `lastExit()` 只报告退出状态。每行只保留前 2000 个码点。转发尽力而为：Portal stderr 写失败只停止转发，不改变 Portal 的退出码与退出观测。
- 捕获模式最多只有一个 Portal stderr 镜像 write/flush 在途；在途期间到达的 chunk 不排队，直接丢弃并累计到 `stderrMirrorStatus()` 的 `droppedChunks` / `droppedBytes`，但仍进入有界 tail。调用方可通过 `stderrMirrorStatus()` 的冻结快照查看 `state`、丢弃计数与可选的 `failure`；失败后状态保持 `failed`、停止转发，后续 chunk 继续计入丢弃量。镜像失败不影响 tail 捕获或 Portal 退出码。
- 捕获模式下 Server 退出后有界等待 stderr 排空，宽限到期即停止读取并发起关闭管道读端，之后 `exited` 才 resolve。`stderrTail()` 每次返回冻结快照，`exited` resolve 后返回最终尾部且不再变化。读端可能晚于 `exited` 才关闭：宽限到期后、读端关闭前，后代进程写入 stderr 不报错，但内容既不转发也不记录；读端关闭后，继承该管道的后代进程再写 stderr 会得到 EPIPE，未忽略 SIGPIPE 的进程会被该信号终止。

### 发布与退回

- **只换业务版本**：[热切换](#业务版本切换)保留 Portal 和客户端连接，替换使用同一 IPC 协议的 Server。它不支持跨 IPC 版本热升级。
- **IPC 协议变更**：将 Portal 与 Server 作为同一发布单元，连同自定义 IPC 对端[同步更新](#迁移执行器与-ipc-对端)。退回时使用上一套完整版本，不要求旧 Portal 运行新协议。整套升级或退回时，先[停服并确认旧写者退出](#停止与故障)，再启动配套版本。更换 Portal 后客户端需要重连。
- **涉及存档**：发布前分别验证迁移、备份和从备份恢复，并确认退回时旧版能读写对应存档。候选 Server 在提升前就可能通过 `createBackend` 修改数据。切换失败后重启旧版或整套代码退回都不能代替数据恢复。

### 迁移执行器与 IPC 对端

运行许可与自主通知改变了执行器启动签名和[进程间握手](PROTOCOL.md#进程间握手顺序)，不保留旧别名、转发壳、旧解码器、双读双写或兼容开关。客户端仍使用原有的[请求、响应和事件帧](PROTOCOL.md#客户端线格式)。

1. **Portal**：使用 `ConnectionLayer` 时仍调用 `layer.start()`，连接层负责传入接收函数和停止信号。直接使用执行器时改为 `start(receive: NoticeReceiver, stopping?: AbortSignal): Promise<void>`，即使没有自主工作也要显式传入接收函数。`IpcExecutor` 在 spawn 前拒绝无效函数或已中止的信号。示例见[广播基准](../benchmarks/broadcast.ts)。
2. **自定义执行器**：启动时先安装 [NoticeReceiver](../packages/core/src/shared/executor.ts)，再允许自主工作。按[来源](#主动事件)分开交付 `ExecutorOutcome` 与 [NoticeBatch、WorkEvent](../packages/core/src/shared/events.ts)。`stopping` 中止时立即关闭通知入口，仍按关闭规则排空请求。不要把通知转换为虚构请求的成功结果。
3. **Server**：需要自主工作的扩展改用 [WorkSource](../packages/core/src/server/work.ts)，在装配处[明确批准](#server-内部工作)。仅处理请求的扩展不必增加钩子。两种装配都要完成[许可握手](PROTOCOL.md#自主运行许可与通知)。
4. **自定义 IPC 与测试夹具**：更新 [IpcMessage、IpcParseResult 和 parseIpcMessage](../packages/core/src/index.ts) 的使用方，处理 `grant`、`granted`、`revoke`、`notice`、`credit`。模拟 Server 时须回显许可世代，见 [FakeServerProcess](../packages/core/tests/fixtures/fake-server-process.ts)；设 `confirmGrant: false` 可[验证确认缺失](../packages/core/tests/portal/executor/ipc-executor.notices.test.ts)。模拟执行器时用 [controlledExecutor.notify](../packages/core/tests/fixtures/layer-controlled.ts) 单独交付批次。真实进程可用 [holdHandshake](../tests/integration/support/two-process-harness.ts) 暂扣 `grant`，核对[接管顺序](../tests/integration/work-notices.test.ts)。

### 选择传输

Portal 可向 `ConnectionLayer` 注入 [WsTransport](../packages/connector-ws/README.md) 或 [TelnetTransport](../packages/connector-telnet/README.md)。两者都实现 `@fokink/mud-core` 的 `Transport` 接口，默认监听 `hostname: '127.0.0.1'`、`port: 0`（系统分配端口），可传入 `logger`。仅 WebSocket 使用 `path` 筛选 Upgrade 请求。空闲、背压和发送选项见[等待超时与底层发送](#等待超时与底层发送)。

直接管理传输时，请在 `onConnect`、`onMessage` 和 `onDisconnect` 回调外执行 `await transport.stop()`。若要从回调触发停服，请通知外部调用方后返回。由连接层管理时，使用 [`layer.stop()`](#停止与故障)。

- **WebSocket**：`stop()` 要等待在途回调结束。在回调中等待或直接返回 `transport.stop()` 会形成循环等待。
- **Telnet**：在带有回调重入保护的版本中，从尚未结束的回调或其异步上下文调用同一传输的 `stop()`，返回的 Promise 会立即被拒绝，不会启动停服。`0.1.0` 没有这项保护，回调内等待或直接返回 `transport.stop()` 也会形成循环等待。

`@fokink/mud-connector-telnet` 在 TCP 上按行收发。默认 JSON 编解码器可直接使用；自定义 `Codec` 也须保证一帧一行。

- 入站接受 LF 或 CRLF，按 UTF-8 解码，空行也交付。出站 `send(string | Uint8Array)` 拒绝含 CR、LF 或超过 `maxMessageBytes` 的消息体，将每个 IAC 字节转义为两个 IAC 后追加 CRLF。
- 拒绝所有选项协商，跳过子协商，不启用 NAWS、TTYPE、CHARSET、MCCP 或 GMCP。详见 [Telnet 行帧](PROTOCOL.md#telnet-行帧)。
- `close(reason)` 只接受 `connection-limit`、`event-backlog`、`refusal-backlog`，均关闭 TCP 连接。此包不提供 TLS、客户端模式或连接级元数据。

### 自定义传输

实现 [`Transport`](../packages/core/src/transport/types.ts) 的 `start`、`stop`，可声明单帧 `sendTimeoutMs`（见[发送等待](#等待超时与底层发送)）。

- 同一连接的回调必须使用同一个 `TransportConnection` 对象。`id` 须为非空字符串，且在整个 `ConnectionLayer` 实例生命周期内唯一，断开后也不能复用。
- 即使 `transport.start()` 失败，`transport.stop()` 也必须能清理已取得的资源。此时[连接层](../packages/core/src/portal/connection-layer.ts)会调用 `transport.stop()` 并缓存清理操作的 Promise，后续 `layer.stop()` 复用它。WebSocket 和 Telnet 绑定监听端口失败时没有资源需要释放，重复调用 `transport.stop()` 均成功；从未调用过 `start()` 的空闲实例仍会拒绝 `stop()`。
- 允许同连接并发 `send()`，写出失败时拒绝 Promise。出站缓冲必须有界，耗尽时显式失败并终止连接。
- [队外拒绝写出](#容量健康与部署)按连接计数。若 `send()` 返回的 Promise 已兑现且沿用原生 `then`，连接层立即归还名额；若返回时仍为 pending，则要等结算回调执行才归还。已有 64 条在途时，若传输对其中一条调用 `resolve()` 后在同一调用栈内通过 `onMessage` 触发第 65 条拒绝，结算微任务还没运行，连接层仍按满额处理，不写该条并以 `refusal-backlog` 请求断开。只有在 `send()` 已返回、连接层已订阅原始 Promise 后再等待它（例如传输在 `resolve()` 后才等待），才会看到 63→64 放行；若传输在返回前内部先 `await`，恢复微任务会先于连接层执行，仍见 64 并请求断开。
- 将 `close(reason)` 的[语义原因](PROTOCOL.md#错误码语义)映射为传输动作。关闭生效或传输决定断开后不得再调用 `onMessage`。`onDisconnect` 可在 `close()` 内或之后上报实际断开原因。

## 存储

接口与能力字段见 [`StorageBackend` / `StorageCapabilities`](../packages/core/src/storage/types.ts)。后端必须显式声明全部能力字段，不支持的能力不得省略；判定标准如下：

| 能力声明                   | 判定标准                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------- |
| `transactions: 'full'`     | 同一事务内的多实体、多键写入可原子提交或整体回滚                                                  |
| `transactions: 'limited'`  | 仅保证单实体、单键原子性，不保证跨实体、跨键写入原子性                                            |
| `transactions: 'none'`     | 无回滚，失败前已生效的写入保留                                                                    |
| `snapshotRead`             | `true` 表示事务内读取一致快照；`false` 不保证事务内重复读一致                                     |
| `uniqueConstraint`         | `true` 表示后端提供原子唯一约束，唯一性检查与写入不可分割；`false` 时框架不补足该保证             |
| `concurrency`              | `single` 由后端串行化事务；`pooled` 允许多个事务并发，实际并行度仍受池容量限制                    |
| `maxTransactionDurationMs` | 有限正数以毫秒为单位，`Infinity` 表示后端不另设上限；用于收紧请求及工作时限，不代表驱动能抢占执行 |

现有后端差异（实现见 [SqliteBackend](../packages/storage-sqlite/src/sqlite-backend.ts)、[PostgresBackend](../packages/storage-postgres/src/postgres-backend.ts)）：

| 后端       | transactions | concurrency | snapshotRead | uniqueConstraint | SQL 参数   |
| ---------- | ------------ | ----------- | ------------ | ---------------- | ---------- |
| SQLite     | full         | single      | true         | true             | `?`        |
| PostgreSQL | full         | pooled      | false        | true             | `$1`、`$2` |

- SQLite 默认使用内存库，文件库不创建父目录；`maxTransactionDurationMs` 默认为 `Infinity`，可设为正的有限数；业务唯一约束由应用建表声明。
- PostgreSQL 不设置隔离级别，使用数据库会话默认值；`maxTransactionDurationMs` 声明为 `Infinity`。连接池的 `max` 限制事务并行度，显式设置时须为正安全整数。
- `PostgresBackend.open` 同步建池，连接留到首个查询；`PostgresBackend.connect({signal})` 等首个连接建立后返回，abort 时立即关池并以 `signal.reason` 拒绝，signal 只覆盖这次连接。SQLite 同步打开，无可中止的步骤，不接收 signal。
- SQLite 的 `close()` 拒绝新入口并排空已准入事务，现有句柄在事务回调结束后失效；PostgreSQL 的 `close()` 同时拒绝现有句柄的后续读写。
- [Server 启动](../packages/core/src/server/server-startup.ts)时校验五项声明并记录[能力降级告警](PROTOCOL.md#请求与存储日志)。
- Extension 的 `requires` 通过 [unmetRequirements](../packages/core/src/storage/requirements.ts) 比较四项最低能力：`none < limited < full`、`single < pooled`，布尔项仅要求为 `true` 时才检查。不满足则跳过注册；若还声明了 `required: true`，整个 Server 启动失败。`maxTransactionDurationMs` 不参与此比较。`register` 自身抛错也会导致启动失败。
- `transactions: 'none'` 时，`write` 或 `execute` 首次失败原样抛出后端错误；即使 Handler 捕获了错误，同一请求或内部工作内后续的 `write` 和 `execute` 也会被拒绝，已生效的写入不撤销。`read` 和 `query` 仍可用，读失败不建立写屏障。`full` 和 `limited` 不启用此屏障。无论后端能力如何，Handler 结束或执行进入终态后，[四个入口](../packages/core/src/server/dispatcher-scope.ts)都先报事务上下文已过期。

`StorageTransaction` 的入口按副作用选择，而非按是否返回行选择。`read` 和 `query` 只接受用 `@fokink/mud-core` 的 `read(sql)` 声明为无副作用的 `ReadStatement`。可能写入的语句（包括 DDL、带 `WITH` 的写入和有副作用的函数调用）使用 `write<T>` 取得返回行，无返回行时得到 `[]`；不需要结果时用 `execute`，返回 `void`。

`execute`、`write`、`read`、`query` 每次调用只接受**一条 SQL 语句**。后端必须在执行前拒绝多语句输入，不得只执行首句、部分执行或返回嵌套的结果数组。要在同一事务中执行多条语句，请分次调用。

第三方后端须同时实现四个入口。`read(sql)` 只是调用方的类型声明，不检查 SQL。把写入声明成只读违反契约，框架不保证这类写入受屏障保护。迁移理由见 [ADR-0010](adr/0010-storage-transaction-read-write.md)。

**独立运行**：在仓库根将下列代码保存为 `sqlite-example.ts`，执行 `bun run sqlite-example.ts`。每次打开新内存库，断言通过后输出 `id=1`，不写数据库文件。

```ts
import { deepStrictEqual } from 'node:assert';
import { read } from '@fokink/mud-core';
import { SqliteBackend } from '@fokink/mud-storage-sqlite';

const backend = SqliteBackend.open();
try {
  await backend.transaction(async (tx) => {
    await tx.execute('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const select = read('SELECT id FROM t');
    deepStrictEqual(await tx.read<{ id: number }>(select), []);
    const inserted = await tx.write<{ id: number }>(
      'INSERT INTO t (id) VALUES (?) RETURNING id',
      [1],
    );
    deepStrictEqual(inserted, [{ id: 1 }]);
    deepStrictEqual(await tx.query<{ id: number }>(select), inserted);
  });
  console.log('id=1');
} finally {
  await backend.close();
}
```

## 扩展注册与资源

- 启动按 `extensions` 顺序检查能力并调用 `register`；已跳过的扩展不占方法名。方法名在同一 Server 内唯一，同一扩展重复声明也会导致启动失败。错误指出方法名和双方扩展名；装配方须先选定实现，不能靠顺序覆盖访问策略。
- 每次 `register` 独占一个 `registrar`。同步返回、异步结算或启动中止后，再调用它会抛错；注册完成后封印方法表。不要将注册器交给后台回调。
- `createBackend`、`register` 和两类 Handler 的异步权限以回调返回的原生 Promise（含子类）为准。它一旦结算，先前排队的 `.then()` 也不能再使用这些权限。普通 thenable 无法同步检查结算状态，框架仍等待结果，但权限在回调同步返回时结束；需要异步操作时请使用 `async` 函数或返回原生 Promise。
- `createBackend` 与每次 `register` 均有自己的 [`StartupContext.onDispose`](../packages/core/src/server/extension.ts)。每取得一项资源就立即调用 `context.onDispose(() => resource.close())`，按取得顺序逐项登记；只接受无参清理函数，可返回 `Promise<void>`。该钩子返回或启动中止后拒绝新登记。中断后才取得、尚未交给框架的资源由应用自行释放；迟到返回的后端仍由 Server 关闭。不要重复登记后端本身。
- `context.stopping` 是独立的停收信号，启动失败、中断或运行期关闭时触发。监听器应同步停用触发源，不抛错，不在此销毁仍可能被使用的资源；需要等待的释放动作放在 `onDispose`。它和启动 `signal` 都不是自主运行许可。

## Handler 与 Session

- Handler 默认 `access: 'session'`；登录等入口声明 `access: 'public'`，需要绑定或解绑时另声明 `mayChangeSession: true`。
- 通过 [Server 请求准入](#server-请求准入)后，检查顺序是 method、入口 Session、可选 `authorize(ctx, method, payload)`、存储事务、Handler；拒绝结果见 [错误码语义](PROTOCOL.md#错误码语义)。[AccessContext](../packages/core/src/server/dispatcher-context.ts) 提供请求身份、可选 `extension`、`signal` 与 `logger`，没有事务、事件或绑定操作。公开入口也经过授权，授权等待和等候事务槽均计入请求 deadline。
- `ctx.bindSession(id)` 要求非空 ID，`ctx.unbindSession()` 无参数；每请求至多声明一次变更，仅成功且发起连接仍在、未因积压被请求断开时应用。Handler 返回后即使仍在提交也不能再用上下文读写、变更 Session 或发射事件。
- 一个传输连接（Connection）至多持有一个 Session，也可未绑定。显式绑定可接管（takeover）路由，原持有连接（holder）仍连接但失去该身份。原 holder 的迟到解绑不解除新路由；重新绑定则可再次接管。已绑定 Session 的未结束请求屏障不随路由转移或断开而消失，等待结束后重新检查入口身份。
- 请求按开始时的入口 Session 归属；无 Session 的首次 public 绑定请求不在目标 Session 的串行保证内，业务须保护登录共享状态。
- Handler 通过 `ctx.storage` 的 `read` / `query` 读取、`write` / `execute` 写入（见[存储](#存储)），不自行开启事务；正常返回提交，异常、超时或取消时尝试回滚未进入 COMMIT 的事务，实际强度受后端能力限制。
- 超时或取消会 abort `ctx.signal`，但不抢占 JavaScript Handler，也不撤销框架外副作用或已开始的 COMMIT。[迟到提交](PROTOCOL.md#请求与存储日志)不返回成功、Session 变更或事件。

## Server 内部工作

从 `@fokink/mud-core` 导入 [Extension](../packages/core/src/server/extension.ts) 与[工作类型](../packages/core/src/server/work.ts)。[表决示例](../examples/vote/README.md)用系统信号触发一次快照；[Server 装配](../examples/vote/server.ts)按扩展对象身份批准触发源。

1. 在扩展上声明同步 `startWork(source: WorkSource)`。注册成功后，框架仅对有该钩子的扩展调用 `ServerProcessOptions.allowWork(extension)`。缺少批准函数或未明确返回 `true` 会使 Server 启动失败；因能力不足被跳过的扩展不会参与。初始化期在 `register` 取得资源并用 `onDispose` 登记，不启动触发源。
2. Portal 选定本代并发出 `grant` 后，Server 按注册顺序调用获准扩展的 `startWork`。钩子同步安装触发源并返回 `undefined`；抛错或返回其他值（包括 Promise）使[许可失败](PROTOCOL.md#自主运行许可与通知)。在触发回调中调用 `source.run(handler, options?)`，得到 `Promise<WorkOutcome>`。`run` 绑定到扩展和本代许可，不能指定其他扩展名。框架不向 `register` 或客户端方法提供 `run`，也不沙箱化应用代码；不要自行转交入口。
3. 监听 `WorkSource.stopping` 的 `abort`，同步移除触发源，监听器不得抛错。与 `StartupContext.stopping` 不同，仅撤销运行许可就会触发该信号，不必等整个 Server 关闭。此后留存的 `run` 返回 `WORK_STOPPED`。已接纳的工作仍可排空；要取消某次工作，单独传入 `WorkOptions.signal`。

- 每次 `run` 独立分配 `workId`，不自动重试或持久恢复。`WorkHandler` 返回 `void` 或 `Promise<void>`。`WorkContext` 只提供 `workId`、`extension?`、`logger`、`signal`、`storage`、`emitToSession` 和 `emitToSessions`，没有客户端请求、尝试或重放身份，不能寻址当前连接、绑定或解绑。应用确定目标资格；指定 Session 不取得其输入屏障。
- `WorkOptions.timeoutMs` 仅在为有限正数时收紧 Server `timeoutMs` 和后端 `maxTransactionDurationMs` 的较小值，等待事务槽也计时。传入的 `signal` 可取消本次工作。与请求共用事务、写失败屏障、期限判定、取消及上下文失效规则；到期或取消不等待回调退出，已开始的提交可能成功，但不补发事件。
- `WorkOutcome` 总带 `workId` 和 `ok`。失败分支另带 `code` 与 `reason`，不生成客户端响应。`code` 为 `WORK_CAPACITY`、`WORK_STOPPED`、`WORK_TIMEOUT`、`WORK_CANCELLED` 或 `WORK_FAILED`，含义见[工作诊断](PROTOCOL.md#请求与存储日志)。成功分支只在提交成功且未被抑制时才可能带非空 `events`。框架自动尝试发送该批次，应用无需重发；发送失败或没有额度不会把工作改判为失败。
- 工作事件按 JSON 语义在发射时快照，payload 须可序列化；`undefined` 在对象中省略。批次字节数按完整事件数组（含标点、事件名、目标和 payload）JSON 的 UTF-8 长度计算，不是客户端帧或 IPC 封包大小。

Portal 通过 [`IpcExecutorOptions.maxPendingNotices`](../packages/core/src/portal/executor/ipc-executor-options.ts) 限制每代未处理的通知批次数，默认 16，须为正安全整数。额度耗尽立即整批丢弃并记录，不排队或补发。它与未确认请求数 `maxPending`、Server 工作数和[连接事件缓冲](#容量健康与部署)各自独立。详见[许可与额度](PROTOCOL.md#自主运行许可与通知)。

以下 [ServerProcessOptions](../packages/core/src/server/server-process-options.ts) 均为正安全整数，开库前校验。恰好装满允许；工作容量耗尽时立即返回失败，不排队。单批超限记 `WORK_EVENT_LIMIT`，拒绝该次发射并抛可捕获错误，不扣本次发射预算；未捕获则工作以 `WORK_FAILED` 失败，整批不交付。

| 选项                     |    默认 | 计量                                                                     |
| ------------------------ | ------: | ------------------------------------------------------------------------ |
| `maxPendingWork`         |      64 | 全 Server 待执行及执行中内部工作，含已取消或超时但未收尾者，不占请求额度 |
| `maxEventsPerWork`       |    1024 | 每次工作发射条数，广播计一条，空目标列表不计                             |
| `maxEventTargetsPerWork` |    4096 | 每批累计 Session 目标数，重复目标逐次计入                                |
| `maxEventBytesPerWork`   | 1048576 | 每批 JSON 快照字节数                                                     |

## 主动事件

在请求 Handler 的 `ctx` 上调用，先写入请求缓冲，不立即发送：

| API                                       | 目标                                                 |
| ----------------------------------------- | ---------------------------------------------------- |
| `ctx.emit(event, payload)`                | 当前请求的 Connection                                |
| `ctx.emitToSession(id, event, payload)`   | 写出时该 Session 的当前 holder                       |
| `ctx.emitToSessions(ids, event, payload)` | 列表中的各 Session，空列表为 no-op，重复 ID 重复投递 |

- 事件名与 Session ID 非空。三种请求 API 共用 `maxEventsPerRequest`（默认 1024，正安全整数），超限抛出可捕获的普通错误。一次广播只算一条，不限制目标数和 payload 大小；部署前按实际扇出和负载[复测](../benchmarks/README.md#玩家级负载)。
- 请求事件只随[匹配当前尝试且未过期的成功结果](PROTOCOL.md#请求尝试凭据)交付。连接层先向[仍有效的发起连接](#handler-与-session)应用 Session 变更，再编码成功响应；编码成功且仍接收事件时，先将事件入队，再写响应。因同连接共用单写者，请求方的响应先于本请求的事件写出；其他目标不必等待该响应。同一次绑定后寻址该 Session 时已能找到新 holder。
- 请求失败、超时、取消或回滚时丢弃本请求的全部事件。发起连接断开时，[连接层](../packages/core/src/portal/connection-admission.ts)会请求执行器取消在途请求，因[事件或拒绝积压](#容量健康与部署)而主动断开该连接的情况除外。若请求已成功结算，发起连接断开不影响其他目标。关闭开始后才成功，或成功响应编码失败，也不投递事件。后者尝试回复 `INTERNAL_ERROR`，不回滚已提交的写入或已应用的 Session 变更。
- 经 IPC 时 payload 须可序列化。带事件的结果发送失败，Server 丢弃整批事件并重发一次不带事件的结果。重发与替代错误响应也可能失败，见[事件丢弃日志](PROTOCOL.md#事件丢弃日志)。
- 自定义 `RequestExecutor` 通过成功分支的 `ExecutorOutcome.events` 交付事件；该字段畸形（含空数组）时整个结果按 `INTERNAL_ERROR` 处理，失败分支不读取事件。执行器须遵守取消：连接层不复核取消状态，若执行器无视取消仍返回成功，且响应能编码、连接层仍接收事件，事件照常投递。见 [another target receives / ignores the cancel / answers INTERNAL_ERROR](../packages/core/tests/portal/connection-layer.events.outcome.test.ts)。
- 自主通知通过 `receive(batch)` 交付。`NoticeBatch` 形如 `{workId, events: readonly WorkEvent[]}`，`workId` 为非空字符串，`events` 是已提交、未被抑制的非空批次。每个 [WorkEvent](PROTOCOL.md#自主运行许可与通知) 含 `event`、`payload` 和非空的 `targets`，只允许 `{kind: 'session', sessionId}` 目标。`NoticeReceiver` 返回 `void | Promise<void>`；在完成路由或丢弃后返回或结算，不等待网络回执。自定义执行器也须限制未处理批次数。
- 两种来源共用编码、目标解析、写者和背压。投递是尽力而为：目标缺失、连接关闭、编码或写出失败时记录并丢弃，不重试、不改变提交或请求结果；重复目标及请求重放可产生重复事件。可靠消息、消费去重和补偿由应用实现。
- 同一 Session 的 Session 目标事件串行写出，排队期间 takeover 至多改投一次；同一 Connection 的 Connection 目标事件保持发射序，不同目标路径之间无发射序保证。
- 每连接单写者串行写出结果与事件，优先处理请求，每完成一次请求工作就给待写事件一次写出机会；结果可越过待写事件，不能抢占已开始写出的帧，abort 也不提前释放该帧的串行位。部分拒绝响应不经单写者，规则见[容量、健康与部署](#容量健康与部署)。

### 类型中立验证

**两款应用可以不采用彼此的世界、时间、身份或交互规则，仍共用框架的事务、通知、排空和切换保证。** [游戏切片](../examples/game-slice/README.md#运行)由具名玩家发起移动、拾取等请求，不需要表决的信号触发源。[无房间表决](../examples/vote/README.md#运行与切换)由匿名订阅者提交数值，Server 也能在空闲时响应系统信号，不需要房间、角色或游戏时钟。两者各自[选择收件 Session](RESPONSIBILITY.md#成员资格与路由观察)。

两个示例都用 `@fokink/mud-core`、`@fokink/mud-connector-ws` 和 `@fokink/mud-storage-sqlite` 的公开入口装配，各有一对 Portal 和 Server 进程、真实 WebSocket 连接和独立的 SQLite 文件。

按[贡献指南](CONTRIBUTING.md#测试目录)准备支持 `SIGUSR2` 的集成测试环境，从仓库根运行 `bun test tests/integration/type-neutral.test.ts`。[这组集成用例](../tests/integration/type-neutral.test.ts)共四例，本地未配置 [PostgreSQL 测试库](CONTRIBUTING.md#postgresql-测试库)时跳过其中的 PostgreSQL 用例。

**双示例并行。** 具名玩家移动到 `market`，同时匿名订阅者提交表决。两边互调对方的方法都得到 `UNKNOWN_METHOD`。两条连接都没有在途请求时，向表决 Server 发送 `SIGUSR2`，订阅者收到[只读 SQLite 快照](../examples/vote/README.md#自主快照) `vote.snapshot`。停止表决 Portal 后，玩家仍能在原连接上查看所在房间和背包。

**独立测试夹具。** 其余三例使用[专用 Server](../tests/integration/fixtures/type-neutral-server.ts)向临时表写入数据，不改变表决示例的业务行为：

- **提交后通知（SQLite、PostgreSQL 各一例）**：两条连接分别绑定 `target` 和 `other`。没有客户端请求时，`SIGUSR2` 触发写入，事务内用 `emitToSession` 只指定 `target`。Server 的记录显示提交先于 `notice`，没有 `request`、`result` 或尝试号。`target` 收到的 `signal` 事件 ID 为 `work:${workId}#0`。
- **额度耗尽（同两例）**：将 `maxPendingNotices` 设为 1，在 IPC 通道上暂扣 Portal 发回的首个 `credit`。测试在 `target` 收到首帧后再次向 Server 发送 `SIGUSR2`。第二次写入成功提交，但 Server 因无额度整批丢弃通知，记录 [`EVENTS_DROPPED`](PROTOCOL.md#事件丢弃日志)（`reason: 'notice-no-credit'`）。放行 `credit` 后，`other` 能读到两行，第三次信号产生新通知，不补发第二批。额度不是客户端收件回执。
- **背压（SQLite）**：将 Portal 的 `maxQueuedEventBytes` 设为 1。编码后的事件超出 Session 缓冲上限，只有 `target` 的 holder 因 `event-backlog` 断开（WebSocket 关闭码 `1013`）。Portal 记录 [`EVENT_BACKLOG_DISCONNECTED`](PROTOCOL.md#积压日志)，`other` 仍能读到已提交的行。

**共同保证的边界。** 并行用例验证两套应用互不依赖；[房间事件与接管](../tests/integration/game-slice.portal.test.ts)和[表决跨版本广播与快照](../tests/integration/no-room-vote.test.ts)分别验证各自的玩法。事务强度受[后端能力](#存储)限制。[INV-021 至 INV-027](INVARIANTS.md#注册执行与资源) 中的准入、执行、排空与交付规则另有独立用例：

- [事务与排空](../tests/integration/server-execution.test.ts)：在 SQLite、PostgreSQL 上，请求和内部工作取消或超时后，Server 在关闭预算内等待 Handler 退出、事务结算，再释放扩展资源和关库。已开始的提交可能成功，但不补发事件。
- [切换与通知](../tests/integration/work-notices.test.ts)：两种后端的用例都检查旧代停收后，已准入的工作仍可在排空窗口内交付提交后的通知；新代在获许可前不启动触发源，原连接保持打开。这不保证通知必达，也不表示两个示例可以互相热切换。

## 容量、健康与部署

- `maxConnections`、`maxQueuedPerConnection`、`maxPending`、`maxQueuedEvents`、`maxQueuedEventBytes` 和 `eventBacklogWarnBytes` 均为正整数。`maxConnections` 限制活跃连接数，满时以 `connection-limit` 请求关闭新连接；`maxQueuedPerConnection` 限制每连接等待的输入（含坏帧及尚在等 Session 屏障的输入），`maxPending` 限制整个 `IpcExecutor` 未确认请求数。见[输入拒绝顺序](PROTOCOL.md#客户端线格式)和[执行器准入](PROTOCOL.md#请求尝试凭据)。
- `maxQueuedEvents` 与 `maxQueuedEventBytes` 分别约束每个 Connection 和每个 Session 事件缓冲的帧数与编码后字节数，不是进程总量上限。恰好装满允许，尝试超出任一上限就以 `event-backlog` 请求断开当时的 holder，没有 holder 则按目标缺失丢弃。积压断开不取消已开始的请求，尚未开始的请求与事件不再执行或写出。
- 单连接输入队列满、关闭开始后新到输入的拒绝响应不经单写者，可并发 `send()`。每连接至多 64 个在途拒绝（[MAX_REFUSALS_IN_FLIGHT](../packages/core/src/portal/connection-admission.ts)）；满时不再写新的拒绝，首次以 `refusal-backlog` 请求断开，已有积压断开则只记丢弃。`eventBacklogWarnBytes` 只触发聚合告警，不改变投递。部署方按容器内存设置连接数、各队列预算与告警阈值。字段见[积压日志](PROTOCOL.md#积压日志)。

### Server 请求准入

在 `runServerProcess` 上设置 `maxPendingRequests`，限制每个 Server 未实际收尾的客户端请求尝试数。默认 **256**，须为正安全整数，非法值在[开库前](../packages/core/src/server/server-startup.ts)拒绝启动。可恰好占满；再来一项立即返回 [`FRAMEWORK_SERVER_BUSY`](PROTOCOL.md#错误码语义)，不等空位、不调用授权或后端。它不借用 Portal 未确认缓冲 `maxPending`、Server 内部工作 `maxPendingWork` 或通知额度 `maxPendingNotices`。

- **计数**：从同步预占起，等待启动、授权、等待事务槽、Handler 回调、提交或回滚以及 Server 结果处理均占名额。超时或取消仍立即结算，不延长 Session 终态屏障；同 ID 新尝试可以参与准入，但旧尝试须等上述环节全部退出才归还名额，不等客户端物理写出。对照 [IPC 防重](PROTOCOL.md#请求尝试凭据)和[关闭快照](PROTOCOL.md#关闭日志)。
- **选值**：默认按给未收尾请求预留 64 MiB、每项暂估保留 256 KiB 的预算取 256 项，不是实测值或内存硬上限。部署时扣除进程基线、存储池和内部工作等开销，按可用请求预算除以高负载下单项保留量（含输入、回调持有对象和事件）向下取整，再按后端吞吐和可接受排队时间收紧。单项大小差异很大时，还应限制输入和业务扇出。

### 等待超时与底层发送

1. 连接层用 `eventSendTimeoutMs` 限制等待响应与事件写出的时间。显式值和连接层 `shutdownTimeoutMs` 均须在 `[1, 2^31−1]` 毫秒内。未指定时，[resolveSendTimeoutMs](../packages/core/src/portal/connection-layer-options.ts) 对有限且至少 1 ms 的 `Transport.sendTimeoutMs` 加 250 ms 并封顶，否则取 30 秒。
2. 等待超时后调用方结束等待，记录发送失败；请求的 Session 终态屏障不延长到物理发送结束。[连接单写者](../packages/core/src/portal/connection-writer.ts)和[同 Session 事件](../packages/core/src/portal/session-event-queue.ts)共享额外一次等长恢复窗口。窗口内底层 `send()` 成功或失败即解除对应写出屏障；到期仍未结算，后续冲突响应写出失败、冲突事件丢弃，不能越过旧帧。直到实际结算才释放相应串行位和在写事件的帧数、字节数。队外拒绝不走恢复窗口，未结算仍占名额；断开、abort 或停止等待都不能证明写出已结束。见 [a bounded result write](../packages/core/tests/portal/connection-layer.reply.test.ts)、[takeover cannot overtake / a non-settling send](../packages/core/tests/portal/connection-layer.event-dispatch.test.ts)。
3. [WsTransport](../packages/connector-ws/src/ws-transport-options.ts) 和 [TelnetTransport](#选择传输) 另以 `maxMessageBytes` 限制单帧（默认 1 MiB）。每连接有界 FIFO 出站队列在背压下等待可写，`maxQueuedFrames` 默认 1024，`maxQueuedBytes` 默认取 4 MiB 与 `maxMessageBytes` 中的较大者，显式设置也不得小于 `maxMessageBytes`。队列溢出或排队帧过期时，发送失败并断开连接。
4. 两者的 `idleTimeoutSeconds` 默认 30 秒，`0` 关闭。Telnet 按读写均无进展的时长判断空闲。WebSocket 只接受 `0..960` 的整数，Bun 会将 `1..7` 上调到 8 秒。Bun 默认主动发送 Ping，即使没有业务消息，心跳应答也能维持连接。若要限制应用空闲时长，须另行跟踪业务活动。
5. 两者的 `sendTimeoutMs` 默认 30000 毫秒，可为 `Infinity`（不设发送时限）或不超过 `2^31−1` 毫秒的有限正数。以 WebSocket 为例，对有时限的排队帧，[SendQueue.flush](../packages/connector-ws/src/send-queue.ts) 在已写帧等到 drain 后结算前、待写队首写出前及同步写返回后核验各帧的单调截止点，到点即过期。已交给底层的帧不重发，也不能保证撤回。见 [checks the held frame / checks an unwritten head / reentrant drain](../packages/connector-ws/tests/send-queue.monotonic.test.ts) 及[关闭动作](PROTOCOL.md#错误码语义)。`send()` 结算不代表对端已收到。

### 健康快照与部署

- [`layer.health()`](../packages/core/src/portal/health.ts) 是无副作用的同步快照，不提供 HTTP 端点。`ready` 表示已启动且执行器就绪；已启动但执行器未就绪时 `health().state` 为 `degraded`。写者退出未确认而阻塞恢复时看 `health().executor.state` 的 `blocked`；执行器报告抛错或形状无效时为 `unknown`。快照不能替代请求准入或资源释放确认。
- `health().eventBacklog` 的 `frames` / `bytes` 包含全部事件缓冲及在写帧，`connections` 只数非空 Connection 队列，`backlogDisconnects` 是事件积压断开的累计连接数，不含拒绝积压断开与关闭期丢弃。
- core、`WsTransport` 和 `TelnetTransport` 均不终止 TLS。面向不可信网络时，由代理或其他传输实现终止 TLS；WebSocket 代理须转发 Upgrade，Telnet 需使用 TCP 代理。后端明文监听与健康端点置于受保护网络；TLS 不替代认证与授权。

## 运行与关闭

### 请求时限与恢复

- Portal 的 `IpcExecutor.timeoutMs` 是从执行器接纳请求开始的结算上限，接纳前的连接输入队列排队与 Session 屏障等待不计入，接纳后的缓冲与恢复等待计入；发往 Server 的剩余预算与后端事务时限只能收紧它，Server 的请求时限不应小于 Portal 的配置。两端 `timeoutMs` 均须为不超过 `2^31−1` 毫秒的有限正数。
- Portal 配置、`ready` 声明和单请求覆盖值中的正子毫秒时限同样有效。只有定时器的唤醒延迟向上取整到整毫秒，结算时限与下发的剩余预算没有 1 毫秒下限。切换或恢复时仍从原接纳时刻计时；到期后不再投递，即使定时器尚未运行也不接纳结果及其事件。
- [恢复](PROTOCOL.md#启动与恢复)时，`maxReplays`（非负整数，默认 3）限制单个未确认请求的重放次数，不限制进程重启次数。
- 首次重启立即进行，之后从 `restartBackoffMs`（有限正数，默认 100 ms）开始[指数退避](../packages/core/src/portal/executor/restart-policy.ts)。上限 `maxRestartBackoffMs`（默认 5000 ms）不得低于起始值。
- 稳定运行满 `stableResetMs` 才重置退避，收到 `ready` 或 `granted` 均不重置。[默认窗口](../packages/core/src/shared/budget.ts)为 `max(30_000, timeoutMs, maxRestartBackoffMs)`。显式窗口、退避上限和执行器的 `shutdownTimeoutMs` 均须为 `[1, 2^31−1]` 毫秒内的整数。自定义窗口须由调用方保证不短于请求时限和退避上限。
- `IpcExecutor` 的 `startTimeoutMs` 默认为 `max(10_000, restartBackoffMs × 10)`，无论显式设置还是按默认值计算，都须为不超过 `2^31−1` 毫秒的有限正数。见[执行器选项](../packages/core/src/portal/executor/ipc-executor-options.ts)、[构造时校验](../packages/core/src/portal/executor/ipc-executor.ts)和[边界用例](../packages/core/tests/portal/executor/ipc-executor.options.test.ts)。

### 业务版本切换

版本入口由 `spawn` 选择。已就绪执行器的 `executor.switchTo({spawn})` 用于[业务版本切换](PROTOCOL.md#版本切换)，不用于[更换 IPC 协议](#发布与退回)。未受理的调用以普通 `Error` 拒绝；已受理后失败用 [isServerSwitchError](../packages/core/src/portal/executor/switch-failure.ts) 识别结构化错误。

**自定义 spawn 迁移。** 每代 [SpawnedServer](../packages/core/src/ipc/spawn-port.ts) 都必须实现 `onExitRecorded(notify): boolean`。这个登记位由 Portal 独占，不是多订阅事件。首次登记同步返回 `true`，已有退出记录则在返回前同步补报；此后即使在补报期间或 `exited` 结算后，重复登记也必须同步返回 `false`，不得调用新回调或替换原回调。包装内置 `spawnBunServer` 时原样转发该方法，不要提前占用登记位；需要观察退出结果时请订阅 `exited`。

记录退出（包括 `observed: false`）时必须先同步通知 Portal 一次，再进入其他可重入回调、由该退出引起的通道关闭、stderr 排空与 `exited` 结算。自行实现时推荐每代创建一个 `const exit = createServerExit()`，在返回的句柄中展开 `...exit.observation`；首次 `exit.record(status)` 返回 `true` 时开始有界排空，结束后调用 `exit.finish()`，不捕获 stderr 则立即调用。`lastExit()` 只提供纯日志快照，不确认写者退出。

登记位已被占用、缺失或无法同步确认登记时，Portal 在 `hello` 前淘汰该代。返回 `true` 表示适配器承担同步通知义务，不能用空实现或异步 `exited.then(...)` 代替；Portal 无法检测被隐瞒的退出。`lastExit()` 抛错或报告未通知的确定退出时，按适配器故障淘汰旧代；只有 `exited` 明确报告 `observed: true` 才解除写者屏障。恢复等待超时或确认失败后健康状态为 `blocked`，未过期缓冲请求及新请求以 `INTERNAL_ERROR` 失败。见 [ADR-0012](adr/0012-server-lifecycle-owner.md) 和[生命周期测试](../packages/core/tests/portal/executor/version-switch.lifecycle.test.ts)。

- 替换进程的 `ready` 不代表获选。正式选定后发送运行许可；确认前不放行请求。已提升但许可失败时切换拒绝并按新版本恢复，不回退旧写者。
- `ServerSwitchError.details` 给出失败阶段 `stage`、旧进程是否仍在服务 `previousServing`、新进程是否已提升 `promoted` 和关闭是否接管 `closeAborted`。`rolledBack: true` 表示[按原版本尝试恢复](../packages/core/src/portal/executor/version-switch.recovery.ts)，不表示旧版已就绪或数据已还原。
- `details.pendingExits` 统计结算时执行器跟踪的所有退出未确认进程，包括仍在服务的旧 Server 和未激活的替换进程。即使 `previousServing: true`，计数也可能非零，不能据此判断可立即重试。
- `details.stderrTail` 取自 `SpawnedServer.stderrTail()`，未实现该访问器的自定义 spawn 不带尾部。切换主动终止的进程（等待 `prepared` 或 `ready` 超时、`close()` 接管）在 details 中给出终止时已捕获的行，不承诺包含尚未由换行、EOF 或排空终结的部分行（partial）。切换等待比排空宽限多出的 250 ms 是工程调度余量，不保证任意调度下尾部无丢失；等待预算耗尽时可冻结当时的快照。

### 停止与故障

- `layer.stop()` 立即关闭请求事件和自主通知入口，发起许可撤销，停止接收新输入，丢弃待写事件并有界排空请求。已交给传输的帧无法保证撤回；这与业务热切换时旧代仍可交出在途工作的通知不同。已排队的请求仍可在预算内执行，等候 Session 屏障的请求可被关闭拒绝；排空后未取出的请求丢弃，不执行、不回执。见[关闭日志](PROTOCOL.md#关闭日志)。
- 确认旧写者退出要观察进程退出，不能只看 [`closed` 消息](PROTOCOL.md#关闭)。
- 执行器关闭、传输关闭依次执行，前一步失败不跳过后一步；单项失败直接传播，两项都失败时按此顺序用 `AggregateError` 报告。启动失败的清理失败只记录日志，调用方得到原始启动错误。之后的 `stop()` 复用关闭操作，按该次等待的结果报告失败；重复 `stop()` 返回同一结果，`stopped` 或 `listening: false` 不证明资源已释放。见 [failed start bounds transport cleanup](../packages/core/tests/portal/connection-layer.lifecycle.test.ts) 和 [preserves both close failures](../packages/core/tests/portal/connection-layer.shutdown.test.ts)。
- Portal 崩溃会丢失内存中的未确认输入。Server 检测到父进程丢失后尝试排空并关闭后端。
- Server 收到 `shutdown` 后，按消息的 `timeoutMs` 收尾；断链、父进程丢失、IPC 回调故障、触发源安装或 `granted` 发送失败、启动失败时用 [`ABORT_TIMEOUT_MS`](../packages/core/src/server/server-shutdown.ts)。[收尾](../packages/core/src/server/server-resources.ts)共用一个截止点：停收请求和内部工作，触发 `stopping`，等待已准入的请求和内部工作实际结束（含授权、Handler、事务结算和结果处理），逆序调用已登记清理函数，最后关库。一次请求或工作的超时、取消不等于实际收尾。
- 启动中止立即撤销注册权限，不等待不合作的 `register`；失败或中止同样释放已登记资源。单项失败不跳过后续项。预算耗尽时记录[残留和超时](PROTOCOL.md#关闭日志)，仍按序发起余下清理，不再等待；异步清理可能重叠，阻塞事件循环的同步代码无法抢占。入口 Promise 结算不代表资源已释放。

### 外部停止预算

进程管理器要给 `layer.stop()` 的请求排空、执行器关闭、传输停止三段等待留出余量。以毫秒计：

- `C` 为 `ConnectionLayerOptions.shutdownTimeoutMs`，`E` 为 `RequestExecutor.closeBudgetMs`。外部预算应大于 `C + max(C, E + S) + C`；未声明 `E` 时应大于 `3 × C`。`S` 为 [EXECUTOR_CLOSE_SLACK_MS](../packages/core/src/portal/connection-layer-options.ts)。[中段实际等待](../packages/core/src/portal/connection-layer.ts)封顶 `2^31−1` 毫秒。
- `IpcExecutor` 的 [E](../packages/core/src/shared/budget.ts) 为 `3 × I + SHUTDOWN_ACK_SLACK_MS + 4 × EXIT_WAIT_TIMEOUT_MS`，其中 `I` 是执行器自己的 `shutdownTimeoutMs`。见 [at the timer ceiling / gives the executor at least its declared close budget](../packages/core/tests/portal/connection-layer.shutdown.test.ts)。
