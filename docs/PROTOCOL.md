# PROTOCOL

[产品承诺](INVARIANTS.md)规定框架必须保证什么，[装配指南](INTEGRATION.md)说明如何配置。下文的对象是字段示意，不是可直接发送的 JSON；`?` 表示可省略。英文用例名片段可在链接的测试文件中搜索。

## 客户端线格式

默认 [JsonCodec.encode / decode](../packages/core/src/shared/codec.ts) 使用 JSON；替换 `Codec` 可改变编码。`payload` 和 `result` 由业务解释；值为 `undefined` 时 JSON 可省略该字段。

| 帧       | 形状                                        | 查证                                                                                                          |
| -------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 请求     | `{id, method, payload?}`                    | [rejects a non-object / missing id or method](../packages/core/tests/portal/connection-layer.codec.test.ts)   |
| 成功响应 | `{id, ok: true, result}`                    | [keeps a success with no value distinguishable](../packages/core/tests/portal/connection-layer.codec.test.ts) |
| 失败响应 | `{id, ok: false, error: {code, message}}`   | [writes the error branch without a result](../packages/core/tests/portal/connection-layer.codec.test.ts)      |
| 事件     | `{kind: 'event', eventId, event, payload?}` | [sends the response first and the event right behind it](../tests/integration/server-events.test.ts)          |

请求必须是对象，`id`、`method` 必须是非空字符串。`id` 对应上下文的 `clientRequestId`，不是 Portal 分配的 `requestId`，不得作为可信身份或唯一性凭据。响应回填 `id`，不带 `kind`，`ok` 必填。连接层按以下顺序处理入站帧：

