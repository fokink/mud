# INVARIANTS

产品承诺，违反任一条即为 bug；编号只增不改，删除的编号不回收。条文后的[查证入口](#查证入口)列出实现与可在测试文件中搜索的用例名片段。线字段和诊断见[协议](PROTOCOL.md)，配置与使用前提见[装配](INTEGRATION.md)。

- **INV-001 进程解耦**：业务进程可独立重启而不关闭连接层持有的客户端连接。
- **INV-002 唯一写者**：业务进程是存储的唯一写者，连接层不写存储，旧写者退出未被观测时不得激活或重启新写者。
- **INV-003 连接顺序**：同一 Connection 的框架非终态请求按接收顺序串行处理，成功请求在事务提交后才进入成功终态。
- **INV-004 Session 屏障**：同一已绑定 Session 的框架非终态请求串行处理，其终态屏障不因 holder 接管或连接断开而丢失。
- **INV-005 跨连接并发**：不同 Connection 在框架调度层并发处理，存储并行度受后端声明的 concurrency 能力约束。
- **INV-006 请求事务**：同一请求的存储调用共享一个事务上下文，提交与回滚强度不超过后端声明的事务能力。
- **INV-007 终态失效**：请求 deadline 从 executor 接纳开始计时，接纳前的连接输入队列排队与 Session 屏障等待不计入；超时即进入终态，任一终态后的事务上下文拒绝后续读写。
- **INV-008 输入有界**：连接输入队列与 Portal 未确认缓冲均有容量上限，满时显式拒绝新请求并记录，不静默丢弃；连接输入队列满时的拒绝，在该连接在途拒绝写出已达上限时不写出响应，仍记录。
- **INV-009 能力如实**：框架不假设后端具备未声明的存储能力。
- **INV-010 能力准入**：后端不满足 Extension 最低存储能力时拒绝注册该 Extension，其中 required 的 Extension 被拒绝时整个业务进程拒绝启动。
- **INV-011 重放语义**：恢复采用有界重试，可能重复执行，但不保证至少执行一次，业务自行保证幂等。
- **INV-012 崩溃恢复**：业务进程崩溃后连接层保留连接，并在恢复就绪后按原顺序重放仍在 deadline 与重放额度内的未确认输入。任一侧在关闭开始前发生 IPC handler 同步抛错，使该代 Server 失效并进入同一恢复规则，不污染 Portal 进程退出码；Server 关闭中的 handler 故障只记录，不覆盖原关闭结局。
- **INV-013 结构化日志**：框架日志使用稳定字段名的结构化记录。
- **INV-014 错误码稳定**：框架错误码可枚举，已有错误码不得复用表达新语义。
- **INV-015 传输独立**：框架核心不包含具体传输实现，也不 import 具体传输包。
- **INV-016 存储独立**：框架核心只定义存储接口与能力声明，不包含后端实现，也不 import 具体后端包。
- **INV-017 单连接事务**：声明 `concurrency: single` 的后端在内部串行化事务，同一时刻至多开启一个事务。
- **INV-018 事件有界**：连接层每处事件缓冲均有帧数与编码后字节数上限，溢出时以 `event-backlog` 请求传输断开当前 holder 并记录，无 holder 时按目标缺失丢弃并记录，且不改变请求终态。
- **INV-019 拒绝有界**：连接层不经请求队列写出的拒绝响应在每连接上有在途数量上限，已达上限时新的拒绝不写出并记录；连接层尚未以积压原因请求断开该连接时，以 `refusal-backlog` 请求传输断开该连接，且不改变已开始请求的终态。
- **INV-020 注册唯一**：同名方法使 Server 拒绝启动并指明方法和冲突双方扩展。每次注册结束或中止即撤销该注册器的权限，启动完成后封印注册表。
- **INV-021 实际收尾**：Server 停收并停止触发源后，在同一关闭期限内等待请求与内部工作实际退出和事务结算，再逆序释放已登记资源，最后关库。初始化失败或中止同样清理已取得资源；单项失败不跳过后续项，超预算记录残留并尽力清理。
- **INV-022 工作隔离**：内部工作独立标识和计时，不具备客户端身份或绑定权限，不自动重放；与请求共用事务和终态规则。两类上下文在终态或 Handler 结束后均不可继续读写、发射或变更 Session。迟到提交须诊断，不补发事件。
- **INV-023 工作有界**：内部工作按未实际收尾的数量限制准入，事件批次按发射条数、字节和目标总数设限，超限显式拒绝并记录。仅提交成功、未被抑制的工作可交出非空 Session 事件批次。
- **INV-024 自主运行许可**：准备期不开库、不启动自主工作。只有注册成功并获装配方批准的扩展，在 Portal 安装通知接收入口、正式选定世代并授予该代可撤销的许可后，才能启动触发源。初启、恢复、切换时，Portal 均须等待许可确认才宣告就绪、投递请求；许可失败不得静默降级。
- **INV-025 分源交付**：请求事件只随匹配当前尝试且未过期的成功结果交付。先向有效的发起连接应用 Session 变更，再编码响应；编码失败丢弃事件，不撤销提交或绑定。发起连接先写本次响应再写本次事件，其他目标不必等待。自主通知使用独立工作标识，只向明确的 Session 投递；来源由实际通道与 Portal 记录的世代决定。两类事件共用编码、目标解析、写者和背压，均尽力投递，可能丢失或重复。
- **INV-026 代际额度与停服**：每代未处理的自主通知批次数有上限。Server 发送前扣减额度，无额度立即丢弃并记录；Portal 处理或丢弃后只向仍有效的原代归还。热切换时旧代停收新工作，只允许停收前已准入且满足 INV-023 的工作在该代窗口内交付，封闭后拒绝迟到通知。Portal 停服立即关闭两类事件入口，丢弃未写事件并记录，已交给传输的帧不保证撤回。
- **INV-027 Server 请求有界**：每个 Server 独立限制未实际收尾的客户端请求尝试数。等待执行也占名额，满时在方法、Session、授权检查和事务排队前以 `FRAMEWORK_SERVER_BUSY` 拒绝并记录。超时、取消或释放 IPC 防重位不提前归还名额；容量限制不延长 Session 终态屏障，不与内部工作共用额度。

## 主动变更：自主通知与运行许可

- **INV-010、012、024**：为防止未获选的进程提前启动触发源，[扩展注册](../packages/core/src/server/server-startup.ts)对声明 `startWork` 的扩展增加显式批准检查；[启动与恢复](../packages/core/src/portal/executor/server-supervisor.ts)和[切换提升](../packages/core/src/portal/executor/version-switch.phases.ts)从等待 `ready` 改为还须确认 `granted`。许可握手有时限，提升前失败仍按原版本回滚规则，提升后失败按已选版本恢复。见 [a grant send throwing / missing confirmation / a recovery grant timeout](../packages/core/tests/portal/executor/ipc-executor.notices.test.ts)。
- **INV-013、018、022、023、025**：为让内部工作在提交后通知玩家而不冒用请求身份，[执行器启动](../packages/core/src/shared/executor.ts)须安装独立接收入口。两种来源复用[连接层投递](../packages/core/src/portal/connection-events.ts)与背压；[整批丢弃](PROTOCOL.md#事件丢弃日志)按请求或工作分别关联。见 [uses one encoding / a slow holder](../packages/core/tests/portal/connection-layer.notices.test.ts)。
- **INV-021、026**：为避免未处理批次在 IPC 堆积或跨代占用额度，[Server 发送](../packages/core/src/server/work-permit.ts)和[Portal 接收](../packages/core/src/portal/executor/notice-ingress.ts)按世代设限。热切换保留旧代排空窗口，[停服](../packages/core/src/portal/connection-layer.ts)则在请求排空前关闭两类事件入口，避免待写事件再次积压。见 [shutdown stops admission](../packages/core/tests/server/server-process.notices.test.ts) 和 [stop re-entered / Portal stop revokes](../packages/core/tests/portal/connection-layer.notices.test.ts)。

[执行器与 IPC 对端的迁移](INTEGRATION.md#迁移执行器与-ipc-对端)保留请求的尝试、时限、绑定与写出顺序、[客户端帧形状](PROTOCOL.md#客户端线格式)和错误码、原有日志字段及存储能力。两个示例和独立夹具的查证入口见[类型中立验证](INTEGRATION.md#类型中立验证)。

## 查证入口

### 进程、确认与恢复

- **INV-001**：[ServerSupervisor.onServerLost](../packages/core/src/portal/executor/server-supervisor.ts) 处理失效世代，不重建连接层。真实双进程用例 [a crash on the first execution](../tests/integration/two-process.recovery.test.ts) 检查原请求恢复成功。
- **INV-002**：[startAndServe](../packages/core/src/server/server-activation.ts) 与 [VersionSwitchPhases.activateReplacement](../packages/core/src/portal/executor/version-switch.phases.ts) 分隔准备与开库。见 [answers hello with prepared](../packages/core/tests/server/server-process.activation.prepare.test.ts)、[waits for the old process to exit](../packages/core/tests/portal/executor/version-switch.ordering.test.ts) 和 [does not restart the previous version](../packages/core/tests/portal/executor/version-switch.rollback.test.ts)。[关闭确认](PROTOCOL.md#关闭)不能解除写者屏障。
- **INV-011**：[DeliveryLedger.deliver](../packages/core/src/portal/executor/delivery-ledger.ts) 判定是否重放；[restarts after a crash](../packages/core/tests/portal/executor/ipc-executor.replay.test.ts) 核两项 ID 与计数，`gives up with FRAMEWORK_REPLAY_EXHAUSTED` 核上限。[尝试号](PROTOCOL.md#请求尝试凭据)不提供业务去重。
- **INV-012**：[PendingBuffer.undelivered](../packages/core/src/portal/executor/ipc-pending.ts) 与 [createInbox](../packages/core/src/ipc/channel.ts) 分别管理重投与通道消费。见 [orders a replay before a request queued](../packages/core/tests/portal/executor/ipc-executor.replay.test.ts)、[fault keeps the writer barrier](../packages/core/tests/portal/executor/ipc-executor.handler-fault.test.ts) 和真实进程 [fault retires the generation / a handler fault after shutdown starts](../tests/integration/ipc-handler-fault.test.ts)。

### 调度、事务与能力

- **INV-003**：[ConnectionWriter.submit](../packages/core/src/portal/connection-writer.ts) 与 [Dispatcher.dispatch](../packages/core/src/server/dispatcher.ts)；见 [processes requests on one connection strictly in order](../packages/core/tests/portal/connection-layer.request.outcome.test.ts) 和 [times out when a synchronous COMMIT](../packages/core/tests/server/dispatcher.timeout.test.ts)。
- **INV-004**：[SessionRouter.run / track](../packages/core/src/portal/session-router.ts) 跟踪未结束的请求而非仅跟踪路由。见 [successive takeovers / disconnecting an intermediate holder](../packages/core/tests/portal/connection-layer.session.takeover.test.ts) 和 [a bounded result write releases the Session terminal barrier](../packages/core/tests/portal/connection-layer.reply.test.ts)。
- **INV-005**：[onMessage](../packages/core/src/portal/connection-request.ts) 按连接调度；见 [processes requests on different connections concurrently](../packages/core/tests/portal/connection-layer.request.outcome.test.ts)、[runs two transactions concurrently](../packages/storage-postgres/tests/postgres-backend.test.ts) 与 INV-017。
- **INV-006**：[ServerExecution.execute](../packages/core/src/server/execution.ts) 建立请求事务，[guard](../packages/core/src/server/dispatcher-scope.ts) 保护四个入口。见 [rejects both write methods but permits reads](../packages/core/tests/server/dispatcher.transaction.test.ts) 和 [preserves earlier rows](../tests/integration/dispatcher-transaction.test.ts)；[读写分类](INTEGRATION.md#存储)由调用方负责。
- **INV-007**：[PendingBuffer.add](../packages/core/src/portal/executor/ipc-pending.ts) 开始计时，[DeliveryLedger.acceptResult](../packages/core/src/portal/executor/delivery-ledger.ts) 复核截止点。见 [sends and enforces / recovery from](../packages/core/tests/portal/executor/ipc-executor.clock.test.ts)、[expiry takes precedence](../packages/core/tests/server/dispatcher.timeout.test.ts)、[reports expiry before the failed-write marker](../packages/core/tests/server/dispatcher.transaction.test.ts)。
- **INV-009**：[checkBackendCapabilities / checkWireCapabilities](../packages/core/src/storage/capabilities.ts) 校验声明，不替后端兑现能力。见 [both entries reach the expected verdict](../packages/core/tests/storage/capabilities.test.ts) 与 [four weak dimensions](../packages/core/tests/server/server-process.degradation.test.ts)。
- **INV-010**：[unmetRequirements](../packages/core/src/storage/requirements.ts) 与 [registerExtensions](../packages/core/src/server/server-startup.ts)；见 [skips an extension / a required extension](../packages/core/tests/server/server-process.extension.test.ts) 和[真实进程同场景](../tests/integration/two-process.extension.test.ts)。
- **INV-017**：[SqliteBackend.transaction](../packages/storage-sqlite/src/sqlite-backend.ts) 在后端内排队；[SQLite 套件](../packages/storage-sqlite/tests/sqlite-backend.test.ts) 运行 [concurrency must match its declaration](../packages/test-support/src/storage-contract.ts)，检查回调等待期间不交错、并发峰值为一。

### 容量、诊断与包边界

- **INV-008**：[refuseQueue](../packages/core/src/portal/connection-admission.ts) 与 [IpcExecutor.refuseQueueFull](../packages/core/src/portal/executor/ipc-executor.ts)；见 [malformed frames consume the same bounded backlog](../packages/core/tests/portal/connection-layer.queue.test.ts) 和 [reports a full buffer ahead of a duplicate](../packages/core/tests/portal/executor/ipc-executor.handshake.test.ts)。
- **INV-013**：[JsonLogger](../packages/core/src/logging/json-logger.ts) 与 [requestLogFields](../packages/core/src/shared/identity.ts)；见 [one line of valid JSON](../packages/core/tests/logging/json-logger.test.ts)、[keeps a newly bound session distinct](../packages/core/tests/server/request-runner.result.test.ts) 及[诊断字段](PROTOCOL.md#请求与存储日志)。
- **INV-014**：[WIRE_CODES / describeFailure](../packages/core/src/shared/wire-codes.ts)；[matches the wire code snapshot / degrades an ordinary Error](../packages/core/tests/shared/wire-codes.test.ts) 检查集合和透传边界，逐码行为见[错误码语义](PROTOCOL.md#错误码语义)。
- **INV-015**：[Transport](../packages/core/src/transport/types.ts) 由 [ConnectionLayerOptions](../packages/core/src/portal/connection-layer-options.ts) 注入。[core package boundary](../tests/architecture/core-boundary.test.ts) 检查包依赖、公开入口、模块导入及常见的内嵌传输与后端实现。
- **INV-016**：[StorageBackend](../packages/core/src/storage/types.ts) 由 [createBackend](../packages/core/src/server/server-startup.ts) 注入。与 INV-015 共用 [core package boundary](../tests/architecture/core-boundary.test.ts) 专测。
- **INV-018**：[ConnectionWriter.enqueue](../packages/core/src/portal/connection-writer.ts) 与 [enqueueSessionEvent](../packages/core/src/portal/session-event-queue.ts) 各自设限。见 [closes the connection / closes the Session holder / no holder](../packages/core/tests/portal/connection-layer.events.backlog.test.ts) 及 [a timed-out event remains charged](../packages/core/tests/portal/connection-layer.event-dispatch.test.ts)。
- **INV-019**：[writeRefusal / refuseOverBound](../packages/core/src/portal/connection-admission.ts)；见 [only settled refusal sends free capacity / already closing for an event backlog](../packages/core/tests/portal/connection-layer.queue.test.ts)。[发送等待超时](INTEGRATION.md#容量健康与部署)不等于底层写出结束。

### 注册、执行与资源

- **INV-020**：[registerExtensions](../packages/core/src/server/server-startup.ts) 与 [Dispatcher.register / seal](../packages/core/src/server/dispatcher.ts)；见 [a duplicate method remains diagnosable / a retained registrar / an earlier promise reaction / aborting registration](../packages/core/tests/server/server-process.registration.contract.test.ts)。
- **INV-021**：[ServerResources](../packages/core/src/server/server-resources.ts)；见 [partial acquisitions / one deadline covers every extension / shutdown snapshots](../packages/core/tests/server/server-resources.test.ts)、[createBackend returning a pending / a stop during option validation](../packages/core/tests/server/server-startup.test.ts)、[startup stop budget / failed creation / before a runner is installed](../packages/core/tests/server/server-process.activation.stop-budget.test.ts) 和 [SQLite、PostgreSQL 的实际回滚及关库顺序](../tests/integration/server-execution.test.ts)。
- **INV-022**：[ServerExecution.execute](../packages/core/src/server/execution.ts) 与 [assertActive](../packages/core/src/server/dispatcher-scope.ts)；见 [no request authority / an earlier promise reaction / a request returning a pending / a stopped abort event / a revoked Proxy](../packages/core/tests/server/execution.work.test.ts)、[a revoked Proxy thrown by a request handler](../packages/core/tests/server/request-runner.result.test.ts)、[closes storage and session binding](../packages/core/tests/server/dispatcher.transaction.test.ts) 和 [during commit suppresses events](../tests/integration/server-execution.test.ts)。
- **INV-023**：[ServerExecution.runWork](../packages/core/src/server/execution.ts) 与 [EventBuffer](../packages/core/src/server/dispatcher-scope.ts)；见 [retains capacity / work event budgets](../packages/core/tests/server/execution.work.test.ts)、[rejects and records / only matching credits](../packages/core/tests/server/server-process.notices.test.ts) 及[工作与批次上限](INTEGRATION.md#server-内部工作)。
- **INV-024**：[WorkPermit.accept](../packages/core/src/server/work-permit.ts)；见 [prepared opens nothing / unapproved extension / a failing trigger](../packages/core/tests/server/server-process.notices.test.ts)、[ready alone / an unobserved writer exit / missing confirmation](../packages/core/tests/portal/executor/ipc-executor.notices.test.ts)。
- **INV-025**：[请求结算](../packages/core/src/portal/connection-request.ts)与[共享投递](../packages/core/src/portal/connection-events.ts)；见 [another target receives / the response precedes](../packages/core/tests/portal/connection-layer.events.outcome.test.ts)、[preserves commit and binding](../tests/integration/work-notices.test.ts) 和[真实表决广播与快照](../tests/integration/no-room-vote.test.ts)。
- **INV-026**：[NoticeIngress](../packages/core/src/portal/executor/notice-ingress.ts)；见 [only matching credits](../packages/core/tests/server/server-process.notices.test.ts)、[drain accepts / credits follow](../packages/core/tests/portal/executor/ipc-executor.notices.test.ts)、[a slow holder / Portal stop revokes](../packages/core/tests/portal/connection-layer.notices.test.ts)。
- **INV-027**：[RequestRunner.accept](../packages/core/src/server/request-runner.ts) 和直接调度共用 [ServerExecution.admitRequest / Admission.release](../packages/core/src/server/execution.ts)。见 [reserves before start / a synchronous result callback](../packages/core/tests/server/request-runner.reuse.test.ts)、[policy retains capacity / a driver rejection / internal work budgets](../packages/core/tests/server/execution.requests.test.ts) 和 [SQLite、PostgreSQL 排队、回调及提交窗口](../tests/integration/server-execution.test.ts)。[请求上限](INTEGRATION.md#server-请求准入)与 INV-008、INV-023、INV-026 分开计量。