1. 关闭开始后收到输入，拒绝码为 `FRAMEWORK_SHUTDOWN`；可解码时回填 `id`，否则用 `''`。
2. 未开始关闭时，[忽略未跟踪连接的输入](../packages/core/tests/portal/connection-layer.disconnect.test.ts)。已跟踪连接的输入队列已满时，拒绝码为 `FRAMEWORK_QUEUE_FULL`，坏帧也按队列满处理，无法关联时用 `''`。以上两类拒绝绕过请求队列；[在途拒绝已满](#积压日志)时不写响应，仍记录。
3. 未满时，坏帧与其它输入一起排队，轮到它时以 `INVALID_ENVELOPE` 和 `id: ''` 拒绝。

见 [onMessage](../packages/core/src/portal/connection-request.ts)、[refuseAfterShutdown / refuseQueue](../packages/core/src/portal/connection-admission.ts)、[rejectEnvelope](../packages/core/src/portal/connection-reply.ts)；用例 [refuses an undecodable frame](../packages/core/tests/portal/connection-layer.shutdown.test.ts)、[malformed frames consume / bounds shutdown refusals](../packages/core/tests/portal/connection-layer.queue.test.ts)。

事件不带请求的 `id`。[deliverRequestEvents](../packages/core/src/portal/connection-events.ts) 按请求内从 0 开始的发射序分配 `eventId`，格式为 `${requestId}:${index}`。一次广播的目标共享该 ID，重复目标可收到多份；它不含尝试号，不保证全局唯一或可靠送达。见 [encodes one shared frame / duplicate targets](../packages/core/tests/portal/connection-layer.events.broadcast.test.ts)。客户端忽略未知帧类型，不因事件帧断开连接。合法事件帧中的未知事件名由应用处理。帧分流见 [parseFrame](../examples/game-slice/src/client-lib.ts) 和 [unknown frames do not settle calls](../examples/game-slice/tests/client-lib.test.ts)。

## 进程间握手顺序

Portal 是连接层进程，Server 是业务进程。IPC 传结构化对象，不套用客户端 JSON。每条消息都有 `type`；[KNOWN_TYPES](../packages/core/src/ipc/protocol-messages.ts) 列出下表九种类型。[parseIpcMessage](../packages/core/src/ipc/protocol-parse.ts) 拒绝未知类型和当前分支中不合法的必填或可选字段，只提取当前分支的字段；解析通过不代表阶段正确。见 [accepts every message / keeps extra fields / never throws](../packages/core/tests/ipc/protocol.validation.test.ts)。

| `type`     | 发起方 | 其余字段与条件                                                                                                              |
| ---------- | ------ | --------------------------------------------------------------------------------------------------------------------------- |
| `hello`    | Portal | 无，开始准备                                                                                                                |
| `prepared` | Server | `pid` 为正整数，只表示可激活                                                                                                |
| `activate` | Portal | 无，允许初始化存储                                                                                                          |
| `ready`    | Server | 正整数 `pid`、完整的 [capabilities](INTEGRATION.md#存储)                                                                    |
| `request`  | Portal | `requestId`、`attemptId`、`connectionId`、`clientRequestId?`、`sessionId?`、`method`、`payload`、`timeoutMs`、`replayCount` |
| `cancel`   | Portal | `requestId`、`attemptId`、非空字符串 `code`                                                                                 |
| `result`   | Server | `requestId`、`attemptId`、`requestSessionId?`、布尔值 `ok` 及对应分支                                                       |
| `shutdown` | Portal | `timeoutMs` 为[关闭预算](#关闭)，不是请求时限                                                                               |
| `closed`   | Server | `reason` 为字符串，正常关闭为 `shutdown`                                                                                    |

表中形状对应发送端类型。解析原始对象时，缺少 `request.payload`、成功结果的 `result` 或事件的 `payload` 等同于该值为 `undefined`，见 [accepts a request without sessionId or payload](../packages/core/tests/ipc/protocol.request.test.ts)、[keeps a success result that carries no value](../packages/core/tests/ipc/protocol.result.test.ts) 和 [keeps an undefined payload](../packages/core/tests/ipc/protocol.event.test.ts)。这不适用于 `attemptId`。

- 三种请求相关消息中的 `requestId` 均为非空字符串，[尝试号](#请求尝试凭据)另有约束。`request` 的 `connectionId`、`method` 和提供的可选标识须为非空字符串。可选标识缺席或为 `undefined` 时表示没有该值；`payload` 可为 `undefined`。`timeoutMs` 是有限正数，表示剩余毫秒；`replayCount` 是非负整数，首投为 0。见 [buildRequest](../packages/core/src/ipc/protocol-parse.ts) 和 [accepts a request without / rejects an empty / negative replayCount](../packages/core/tests/ipc/protocol.request.test.ts)。
- `result`：两分支均用 `requestSessionId` 回显入口 `sessionId`，有值时为非空字符串，只用于关联，不进入 `ExecutorOutcome`。`ok: false` 要求 `error` 含非空字符串 `code` 和字符串 `message`，不读取变更与事件。`ok: true` 携带 `result`（值可为 `undefined`），可附 `sessionChange` 和 `events`。变更为 `{type: 'bind', sessionId}`（非空字符串）或 `{type: 'unbind'}`（不得给出 Session 值）。见 [buildResult / readSessionChange](../packages/core/src/ipc/protocol-parse.ts)、[accepts a failed result / rejects an unbind / rejects a ready](../packages/core/tests/ipc/protocol.result.test.ts) 和 [keeps the request session echo out](../packages/core/tests/portal/executor/ipc-executor.result.test.ts)。
- 成功分支的 `events` 按发射序排列，元素为 `{targets, event, payload}`，`event` 为非空字符串，`payload` 可为 `undefined`。目标为 `{kind: 'connection', connectionId}` 或 `{kind: 'session', sessionId}`，ID 非空。`events`、`targets` 都须为非空数组；空洞或任一元素畸形时拒收整条成功结果。没有事件时省略 `events`。IPC 没有独立事件消息，也不传 `eventId`。见 [checkEventList](../packages/core/src/shared/event-list.ts)、[rejects a sparse events list / ignores events on a failed result / rejects a standalone event](../packages/core/tests/ipc/protocol.event.test.ts)。

### 请求尝试凭据

`request`、`cancel` 和 `result` 都必须带 `attemptId`，取值为 `1` 至 `Number.MAX_SAFE_INTEGER` 的整数。它与 `requestId` 一起标识一次准入，不是客户端 `id`、业务幂等键或鉴权凭据。

- Portal 在单个 `IpcExecutor` 生命周期内为新准入单调分配尝试号，耗尽后拒绝新准入，不回绕。前一次请求结算后可复用 `requestId`，但须换号。重放则保持两项 ID 不变，递增 `replayCount`，只下发剩余预算。
- Server 只对同一在途 `(requestId, attemptId)` 防重。接受取消或进入结果回报阶段即释放该尝试的准入位，不保留终态历史。新尝试不必等旧 Handler 退出、旧结果发送返回或旧 `cancel` 到达。
- `cancel` 沿用原请求的两项 ID，仅在精确匹配时生效。合法但错号或未知的取消只记录诊断，即使同 ID 仅有一个在途尝试也不推断目标。取消没有独立确认消息。
- Server 在成功、失败、关停拒绝和去事件重发的 `result` 中都原样回显两项 ID。Portal 只用 deadline 前到达、与当前在途尝试匹配的合法结果结算；错号或终态后的结果不影响新尝试。

缺号、显式 `undefined` 或非法值均在解析时拒收，记录 warn `ipc message rejected`。Server 记录 `code: INVALID_IPC_MESSAGE` 和 `reason`，不执行、不取消、不回包；Portal 记录 `pid` 和 `reason`，不结算、不变更 Session、不发布事件，原 deadline 继续生效。解析拒绝不计作迟到结果或 `EVENTS_DROPPED`。

Portal、Server 与自定义对端须同版升级或回滚。发送、校验、匹配和回显均须同步迁移，握手不协商协议版本，`ready` 不证明混版可用。

**准入与结算的查证顺序**：

1. [readAttemptId](../packages/core/src/ipc/protocol-parse.ts) 与[类型负例](../packages/core/tests/ipc/protocol.typecheck.ts)：[require a positive safe integer](../packages/core/tests/ipc/protocol.validation.test.ts) 覆盖缺号、非法值和边界。双端拒收见 [missing only its attemptId](../packages/core/tests/server/server-process.requests.test.ts)、[rejects untagged cancels](../packages/core/tests/server/server-process.cancel.test.ts)、[an untagged success](../packages/core/tests/portal/executor/ipc-executor.events.test.ts)。
2. [IpcExecutor.execute](../packages/core/src/portal/executor/ipc-executor.ts) 先拒绝[显式空 `clientRequestId`](../packages/core/tests/portal/executor/ipc-executor.result.test.ts)，再查执行器状态。未启动、启动失败或恢复阻塞时返回 `INTERNAL_ERROR`，关闭中或已关闭时返回 `FRAMEWORK_SHUTDOWN`。可准入时先查缓冲容量，再查重复在途 `requestId` 和[序号耗尽](../packages/core/src/portal/executor/ipc-pending.ts)，后两者拒绝为 `INTERNAL_ERROR`。见 [before start / reports a full buffer ahead of a duplicate](../packages/core/tests/portal/executor/ipc-executor.handshake.test.ts)、[after a failed start / an exit wait timeout](../packages/core/tests/portal/executor/ipc-executor.restart.test.ts) 和 [while closing / after close](../packages/core/tests/portal/executor/ipc-executor.close.test.ts)。通用 [ExecutorRequest](../packages/core/src/shared/executor.ts) 不带尝试号，`RequestExecutor.cancel(requestId, code)` 仍为两参；[请求出口 requestOutcome](../packages/core/src/server/request-runner.ts)和 [Dispatcher.cancel](../packages/core/src/server/dispatcher.ts) 则按尝试定位。
3. [RequestRunner.accept / cancel](../packages/core/src/server/request-runner.ts) 先忽略精确重复的在途投递，再判断是否停收。每个尝试首次重复时记 warn `DUPLICATE_REQUEST`，含[请求身份](#请求与存储日志)、`code`、`reason` 和重复投递的 `replayCount`，已知时带 `extension`。取消获准后不回报结果，执行前收到取消可跳过 Handler。未知请求的取消记 debug，带 `requestId`、`code`、`reason`；错号同为 debug，不带 `code`，仅同 ID 恰有一个在途尝试时可补该尝试的身份与 Extension 供诊断。释放准入位后，排空仍独立跟踪执行工作。见 [logs DUPLICATE_REQUEST once](../packages/core/tests/server/server-process.requests.test.ts)、[a new admission can overtake / synchronous result callback](../packages/core/tests/server/request-runner.reuse.test.ts)、[an accepted cancel sends nothing / cancel of an unknown request](../packages/core/tests/server/request-runner.cancel.test.ts) 和 [rejects untagged cancels / same delivery batch](../packages/core/tests/server/server-process.cancel.test.ts)。
4. [resultEnvelope / report](../packages/core/src/server/request-result-writer.ts) 回显身份；[DeliveryLedger.acceptResult](../packages/core/src/portal/executor/delivery-ledger.ts) 先匹配尝试，再比较单调截止点。错号结果不能触发当前请求过期，匹配但到点即超时。见 [echoes the attemptId](../packages/core/tests/server/server-process.requests.test.ts)、[refusing during shutdown](../packages/core/tests/server/request-runner.result.test.ts)、[falls back to the bare result](../packages/core/tests/server/request-runner.events.test.ts)、[an old success cannot bind](../packages/core/tests/portal/executor/ipc-executor.cancel.test.ts) 和 [a stale attempt cannot expire / sends and enforces](../packages/core/tests/portal/executor/ipc-executor.clock.test.ts)。

### 启动与恢复

1. Portal spawn Server，发送 `{type: 'hello'}`。
2. Server 返回 `{type: 'prepared', pid}`；此时不打开存储、不注册 Extension、不执行 Handler。
3. Portal 在写者屏障允许时发送 `{type: 'activate'}`。
4. Server 初始化后端、校验能力并注册 Extension。重名方法拒绝启动，记录 error `SERVER_STARTUP_FAILED`，`reason` 含首次冲突的方法名和双方扩展名；即使扩展捕获冲突后改抛其他错误或后续扩展失败，仍优先报告该冲突。每个注册器仅在所属钩子运行期间有效，详见[注册契约](INTEGRATION.md#扩展注册与资源)。封印注册表、安装请求处理器后返回 `{type: 'ready', pid, capabilities}`。
5. Portal 收到 `ready` 后才投递请求；初次启动时也在此后开始接受连接。

初次 `IpcExecutor.start()` 的总等待受 `startTimeoutMs` 限制，重试不延长总时限；自动恢复的每一代分别受同值握手时限约束。重复或不合阶段的屏障消息不推进握手，退役世代的握手消息不改变当前世代状态。`generation` 区分进程世代，不代替结果的尝试匹配。

- [ServerProcess.onMessage](../packages/core/src/server/server-process.ts) 对反向消息或重复 `hello` 记 warn `UNEXPECTED_IPC_MESSAGE`；`activate` 在启动中重复只记 debug，其余非准备阶段记 warn `ACTIVATE_IGNORED`。上述两种 warn 均带 `code`、`reason`。请求处理器安装前忽略请求和取消，二者合计只对首条记 warn `REQUEST_BEFORE_READY` 或 `CANCEL_BEFORE_READY`，均带 `code`、`phase`、`reason`；请求带[请求身份](#请求与存储日志)，取消只补 `requestId`、`cancelCode`。见 [answers hello / only after activate](../packages/core/tests/server/server-process.activation.prepare.test.ts) 和 [ignores requests and cancels / ignores an activate](../packages/core/tests/server/server-process.activation.handshake.test.ts)。
- [onServerMessage](../packages/core/src/portal/executor/ipc-inbound.ts) 对反向消息也记 warn `ipc message rejected`，带 `pid`、`reason`。见 [sends hello / does not accept ready](../packages/core/tests/portal/executor/ipc-executor.handshake.test.ts) 和 [starts the executor before the transport](../packages/core/tests/portal/connection-layer.lifecycle.test.ts)。
- [ServerSupervisor.recoverAfterExits](../packages/core/src/portal/executor/server-supervisor.ts) 在确认退出后恢复；退出等待超时则阻止重启，缓冲与新请求以 `INTERNAL_ERROR` 失败。恢复就绪按同连接原顺序投递，先查截止点，再查重放额度。见 [an exit wait timeout / a recovery generation stuck](../packages/core/tests/portal/executor/ipc-executor.restart.test.ts)、[replays one connection / gives up](../packages/core/tests/portal/executor/ipc-executor.replay.test.ts) 和[退避配置](INTEGRATION.md#请求时限与恢复)。

### 版本切换

在 `ready` 且没有其它未确认退出进程时才能发起切换，同一时间只受理一次。

1. 新 Server 完成 `hello → prepared`；切换期间的请求按容量与各自 deadline 缓冲，不再投递给旧 Server。
2. Portal 与旧 Server 执行关闭握手，并确认旧进程退出；`closed`、kill 返回或退出等待超时均不能替代退出确认。
3. Portal 向新 Server 发送 `activate`，等待 `ready`；prepared 与 ready 两段等待分别受 `startTimeoutMs` 限制。
4. 新 Server 提升为当前进程，缓冲请求按同连接原顺序投递，目标 spawn 用于后续崩溃恢复。

提升前失败：原进程未退役且仍在服务时继续使用它；已退役或自行崩溃则用切换前的 spawn 恢复，须先确认所有可能持有存储的进程退出。关闭可接管切换，不再恢复。见 [switchTo](../packages/core/src/portal/executor/version-switch.ts)、[VersionSwitchPhases](../packages/core/src/portal/executor/version-switch.phases.ts)、[VersionSwitchRecovery](../packages/core/src/portal/executor/version-switch.recovery.ts) 和 [retires the old process / rejects a second concurrent switch](../packages/core/tests/portal/executor/version-switch.ordering.test.ts)、[keeps the old server / rolls back / does not restart](../packages/core/tests/portal/executor/version-switch.rollback.test.ts)、[close waits for a replacement](../packages/core/tests/portal/executor/version-switch.close.test.ts)。[失败详情](INTEGRATION.md#业务版本切换)是结算时的快照。

### 关闭

`IpcExecutor.close()` 的 [doClose](../packages/core/src/portal/executor/executor-shutdown.ts) 先中止切换。[failUndelivered](../packages/core/src/portal/executor/delivery-ledger.ts) 以 `FRAMEWORK_SHUTDOWN` 结束未投递的请求；若没有当前 Server 或其链路已关闭，则结束全部未确认请求。执行器给其余请求 `shutdownTimeoutMs` 排空，超时后同样以 `FRAMEWORK_SHUTDOWN` 结算，不再重启。见 [never reached a server / fails pending requests / does not restart while closing](../packages/core/tests/portal/executor/ipc-executor.close.test.ts)。

1. Portal 向仍就绪且链路未关闭的 Server 发送 `{type: 'shutdown', timeoutMs}`，声明 Server 停收、排空两种工作、释放扩展资源与关库的整体预算；`timeoutMs` 必须是不超过 2147483647（`setTimeout` 的最大延迟）的正数，否则 Server 记录 `INVALID_IPC_MESSAGE` 并忽略这条 `shutdown`。
2. Server 的有界关闭流程结束后尝试发送 `{type: 'closed', reason: 'shutdown'}`，再关闭 IPC。未激活时不打开存储；已激活但尚未 `ready` 时中断启动，撤销注册权限并释放已取得的资源。
3. Portal 有界等待确认与进程退出，必要时 kill 后再次有界等待；仍无法确认退出则关闭失败，并保留写者屏障。

`closed` 只表示有界关闭流程结束，不代表后端关闭成功或资源已释放。回调或事务仍未退出、扩展清理失败、后端关闭失败、超时或创建仍未完成时都可能发送 `closed`，详见[关闭日志](#关闭日志)。旧写者退出必须以进程退出观测为准。

处理器仍在时，停收后的新请求记 warn `SERVER_SHUTTING_DOWN`（`code`、`reason`、[请求身份](#请求与存储日志)和可得的 `extension`）并回报 `FRAMEWORK_SHUTDOWN`；原在途请求可正常完成。重复关闭不刷新预算，记 warn `SHUTDOWN_IN_PROGRESS`（`code`、`reason`）。见 [readTimerDelay](../packages/core/src/ipc/protocol-parse.ts) 与 [bounds a shutdown budget](../packages/core/tests/ipc/protocol.request.test.ts)、[ServerShutdown.begin](../packages/core/src/server/server-shutdown.ts) 与 [answers every request / shares one deadline](../packages/core/tests/server/server-process.shutdown.test.ts)、[doClose](../packages/core/src/portal/executor/executor-shutdown.ts) 与 [another generation / acknowledges closed but never exits](../packages/core/tests/portal/executor/ipc-executor.close.test.ts)。

## 错误码语义

失败响应的 `error.code` 取框架码或显式 `BusinessError` 的非空业务码，`message` 不是稳定契约。驱动、运行时异常上偶然的 `code` 和空业务码均映射为 `INTERNAL_ERROR`。框架码按 [WIRE_CODES / describeFailure](../packages/core/src/shared/wire-codes.ts) 的显式集合判定，不看前缀。`failureLogLevel` 对业务码、`AUTH_REQUIRED`、`FORBIDDEN` 取 warn，对其余框架失败取 error；具体拒绝或写出点可另记诊断。见 [matches the wire code snapshot / passes a non-empty BusinessError / degrades an ordinary Error](../packages/core/tests/shared/wire-codes.test.ts)。

| 码                           | 含义                                     | 对应路径与用例                                                                                                                                                                                     |
| ---------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FRAMEWORK_TIMEOUT`          | 请求到达 deadline                        | [DeliveryLedger.expire](../packages/core/src/portal/executor/delivery-ledger.ts) · [beats a delayed deadline timer](../packages/core/tests/portal/executor/ipc-executor.timeout.test.ts)           |
| `FRAMEWORK_QUEUE_FULL`       | 连接输入队列或 Portal 未确认缓冲已满     | [输入拒绝](#客户端线格式)与[执行器准入](#请求尝试凭据)                                                                                                                                             |
| `FRAMEWORK_SHUTDOWN`         | 请求因关闭未取得成功确认                 | [关闭](#关闭) · [close fails a request that never reached a server](../packages/core/tests/portal/executor/ipc-executor.close.test.ts)                                                             |
| `FRAMEWORK_REPLAY_EXHAUSTED` | 重放额度用尽                             | [DeliveryLedger.deliver](../packages/core/src/portal/executor/delivery-ledger.ts) · [gives up with FRAMEWORK_REPLAY_EXHAUSTED](../packages/core/tests/portal/executor/ipc-executor.replay.test.ts) |
| `TRANSPORT_CLOSED`           | 请求因传输关闭而结束                     | [cancelQuietly](../packages/core/src/portal/connection-request.ts) · [calls the executor cancel](../packages/core/tests/portal/connection-layer.disconnect.test.ts)                                |
| `TRANSPORT_SEND_FAILED`      | 结果无法写回                             | [sendReply](../packages/core/src/portal/connection-reply.ts) · [a result write that never settles](../packages/core/tests/portal/connection-layer.reply.test.ts)                                   |
| `INVALID_ENVELOPE`           | 入站帧不能解码为合法请求                 | [输入拒绝](#客户端线格式) · [answers invalid JSON](../packages/core/tests/portal/connection-layer.codec.test.ts)                                                                                   |
| `UNKNOWN_METHOD`             | 未注册该 method                          | [Dispatcher.dispatch](../packages/core/src/server/dispatcher.ts) · [an unknown method stays UNKNOWN_METHOD](../packages/core/tests/server/dispatcher.access.test.ts)                               |
| `INTERNAL_ERROR`             | 内部失败、未声明的业务异常或结果编码失败 | [encodeReply](../packages/core/src/portal/connection-reply.ts) · [a response that cannot be encoded](../packages/core/tests/portal/connection-layer.events.outcome.test.ts)                        |
| `AUTH_REQUIRED`              | Handler 要求 Session，入口未携带         | [Dispatcher.dispatch](../packages/core/src/server/dispatcher.ts) · [a default handler requires a session](../packages/core/tests/server/dispatcher.access.test.ts)                                 |
| `FORBIDDEN`                  | `authorize` 返回 `false`                 | [decideAccess](../packages/core/src/server/dispatcher.ts) · [a false decision refuses](../packages/core/tests/server/dispatcher.authorize.test.ts)                                                 |

按 method、入口 Session、`authorize` 的顺序检查。授权抛错（包括 `BusinessError`）或返回非布尔值映射为 `INTERNAL_ERROR`；超时或取消已胜出时不采纳迟到决定。见 [a truthy non-boolean / a policy throwing / an accepted cancel wins](../packages/core/tests/server/dispatcher.authorize.test.ts)。

码可枚举不代表客户端必能收到失败帧。断线或写出失败时可能只见日志。`encodeReply` 编码失败先记 error `INTERNAL_ERROR`，再尝试编码同 `id` 的错误响应；再次失败记 warn `TRANSPORT_SEND_FAILED`（`stage: 'encode'`），不写帧。发送失败或等待超时则记同一 warn 码（`stage: 'send'`），均含 `connectionId` 和 `reason`。见 [a fallback that cannot be encoded](../packages/core/tests/portal/connection-layer.events.outcome.test.ts)。下文其它诊断码不加入框架错误码集合。

[WebSocket 适配包](../packages/connector-ws/src/close-codes.ts) 将 `connection-limit`、`event-backlog`、`refusal-backlog` 映射为 `1013`。传输可在 `close()` 内或之后报告断开，连接层[按相同规则处理这两种时序](../packages/core/tests/portal/connection-layer.queue.test.ts)（`with the report $report`）；其他传输自行映射。WS 自身发送队列溢出也尝试 `1013`，有时限的排队发送过期则终止连接，不等待关闭帧。见 [WsTransport.overflow / abandon](../packages/connector-ws/src/ws-transport.ts)、[maps the framework / send-backlog close code / drops it on timeout](../packages/connector-ws/tests/ws-transport.send.test.ts) 和[逐帧截止点](INTEGRATION.md#容量健康与部署)。

## 请求与存储日志

下文列出框架提供的字段，不含自定义 logger 的额外绑定。默认 [JsonLogger](../packages/core/src/logging/json-logger.ts) 按级别过滤，输出 `level`、`time`、`msg`；字段无法序列化时输出简化记录。见 [one line of valid JSON / degrades to a simplified line](../packages/core/tests/logging/json-logger.test.ts)。

[请求身份](../packages/core/src/shared/identity.ts)包含 `requestId`、`connectionId`，入口有值时加 `clientRequestId`、`sessionId`。`sessionChange` 不覆盖入口身份，见 [keeps a newly bound session distinct](../packages/core/tests/server/request-runner.result.test.ts)。Server 已知注册信息时可带 `extension`；`attemptId` 不是通用日志字段。

- `storage capability degraded`（warn）：Server 启动时按[降级维度](../packages/core/src/storage/degradations.ts)各记一次：`transactions` 非 `full`、`concurrency` 为 `single`、`snapshotRead` 或 `uniqueConstraint` 为 `false`。字段为 `capability`、`declared`、`consequence`。见 [four weak dimensions](../packages/core/tests/server/server-process.degradation.test.ts)。
- `CANCEL_LOST_TO_COMMIT`（warn）：请求或内部工作因超时或取消结束，但事务已提交。[logLostCommit](../packages/core/src/server/dispatcher-scope.ts) 在对应身份的日志上记录 `code`、`durationMs`，不补发成功结果、绑定或事件。见 [logs CANCEL_LOST_TO_COMMIT](../packages/core/tests/server/dispatcher.cancel.test.ts) 和 [times out when a synchronous COMMIT](../packages/core/tests/server/dispatcher.timeout.test.ts)。

[内部工作](INTEGRATION.md#server-内部工作)使用独立 `workId` 和 `extension`，没有请求、连接、尝试或入口 Session 身份。以下日志码仅用于进程内诊断，不加入客户端错误码或 IPC 消息：

- `WORK_CAPACITY` / `WORK_STOPPED`（warn）：容量已满 / 已停收，含 `code`、`reason`、`pendingWork`、`limit`。已终态但未退出的工作仍占容量。
- `WORK_EVENT_LIMIT`（warn）：单次发射超限，含 `code`、`dimension`（`maxEventsPerWork`、`maxEventTargetsPerWork` 或 `maxEventBytesPerWork`）和 `limit`。捕获错误后可继续使用剩余额度。
- `WORK_TIMEOUT` / `WORK_CANCELLED`（warn）：工作到期 / 主动取消，含 `code`，前者带 `timeoutMs`，后者带 `durationMs`。`WORK_FAILED`（error）表示其他执行失败，带 `code`、`reason`。失败结局均不含事件。见 [ServerExecution](../packages/core/src/server/execution.ts)、[work event budgets / a queued cancellation](../packages/core/tests/server/execution.work.test.ts) 和 [SQLite 与 PostgreSQL 提交窗口](../tests/integration/server-execution.test.ts)。

## 积压日志

准入点的容量告警与事件、拒绝写出积压分开记录：

- [onConnect / refuseQueue](../packages/core/src/portal/connection-admission.ts)：连接数满时记 warn `connectionId`、`limit`、`closeReason: 'connection-limit'`。输入队列满时记 warn `code: FRAMEWORK_QUEUE_FULL`、`connectionId`、`queued`、`limit`；只对解码成功的请求给出 `requestId`、`clientRequestId`、`method`。见 [passes the semantic connection-limit reason](../packages/core/tests/portal/connection-layer.admission.test.ts)、[malformed frames consume / logs a queue rejection](../packages/core/tests/portal/connection-layer.queue.test.ts)。
- [IpcExecutor.refuseQueueFull](../packages/core/src/portal/executor/ipc-executor.ts)：未确认缓冲满时同样记 warn `code: FRAMEWORK_QUEUE_FULL`，带请求身份、`pending` 和 `limit`，不是每连接的 `queued`。见 [once the pending buffer is full](../packages/core/tests/portal/executor/ipc-executor.handshake.test.ts)。

Portal 的以下四种积压日志均为 warn：

- `EVENT_BACKLOG_DISCONNECTED`：`code`、`reason`、`connectionId`、`buffer`、`closeReason`、`eventId`、`event`、`queuedEvents`、`queuedEventBytes`、`maxQueuedEvents`、`maxQueuedEventBytes`。按 Session 寻址时另带 `sessionId`（即使溢出的是 `buffer: 'connection'`），直接按连接寻址时不带。`closeReason` 为 `event-backlog`。
- `EVENT_BACKLOG_HIGH`：`code`、`bytes`、`frames`、`activeConnections`、`warnBytes`。聚合字节达到阈值时告警，积压稳定归零后才重新启用；`activeConnections` 是活跃连接数，不是非空事件队列数。
- `REFUSAL_BACKLOG_DISCONNECTED`：`code`、`reason`、`connectionId`、`closeReason`、`refusal`、`refusalsInFlight`、`maxRefusalsInFlight`、`requestId`、`clientRequestId`；`closeReason` 为 `refusal-backlog`，`refusal` 为超限那条拒绝的错误码。仅已分配请求标识时带 `requestId`，仅有非空客户端 ID 时带 `clientRequestId`。
- `REFUSAL_DROPPED`：`code`、`reason`、`connectionId`、`refusal`、`refusalsInFlight`、`maxRefusalsInFlight`、`requestId`、`clientRequestId`；连接已因积压被请求断开时记录超限的拒绝，不再次断开，`reason` 说明已有断开的原因，不带 `closeReason`，其余字段同 `REFUSAL_BACKLOG_DISCONNECTED`。

查证：

- 事件：见 [deliverEncoded](../packages/core/src/portal/connection-events.ts)、[enqueueSessionEvent / deliverToHolder](../packages/core/src/portal/session-event-queue.ts)、[closeForBacklog](../packages/core/src/portal/connection-admission.ts) 与 [checkWarning](../packages/core/src/portal/event-backlog.ts)；用例 [closes the Session holder / no holder / rearms only](../packages/core/tests/portal/connection-layer.events.backlog.test.ts)。
- 拒绝：见 [writeRefusal / refuseOverBound](../packages/core/src/portal/connection-admission.ts)、[only settled refusal sends / already closing / without closing again](../packages/core/tests/portal/connection-layer.queue.test.ts)。断开请求不等于传输已断开，也不取消已开始的请求（[INV-018/019](INVARIANTS.md#容量诊断与包边界)）。

## 事件丢弃日志

以下路径整批丢弃一个 `result` 的事件时只记一条 warn 级 `EVENTS_DROPPED`，`count` 为丢弃的事件数，每个 `result` 至多一条；逐目标的投递丢弃另记 `EVENT_DROPPED`。

- Server：`code`、`count`、`reason`、`requestId`、`connectionId`、`clientRequestId`、`sessionId`、`extension`；`reason` 为 `result-send-failed`（带事件发送失败，改发一次不带事件的结果，即使再次失败也不重复记丢弃），后三项在可得时出现。
- `IpcExecutor`：`code`、`count`、`reason`、`requestId`、`sessionId`；`reason` 为 `request-not-buffered`（缓冲中没有匹配的尝试，包括同一 `requestId` 已换号）或 `deadline-expired`（匹配当前尝试，但到达时已到 deadline）；前者仅从 `requestSessionId` 取可选 `sessionId`，不带 `connectionId`、`clientRequestId`；后者改用原请求字段，带 `connectionId` 和入口可得的 `sessionId`、`clientRequestId`；同类丢弃但不带事件的 `result` 只记 debug。
- 连接层：`code`、`count`、`reason`、`requestId`、`connectionId`、`clientRequestId`、`sessionId`；在请求日志上记录，`reason` 为 `shutdown`（成功响应可编码但已停止接收事件）或 `response-encode-failed`（成功响应编码失败，先于关闭判断，即使替代响应也无法编码），`sessionId` 在请求入口带 Session 时出现。

整批路径见 [report](../packages/core/src/server/request-result-writer.ts) 和 [drops the events once](../packages/core/tests/server/request-runner.events.test.ts)、[discardLate](../packages/core/src/portal/executor/delivery-ledger.ts) 和 [drops the events / a late result without events](../packages/core/tests/portal/executor/ipc-executor.events.test.ts)、[handle](../packages/core/src/portal/connection-request.ts) 和 [completing during shutdown / a fallback that cannot be encoded](../packages/core/tests/portal/connection-layer.events.outcome.test.ts)。

开始逐目标投递后，区分两类 warn：

- 目标缺失、写前连接关闭等记 `EVENT_DROPPED`，按 `reason`、`targetKind` 和目标 ID 分桶。连接目标带 `connectionId`，Session 目标带 `sessionId`，已定位连接时也可带 `connectionId`。另含 `code`、本批首条的 `eventId` 和 `event`、本批数量 `count` 和桶内累计 `droppedTotal`。首条立即记录，后续合并，静默、淘汰或关闭时补记；统计丢弃量应累加 `count`。见 [warnDropped](../packages/core/src/portal/event-frame.ts)、[EventDropLog](../packages/core/src/portal/event-drop-log.ts) 和 [separates targets / close writes every folded batch](../packages/core/tests/portal/event-drop-log.test.ts)。
- 事件编码或写出失败记 `TRANSPORT_SEND_FAILED`，含 `code`、`eventId`、`event`、`stage`、`reason`。`encode` 带目标类型及 ID，多目标用 `targetKind: 'sessions'`、`targetCount` 和首个目标 ID；`send` 带 `connectionId`。见 [encodeEvent / logSendFailure](../packages/core/src/portal/event-frame.ts)、[names the shared frame](../packages/core/tests/portal/connection-layer.events.broadcast.test.ts) 和 [a failed write is a transport failure](../packages/core/tests/portal/connection-layer.events.test.ts)。

## IPC handler 故障日志

`IPC_HANDLER_FAILED` 是 error 级诊断日志码，不属于客户端错误码集合。发生 IPC `onMessage` 回调同步抛错的一侧记录一条：`code`、`side`、`reason`；`side` 为 `server` 或 `portal`，`reason` 为异常的诊断文本，不记录整条消息或 payload。无自定义 logger 时使用 JSON logger；自定义 logger 的失败不改变故障处理。

同步抛错即视为已消费该消息，丢弃剩余 inbox，重新注册也不恢复投递。注册时回放与到达时投递规则相同。消费不等于请求确认，丢弃的 `result` 不发布事件。

- 关闭前：该代 Server 失效。Server 侧故障按中止预算排空并关闭后端，不发 `closed`；Portal 侧故障关闭该代链路。未确认输入按[启动与恢复](#启动与恢复)处理，不重置重放额度。
- Server 已开始关闭：只记录故障，不重置预算、不改变 `closed` 语义或原关闭结局。入口处理见[进程装配](INTEGRATION.md#进程装配)。

见 [createInbox](../packages/core/src/ipc/channel.ts)、[createProcessChannel](../packages/core/src/ipc/bun-child.ts)、[spawnBunServer](../packages/core/src/ipc/bun-spawn.ts) 和 [ServerProcess.onHandlerError](../packages/core/src/server/server-process.ts)。用例 [a replayed handler throws / does not resume](../packages/core/tests/ipc/channel.test.ts)、[fault keeps the writer barrier](../packages/core/tests/portal/executor/ipc-executor.handler-fault.test.ts) 和[真实进程 fault retires the generation / after shutdown starts](../tests/integration/ipc-handler-fault.test.ts)。

与回调抛错分开：[ServerProcess.onParentGone / onChannelClose](../packages/core/src/server/server-process.ts) 在关闭前发现父进程消失或链路关闭记 error `IPC_PARENT_GONE` 或 `IPC_CHANNEL_CLOSED`（`code`、`reason`）；同文件的 `sendQuietly` 发送结果或 `closed` 抛错记 error `IPC_SEND_FAILED`（`code`、`reason`）。`prepared` 或 `ready` 发送失败则启动失败。见 [rejects when the link closes / aborts when the parent process is gone](../packages/core/tests/server/server-process.lifecycle.test.ts)、[drops the events once](../packages/core/tests/server/request-runner.events.test.ts) 和 [fails the startup when the ready barrier / prepared barrier](../packages/core/tests/server/server-process.activation.activation-failure.test.ts)。

## 关闭日志

Server 的 info `server shutting down` 记录 `budgetMs` 和停收时的未收尾快照。它与 `SHUTDOWN_DRAIN_TIMEOUT`、运行期的 `STORAGE_CLOSE_TIMEOUT` 使用同一口径，分别取记日志时的快照：`pendingRequests`、`requestIds` 统计尚未实际收尾的请求尝试，含等待执行、已取消或超时但回调尚未退出或事务未结算者；同一 `requestId` 可重复。`pendingWork`、`workIds` 单列未收尾的内部工作，不计入请求。释放 IPC 尝试准入位不等于实际收尾。

Server 下列日志为 error。停收、排空、逆序清理、关库共享截止点；超时仅结束等待，不证明资源释放，也不阻止有序关闭继续。

- `SHUTDOWN_DRAIN_TIMEOUT`：`code`、`timeoutMs` 和未收尾快照。排空超预算，不代表后端关闭失败。
- `EXTENSION_DISPOSE_FAILED` / `EXTENSION_DISPOSE_TIMEOUT`：`code`、`extension`，另带失败的 `reason` 或该项开始时剩余的 `timeoutMs`；后端工厂登记的附属资源以 `createBackend` 标识。失败或超时后继续调用其余清理函数，剩余时间可以为 0。
- `STORAGE_CLOSE_FAILED`：`code`、`reason`，等待期间后端关闭失败。
- `STORAGE_CLOSE_TIMEOUT`：`code`、`timeoutMs`（发起关闭后剩余等待时间），只在 Server 已安装请求处理器时附未收尾快照。未开库或创建失败时没有后端可关，不记此码。
- `STORAGE_CREATE_TIMEOUT`：`code`、`timeoutMs`。启动中被停止，预算耗尽而 `createBackend` 仍未返回；所建后端在返回后关闭。
- `STORAGE_LATE_CLOSE_FAILED`：`code`、`reason`；记录 `STORAGE_CREATE_TIMEOUT` 之后，`createBackend` 才返回的后端关闭失败时记录。此时关闭流程已经结束，所以不用流程内的 `STORAGE_CLOSE_FAILED`，一次关闭流程只报告一种存储结局。
- `IPC_CLOSE_FAILED`：`code`、`stage`、`reason`；关闭 IPC 抛错时记录，`stage` 为 `shutdown`（有序关闭）、`abort`（父进程丢失或 IPC handler 故障后的中止）或 `startup`（启动失败的清理）。Portal 已关闭的链路不再关闭。

见 [ServerExecution.drain](../packages/core/src/server/execution.ts)、[ServerResources.release](../packages/core/src/server/server-resources.ts)、[ServerProcess.closeChannel](../packages/core/src/server/server-process.ts)。用例 [shutdown snapshots / one deadline covers every extension](../packages/core/tests/server/server-resources.test.ts)、[after timeout / after cancel](../packages/core/tests/server/server-process.shutdown.work.test.ts)、[a new admission can overtake](../packages/core/tests/server/request-runner.reuse.test.ts)、[shares one deadline](../packages/core/tests/server/server-process.shutdown.test.ts)、[a creation still running / a backend created after / a close that fails](../packages/core/tests/server/server-process.activation.stop-budget.test.ts)、[a throwing channel close](../packages/core/tests/server/server-process.lifecycle.test.ts)。

Portal 的等待超时与 Server 的诊断分开，以下日志不带上述 Server 码：

- [ConnectionLayer.doStop](../packages/core/src/portal/connection-layer.ts) 排空请求超时记 error `timeoutMs`、`connectionIds`、`count`，只列仍有在途或排队请求的连接；记录后继续关闭。等待执行器关闭或传输停止超时则各记 error `timeoutMs` 并使 `stop()` 失败。见 [a handler never returns / rejects stop after executor close times out / transport timeout together](../packages/core/tests/portal/connection-layer.shutdown.test.ts)。
- [doClose / shutdownServer](../packages/core/src/portal/executor/executor-shutdown.ts) 排空未确认请求超时记 warn `timeoutMs`、`pending`；发送 `shutdown` 抛错记 warn `pid`、`reason`。链路仍在且未确认关闭，准备 kill 时记 warn `pid`、`timeoutMs`、`ready`，未就绪进程不等 `closed`。见 [drain timeout summary / kills the server when closed never arrives](../packages/core/tests/portal/executor/ipc-executor.close.test.ts)。

`ConnectionLayer.doStop` 另记以下 warn：

- `EVENT_BACKLOG_DISCARDED`：仅丢弃未写帧时汇总一次。含 `code`、`reason: 'shutdown'`、`count`、`frames`、`bytes`、`connections`；`count` 等于 `frames`，包含 Session 等待队列和交接中尚未写出的帧，`connections` 只计丢弃了帧的连接缓冲。见 [one discard summary](../packages/core/tests/portal/connection-layer.events.backlog.test.ts)、[stop during a takeover hand-off](../packages/core/tests/portal/connection-layer.events.test.ts)。
- `REQUEST_DROPPED_AT_SHUTDOWN`：排空后仍未开始且有请求标识的输入逐条记 `code`、`reason`、`requestId`、`connectionId`、`method` 和可得的 `clientRequestId`。未解码成请求的坏帧不算在内。见 [drops a request queued / graceful shutdown still runs](../packages/core/tests/portal/connection-layer.shutdown.test.ts) 和 [a dropped malformed frame](../packages/core/tests/portal/connection-layer.queue.test.ts)。
