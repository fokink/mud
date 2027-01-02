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

见 [onMessage](../packages/core/src/portal/connection-request.ts)、[refuseAfterShutdown / refuseQueue](../packages/core/src/portal/connection-admission.ts)、[rejectEnvelope](../packages/core/src/portal/connection-reply.ts)；用例 [refuses an undecodable frame](../packages/core/tests/portal/connection-layer.shutdown.requests.test.ts)、[malformed frames consume](../packages/core/tests/portal/connection-layer.queue.test.ts)、[bounds shutdown refusals](../packages/core/tests/portal/connection-layer.refusal.backlog.test.ts)。

只要客户端语义无需改变，IPC 升级就不改变客户端线格式。自主通知沿用事件帧，不增加帧类型或字段。事件不带请求的 `id`。[deliverEventBatch](../packages/core/src/portal/connection-events.ts) 按批次内从 0 开始的发射序分配 `eventId`：请求事件仍为 `${requestId}:${index}`，自主通知为 `work:${workId}#${index}`。一次广播的目标共享该 ID，重复目标可收到多份。它不含尝试号，不保证全局唯一或可靠送达。见 [encodes one shared frame / duplicate targets](../packages/core/tests/portal/connection-layer.events.broadcast.test.ts) 和 [uses one encoding](../packages/core/tests/portal/connection-layer.notices.test.ts)。

客户端忽略未知帧类型，不因事件帧断开连接。合法事件帧中的未知事件名由应用处理。帧分流见 [parseFrame](../examples/game-slice/src/client-lib.ts) 和 [unknown frames do not settle calls](../examples/game-slice/tests/client-lib.test.ts)。

### Telnet 行帧

[TelnetTransport](../packages/connector-telnet/README.md) 在 TCP 字节流上以一行承载一帧，不改变上面的请求、响应和事件形状。

- **接收**：移除 Telnet 命令，将 `IAC IAC` 还原为一个数据字节 `0xFF`。以 LF 结束一帧，仅去除紧邻 LF 的一个 CR，因而接受 LF 和 CRLF。按 UTF-8 解码，非法字节序列以 U+FFFD 替代。空行作为空字符串 `''` 交给连接层，不是有效的 JSON 请求。
- **发送**：`send(string | Uint8Array)` 将字符串编码为 UTF-8，字节数组直接作为消息体。消息体含 CR 或 LF，或字节数超过 `maxMessageBytes` 时拒绝发送。每个 `0xFF`（IAC）写成 `0xFF 0xFF`，最后追加 CRLF。
- **协商**：不启用任何选项。收到 `IAC WILL opt` 回复 `IAC DONT opt`，收到 `IAC DO opt` 回复 `IAC WONT opt`，忽略 `WONT`、`DONT` 和其他两字节命令。整体跳过 `IAC SB … IAC SE` 子协商；其中 `IAC IAC` 是转义数据，即使紧跟一个 `SE` 也不结束子协商。协商回复独立于行帧，不加 CRLF。

## 进程间握手顺序

Portal 是连接层进程，Server 是业务进程。IPC 传结构化对象，不套用客户端 JSON。握手不协商协议版本，`ready` 和 `granted` 都不证明混版可用。协议变更时按[发布与退回](INTEGRATION.md#发布与退回)处理。

每条消息都有 `type`；[KNOWN_TYPES](../packages/core/src/ipc/protocol-messages.ts) 列出下表所有类型。[parseIpcMessage](../packages/core/src/ipc/protocol-parse.ts) 拒绝未知类型和当前分支中不合法的必填或可选字段，只提取当前分支的字段；解析通过不代表阶段正确。见 [accepts every message / keeps extra fields / never throws](../packages/core/tests/ipc/protocol.validation.test.ts)。

| `type`     | 发起方 | 其余字段与条件                                                                                                              |
| ---------- | ------ | --------------------------------------------------------------------------------------------------------------------------- |
| `hello`    | Portal | 无，开始准备                                                                                                                |
| `prepared` | Server | `pid` 为正整数，只表示可激活                                                                                                |
| `activate` | Portal | 无，允许初始化存储                                                                                                          |
| `ready`    | Server | 正整数 `pid`、完整的 [capabilities](INTEGRATION.md#存储)                                                                    |
| `grant`    | Portal | `generation`、`credits` 为正安全整数，授予本代运行许可和接收额度                                                            |
| `granted`  | Server | 回显 `generation`，确认触发源已安装                                                                                         |
| `revoke`   | Portal | `generation`，撤销自主运行许可，不关停请求入口                                                                              |
| `notice`   | Server | 非空字符串 `workId`、非空 `events`，只允许 Session 目标                                                                     |
| `credit`   | Portal | `generation`、非空字符串 `workId`，归还对应的一批额度                                                                       |
| `request`  | Portal | `requestId`、`attemptId`、`connectionId`、`clientRequestId?`、`sessionId?`、`method`、`payload`、`timeoutMs`、`replayCount` |
| `cancel`   | Portal | `requestId`、`attemptId`、非空字符串 `code`                                                                                 |
| `result`   | Server | `requestId`、`attemptId`、`requestSessionId?`、布尔值 `ok` 及对应分支                                                       |
| `shutdown` | Portal | `timeoutMs` 为[关闭预算](#关闭)，不是请求时限                                                                               |
| `closed`   | Server | `reason` 为字符串，正常关闭为 `shutdown`                                                                                    |

表中形状对应发送端类型。解析原始对象时，缺少 `request.payload`、成功结果的 `result` 或事件的 `payload` 等同于该值为 `undefined`，见 [accepts a request without sessionId or payload](../packages/core/tests/ipc/protocol.request.test.ts)、[reports no request session id when the peer sent none](../packages/core/tests/ipc/protocol.result.test.ts) 和 [keeps an undefined payload](../packages/core/tests/ipc/protocol.event.test.ts)。这不适用于 `attemptId`。

- 三种请求相关消息中的 `requestId` 均为非空字符串，[尝试号](#请求尝试凭据)另有约束。`request` 的 `connectionId`、`method` 和提供的可选标识须为非空字符串。可选标识缺席或为 `undefined` 时表示没有该值；`payload` 可为 `undefined`。`timeoutMs` 是有限正数，表示剩余毫秒；`replayCount` 是非负整数，首投为 0。见 [buildRequest](../packages/core/src/ipc/protocol-parse.ts) 和 [accepts a request without / rejects an empty / negative replayCount](../packages/core/tests/ipc/protocol.request.test.ts)。
- `result`：两分支均用 `requestSessionId` 回显入口 `sessionId`，有值时为非空字符串，只用于关联，不进入 `ExecutorOutcome`。`ok: false` 要求 `error` 含非空字符串 `code` 和字符串 `message`，不读取变更与事件。`ok: true` 携带 `result`（值可为 `undefined`），可附 `sessionChange` 和 `events`。变更为 `{type: 'bind', sessionId}`（非空字符串）或 `{type: 'unbind'}`（不得给出 Session 值）。见 [buildResult / readSessionChange](../packages/core/src/ipc/protocol-parse.ts)、[accepts a failed result / rejects an unbind / rejects a ready](../packages/core/tests/ipc/protocol.result.test.ts) 和 [keeps the request session echo out](../packages/core/tests/portal/executor/ipc-executor.result.test.ts)。
- 成功分支的 `events` 按发射序排列，元素为 `{targets, event, payload}`，`event` 为非空字符串，`payload` 可为 `undefined`。目标为 `{kind: 'connection', connectionId}` 或 `{kind: 'session', sessionId}`，ID 非空。`events`、`targets` 都须为非空数组；空洞或任一元素畸形时拒收整条成功结果。没有事件时省略 `events`。请求事件不能拆成独立消息；两种来源都不传 `eventId`。见 [checkEventList](../packages/core/src/shared/event-list.ts)、[rejects a sparse events list / ignores events on a failed result / rejects a standalone event](../packages/core/tests/ipc/protocol.event.test.ts)。

### 请求尝试凭据

`request`、`cancel` 和 `result` 都必须带 `attemptId`，取值为 `1` 至 `Number.MAX_SAFE_INTEGER` 的整数。它与 `requestId` 一起标识一次准入，不是客户端 `id`、业务幂等键或鉴权凭据。

- Portal 在单个 `IpcExecutor` 生命周期内为新准入单调分配尝试号，耗尽后拒绝新准入，不回绕。前一次请求结算后可复用 `requestId`，但须换号。重放则保持两项 ID 不变，递增 `replayCount`，只下发剩余预算。
- Server 只对同一在途 `(requestId, attemptId)` 防重。接受取消或进入结果回报阶段即释放该尝试的 **IPC 防重位**，不保留终态历史。旧 Handler 未退出、旧结果发送未返回或旧 `cancel` 尚未到达都不妨碍新尝试参与准入，但旧尝试实际收尾前仍占一个 [Server 请求名额](INTEGRATION.md#server-请求准入)。
- `cancel` 沿用原请求的两项 ID，仅在精确匹配时生效。合法但错号或未知的取消只记录诊断，即使同 ID 仅有一个在途尝试也不推断目标。取消没有独立确认消息。
- Server 在成功、失败（含停收和容量拒绝）和去事件重发的 `result` 中都原样回显两项 ID。Portal 只用 deadline 前到达、与当前在途尝试匹配的合法结果结算；错号或终态后的结果不影响新尝试。
- 两项 ID 匹配后还须确认 Portal 曾向回包通道投递该尝试。以调用 `send` 为界，允许同步回包；重放不取消旧代已投递尝试的回包资格。若从未向该代投递，记 warn `ipc message rejected`（`pid`、`reason: 'result without delivery'`），不结算、不发布事件。见 [an old generation can settle / accepts a synchronous result](../packages/core/tests/portal/executor/ipc-executor.replay.test.ts)。

缺号、显式 `undefined` 或非法值均在解析时拒收，记录 warn `ipc message rejected`。Server 记录 `code: INVALID_IPC_MESSAGE` 和 `reason`，不执行、不取消、不回包；Portal 记录 `pid` 和 `reason`，不结算、不变更 Session、不发布事件，原 deadline 继续生效。解析拒绝不计作迟到结果或 `EVENTS_DROPPED`。

**准入与结算的查证顺序**：

1. [readPositiveId](../packages/core/src/ipc/protocol-parse.ts) 与[类型负例](../packages/core/tests/ipc/protocol.typecheck.ts)：[require a positive safe integer](../packages/core/tests/ipc/protocol.validation.test.ts) 覆盖缺号、非法值和边界。双端拒收见 [missing only its attemptId](../packages/core/tests/server/server-process.requests.test.ts)、[rejects untagged cancels](../packages/core/tests/server/server-process.cancel.test.ts)、[an untagged success](../packages/core/tests/portal/executor/ipc-executor.events.test.ts)。
2. [IpcExecutor.execute](../packages/core/src/portal/executor/ipc-executor.ts) 先拒绝[显式空 `clientRequestId`](../packages/core/tests/portal/executor/ipc-executor.result.test.ts)，再查执行器状态。未启动、启动失败或恢复阻塞时返回 `INTERNAL_ERROR`，关闭中或已关闭时返回 `FRAMEWORK_SHUTDOWN`。可准入时先查缓冲容量，再查重复在途 `requestId` 和[序号耗尽](../packages/core/src/portal/executor/ipc-pending.ts)，后两者拒绝为 `INTERNAL_ERROR`。见 [before start / reports a full buffer ahead of a duplicate](../packages/core/tests/portal/executor/ipc-executor.handshake.test.ts)、[after a failed start / an exit wait timeout](../packages/core/tests/portal/executor/ipc-executor.restart.test.ts) 和 [while closing / after close](../packages/core/tests/portal/executor/ipc-executor.close.test.ts)。通用 [ExecutorRequest](../packages/core/src/shared/executor.ts) 不带尝试号，`RequestExecutor.cancel(requestId, code)` 仍为两参；[请求出口 requestOutcome](../packages/core/src/server/request-runner.ts)和 [Dispatcher.cancel](../packages/core/src/server/dispatcher.ts) 则按尝试定位。
3. [RequestRunner.accept / cancel](../packages/core/src/server/request-runner.ts) 先忽略精确重复的在途投递，再判断是否停收，最后同步检查并预占 Server 请求名额。满时[记录拒绝](#积压日志)，立即回报 `FRAMEWORK_SERVER_BUSY`，不排队、不占防重位。见 [reserves before start / a pre-start cancel / a synchronous result callback](../packages/core/tests/server/request-runner.reuse.test.ts)。每个尝试首次重复时记 warn `DUPLICATE_REQUEST`，含[请求身份](#请求与存储日志)、`code`、`reason` 和重复投递的 `replayCount`，已知时带 `extension`。取消获准后不回报结果，执行前收到取消可跳过 Handler。未知请求的取消记 debug，带 `requestId`、`code`、`reason`；错号同为 debug，不带 `code`，仅同 ID 恰有一个在途尝试时可补该尝试的身份与 Extension 供诊断。释放防重位后，排空仍独立跟踪执行工作。见 [logs DUPLICATE_REQUEST once](../packages/core/tests/server/server-process.requests.test.ts)、[a new admission can overtake / synchronous result callback](../packages/core/tests/server/request-runner.reuse.test.ts)、[an accepted cancel sends nothing / cancel of an unknown request](../packages/core/tests/server/request-runner.cancel.test.ts) 和 [rejects untagged cancels / same delivery batch](../packages/core/tests/server/server-process.cancel.test.ts)。
4. [resultEnvelope / report](../packages/core/src/server/request-result-writer.ts) 回显身份；[DeliveryLedger.acceptResult](../packages/core/src/portal/executor/delivery-ledger.ts) 先匹配尝试和投递通道，再比较单调截止点。错号或未投递通道的结果不能触发当前请求过期，匹配但到点即超时。见 [echoes the attemptId](../packages/core/tests/server/server-process.requests.test.ts)、[refusing during shutdown](../packages/core/tests/server/request-runner.result.test.ts)、[falls back to the bare result](../packages/core/tests/server/request-runner.events.test.ts)、[an old success cannot bind](../packages/core/tests/portal/executor/ipc-executor.cancel.test.ts) 和 [a stale attempt cannot expire / sends and enforces](../packages/core/tests/portal/executor/ipc-executor.clock.test.ts)。

### 启动与恢复

1. Portal 安装[通知接收入口](INTEGRATION.md#迁移执行器与-ipc-对端)，再 spawn Server，发送 `{type: 'hello'}`。
2. Server 返回 `{type: 'prepared', pid}`；此时不打开存储、不注册 Extension、不启动触发源、不执行 Handler。
3. Portal 仅在没有旧写者或已观测到旧写者退出后发送 `{type: 'activate'}`。
4. Server 初始化后端、校验能力并注册 Extension。重名方法拒绝启动，记录 error `SERVER_STARTUP_FAILED`，`reason` 含首次冲突的方法名和双方扩展名；即使扩展捕获冲突后改抛其他错误或后续扩展失败，仍优先报告该冲突。每个注册器仅在所属钩子运行期间有效，详见[注册契约](INTEGRATION.md#扩展注册与资源)。封印注册表、安装请求处理器后返回 `{type: 'ready', pid, capabilities}`。
5. Portal 确认接收入口仍开放且已选定当前世代后发送 `grant`。Server 启动获准触发源并返回 `granted`。即使没有触发源也要确认。Portal 在发送成功并收到匹配的确认后才宣告就绪、投递请求；初次启动时此后才开始接受连接。

初次 `IpcExecutor.start(receive, stopping?)` 的总等待受 `startTimeoutMs` 限制，重试不延长总时限；自动恢复的每一代分别受同值握手时限约束。重复或不合阶段的屏障消息不推进握手，退役世代的握手消息不改变当前世代状态。`generation` 区分进程世代，不代替结果的尝试匹配。

[Server 本地就绪](../packages/core/src/server/server-activation.ts)的 `server process ready` 日志只对应 `ready`，此时请求处理器已安装。等待许可确认再放行请求是 **Portal** 的职责，自定义 Portal 也须遵守。在 Portal 侧，初启或恢复看 `server ready`，切换看 `replacement server ready`。

- [ServerProcess.onMessage](../packages/core/src/server/server-process.ts) 对反向消息或重复 `hello` 记 warn `UNEXPECTED_IPC_MESSAGE`；`activate` 在启动中重复只记 debug，其余非准备阶段记 warn `ACTIVATE_IGNORED`。上述两种 warn 均带 `code`、`reason`。请求处理器安装前忽略请求和取消，二者合计只对首条记 warn `REQUEST_BEFORE_READY` 或 `CANCEL_BEFORE_READY`，均带 `code`、`phase`、`reason`；请求带[请求身份](#请求与存储日志)，取消只补 `requestId`、`cancelCode`。见 [answers hello / only after activate](../packages/core/tests/server/server-process.activation.prepare.test.ts) 和 [ignores requests and cancels / ignores an activate](../packages/core/tests/server/server-process.activation.handshake.test.ts)。
- [onServerMessage](../packages/core/src/portal/executor/ipc-inbound.ts) 对反向消息也记 warn `ipc message rejected`，带 `pid`、`reason`。见 [sends hello / does not accept ready](../packages/core/tests/portal/executor/ipc-executor.handshake.test.ts) 和 [starts the executor before the transport](../packages/core/tests/portal/connection-layer.lifecycle.test.ts)。
- [ServerSupervisor.recoverAfterExits](../packages/core/src/portal/executor/server-supervisor.ts) 在确认退出后恢复；退出等待超时则阻止重启，缓冲与新请求以 `INTERNAL_ERROR` 失败。恢复就绪按同连接原顺序投递，先查截止点，再查重放额度。见 [an exit wait timeout / a recovery generation stuck](../packages/core/tests/portal/executor/ipc-executor.restart.test.ts)、[replays one connection / gives up](../packages/core/tests/portal/executor/ipc-executor.replay.test.ts) 和[退避配置](INTEGRATION.md#请求时限与恢复)。

### 自主运行许可与通知

**许可。** `grant`、`granted`、`revoke`、`credit` 的 `generation` 都是正安全整数。Portal 对每个实际通道至多发一次 `grant`，给出本代 `credits`（[配置](INTEGRATION.md#server-内部工作)）。[WorkPermit](../packages/core/src/server/work-permit.ts) 将世代绑定到该通道，调用获准扩展的 `startWork` 安装触发源，再回显 `granted`。重复授权不能续期或扩大额度。`revoke` 只停收内部工作，`shutdown` 同时停收请求和内部工作。两者都先使留存的工作入口失效，再通知触发源停止；已准入工作继续排空。

**失败。** `grant` 发送抛错（即使已同步收到确认）、触发源安装失败或 `granted` 发送失败，都按该代失效处理，不降级为仅服务请求。`grant`、`credit`、`revoke` 发送失败或许可确认超时，原通道仍可能可用，Server 也可能已启动工作源。Portal 尽力断开原通道，必要时终止进程；不能假定 Server 已完成排空，断链和 kill 均不解除退出屏障。停服时不重启。见 [a failed grant acknowledgement](../packages/core/tests/server/server-process.notices.test.ts) 和 [a grant send throwing / returning a credit / a failed revoke](../packages/core/tests/portal/executor/ipc-executor.notices.test.ts)。没有收到确认也不能无限等待：

- 初启在总期限内重试；到期则 `start` 拒绝，未确认请求以 `INTERNAL_ERROR` 失败。
- 自动恢复时，若已发 `grant` 但等不到确认，握手超时只淘汰这一代；确认退出后按退避重启。若在 `ready` 前就耗尽该代握手时限，执行器进入失败状态，见 [a recovery generation stuck before ready](../packages/core/tests/portal/executor/ipc-executor.restart.test.ts)。
- 切换提升后许可失败，[切换](#版本切换)拒绝，`stage: 'activating'`、`promoted: true`、`rolledBack: false`，按新版本恢复。关闭接管时不再重启。见 [a grant send throwing / missing confirmation / a recovery grant timeout](../packages/core/tests/portal/executor/ipc-executor.notices.test.ts)。

**通知。** `notice` 只交付已成功提交且未被抑制的非空工作批次，不确认请求，不改变 Session。除 `type` 外，解析器只提取 `workId` 和 `events`。事件结构同成功结果，但每个目标都须显式指定 Session；任一非法即拒收整批。额外的 `generation`、`requestId`、`attemptId` 或 `sessionChange` 等字段不生效，见 [only a nonempty dense batch](../packages/core/tests/ipc/protocol.notice.test.ts)。[NoticeIngress](../packages/core/src/portal/executor/notice-ingress.ts) 依据实际通道和 Portal 记录的世代判定来源，不采信 PID 或载荷声明。只有已确认且未封闭、未失效的当前通道可向 `NoticeReceiver` 交付。客户端没有发起内部工作的协议入口。

**额度。** 每个工作批次占一个名额，与事件条数、目标数和未确认请求数无关。

1. Server 发送前记下未归还的 `workId`。没有额度则[整批丢弃并记录](#事件丢弃日志)，不等空位、不重试。发送抛错也可能已送达，不能自行补回名额；若始终收不到归还，该名额在本代不再可用。
2. Portal 只在本代窗口未满且同一 `workId` 未在处理时接纳批次。接收函数返回或其 Promise 结算后，无论已处理还是丢弃，都向仍有效的原通道发送 `credit`，带原世代和 `workId`。内置连接层在完成编码、交给有界队列或丢弃后即返回，**额度不是客户端收件回执**。
3. 解析拒收的通知若能识别工作，`IpcParseResult` 的失败分支可带 `rejectedNoticeId`。Portal 可据此向原代归还，但不提前释放正在处理的同名批次。无权交付、超窗、重复在途或无法识别的批次不补额度。见 [a malformed list / credits follow processing](../packages/core/tests/portal/executor/ipc-executor.notices.test.ts)。
4. Server 只接受本代尚未归还的 `workId`，错代、重复或未知的 `credit` 无效。Portal 发送 `credit` 抛错按该代链路丢失处理。换代重新分配额度，不转移旧代欠额或迟到归还。见 [only matching credits](../packages/core/tests/server/server-process.notices.test.ts) 和 [a slow holder](../packages/core/tests/portal/connection-layer.notices.test.ts)。

### 版本切换

执行器状态为 `ready`（已确认 `granted`）、通知入口仍开放且没有其他未确认退出进程时才能发起切换，同一时间只受理一次。

1. 新 Server 完成 `hello → prepared`；切换期间的请求按容量与各自 deadline 缓冲，不再投递给旧 Server。
2. Portal 向旧 Server 发送 `shutdown`。旧 Server 收到后立即停收内部工作，停用触发源。旧请求结果仍按尝试与期限判断，不以通知窗口代替尝试匹配。停收前已准入、成功提交且未被抑制的工作，其通知仍可在旧代排空窗口内交付。收到 `closed`、断链、退出、发送 `shutdown` 失败或排空等待结束即封闭该窗口，迟到批次不能借用新代额度。只有确认旧进程退出后才继续；`closed`、kill 返回或退出等待超时均不能替代退出确认。见 [drain accepts / an unobserved writer exit](../packages/core/tests/portal/executor/ipc-executor.notices.test.ts) 与 [SQLite、PostgreSQL 双进程切换](../tests/integration/work-notices.test.ts)。
3. Portal 向新 Server 发送 `activate`，等待 `ready`；`prepared`、`ready`、`granted` 三段等待分别受 `startTimeoutMs` 限制。
4. 新 Server 提升为当前进程，目标 spawn 用于后续恢复。发出 `grant` 并收到匹配的 `granted` 后，缓冲请求按同连接原顺序投递。

提升前失败：仅当原进程未退役、[生命周期](adr/0012-server-lifecycle-owner.md)明确为运行中且切换仍持有该代时继续使用它；已退役、自行崩溃或无法确认时用切换前的 spawn 恢复，须先确认所有可能持有存储的进程退出。关闭可接管切换，不再恢复。见 [switchTo](../packages/core/src/portal/executor/version-switch.ts)、[VersionSwitchPhases](../packages/core/src/portal/executor/version-switch.phases.ts)、[VersionSwitchRecovery](../packages/core/src/portal/executor/version-switch.recovery.ts) 和 [retires the old process / rejects a second concurrent switch](../packages/core/tests/portal/executor/version-switch.ordering.test.ts)、[keeps the old server / rolls back / does not restart](../packages/core/tests/portal/executor/version-switch.rollback.test.ts)、[close waits for a replacement](../packages/core/tests/portal/executor/version-switch.close.test.ts)。[失败详情](INTEGRATION.md#业务版本切换)是结算时的快照。

### 关闭

`IpcExecutor.start(receive, stopping?)` 以原 `stopping` 信号进入中止状态为停收边界，不依赖监听器的执行顺序。中止后不再发放或确认新许可，不再交付自主通知，尚未返回的启动不得报告成功。见 [an earlier abort listener / abort after synchronous acknowledgement](../packages/core/tests/portal/executor/ipc-executor.notices.test.ts)。

`ConnectionLayer.stop()` 在请求排空前就关闭两类事件入口，丢弃未写事件并记录，已交给传输的帧不保证撤回。`IpcExecutor` 关闭通知入口时，若当前通道仍有效、已发 `grant` 且未发 `shutdown`，就发送 `revoke`，不必等到许可确认。Server 收到后停收自主工作；原有工作可以完成，但 Portal 不再投递其通知。若服务仍就绪，已排队请求可继续排空。见 [Portal stop revokes](../packages/core/tests/portal/connection-layer.notices.test.ts)。

`IpcExecutor.close()` 的 [doClose](../packages/core/src/portal/executor/executor-shutdown.ts) 先中止切换。[failUndelivered](../packages/core/src/portal/executor/delivery-ledger.ts) 以 `FRAMEWORK_SHUTDOWN` 结束未投递的请求；若没有当前 Server 或其链路已关闭，则结束全部未确认请求。执行器给其余请求 `shutdownTimeoutMs` 排空，超时后同样以 `FRAMEWORK_SHUTDOWN` 结算，不再重启。见 [never reached a server / fails pending requests / does not restart while closing](../packages/core/tests/portal/executor/ipc-executor.close.test.ts)。

1. Portal 向已初始化且链路未关闭的当前 Server 发送 `{type: 'shutdown', timeoutMs}`，包括[仍在等待许可确认的写者](../packages/core/tests/portal/executor/ipc-executor.notices.test.ts)。`timeoutMs` 是 Server 停收、排空两种工作、释放扩展资源与关库的整体预算，必须是不超过 2147483647（`setTimeout` 的最大延迟）的正数，否则 Server 记录 `INVALID_IPC_MESSAGE` 并忽略这条 `shutdown`。
2. Server 的有界关闭流程结束后尝试发送 `{type: 'closed', reason: 'shutdown'}`，再关闭 IPC。未激活时不打开存储；已激活但尚未 `ready` 时中断启动，撤销注册权限并释放已取得的资源。
3. Portal 有界等待确认与进程退出，必要时 kill 后再次有界等待；仍无法确认退出则关闭失败，并保留写者屏障。

[`IpcChannel.close()`](../packages/core/src/ipc/channel.ts) 幂等，只通知对端，不触发本地 `onClose`，关闭后才注册的本地处理器也不会收到这次通知。对端断开先于本地注册时，注册 `onClose` 会立即收到已记录的断开原因；同一通道至多通知一次。

`closed` 只表示有界关闭流程结束，不代表后端关闭成功或资源已释放。回调或事务仍未退出、扩展清理失败、后端关闭失败、超时或创建仍未完成时都可能发送 `closed`，详见[关闭日志](#关闭日志)。旧写者退出必须以进程退出观测为准。

处理器仍在时，停收后的新请求记 warn `SERVER_SHUTTING_DOWN`（`code`、`reason`、[请求身份](#请求与存储日志)和可得的 `extension`）并回报 `FRAMEWORK_SHUTDOWN`；原在途请求可正常完成。重复关闭不刷新预算，记 warn `SHUTDOWN_IN_PROGRESS`（`code`、`reason`）。见 [readTimerDelay](../packages/core/src/ipc/protocol-parse.ts) 与 [bounds a shutdown budget](../packages/core/tests/ipc/protocol.request.test.ts)、[ServerShutdown.begin](../packages/core/src/server/server-shutdown.ts) 与 [answers every request / shares one deadline](../packages/core/tests/server/server-process.shutdown.test.ts)、[doClose](../packages/core/src/portal/executor/executor-shutdown.ts) 与 [another generation / acknowledges closed but never exits](../packages/core/tests/portal/executor/ipc-executor.close.test.ts)。

## 错误码语义

失败响应的 `error.code` 取框架码或显式 `BusinessError` 的非空业务码，`message` 不是稳定契约。驱动、运行时异常上偶然的 `code` 和空业务码均映射为 `INTERNAL_ERROR`。

[WIRE_CODES](../packages/core/src/shared/wire-codes.ts) 列出的**精确值**由框架保留，不保留整个 `FRAMEWORK_` 前缀。扩展不得用 `BusinessError` 复用保留码，也不得自行抛出 `ServerBusyError` 等框架异常来表示业务失败。`describeFailure` 仍透传非空业务码，不校验冲突；若扩展违反约定，接收方仅凭错误码无法区分业务异常和框架拒绝。

`failureLogLevel` 对业务码、`AUTH_REQUIRED`、`FORBIDDEN` 取 warn，对其余框架失败取 error；具体拒绝或写出点可另记诊断。见 [matches the wire code snapshot / passes a non-empty BusinessError / degrades an ordinary Error](../packages/core/tests/shared/wire-codes.test.ts)。

| 码                           | 含义                                     | 对应路径与用例                                                                                                                                                                                     |
| ---------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FRAMEWORK_TIMEOUT`          | 请求到达 deadline                        | [DeliveryLedger.expire](../packages/core/src/portal/executor/delivery-ledger.ts) · [beats a delayed deadline timer](../packages/core/tests/portal/executor/ipc-executor.timeout.test.ts)           |
| `FRAMEWORK_QUEUE_FULL`       | 连接输入队列或 Portal 未确认缓冲已满     | [输入拒绝](#客户端线格式)与[执行器准入](#请求尝试凭据)                                                                                                                                             |
| `FRAMEWORK_SERVER_BUSY`      | Server 未实际收尾的请求尝试数已达上限    | [Dispatcher.admitRequest](../packages/core/src/server/dispatcher.ts) · [keeps the Server full](../tests/integration/server-execution.test.ts)                                                      |
| `FRAMEWORK_SHUTDOWN`         | 请求因关闭未取得成功确认                 | [关闭](#关闭) · [close fails a request that never reached a server](../packages/core/tests/portal/executor/ipc-executor.close.test.ts)                                                             |
| `FRAMEWORK_REPLAY_EXHAUSTED` | 重放额度用尽                             | [DeliveryLedger.deliver](../packages/core/src/portal/executor/delivery-ledger.ts) · [gives up with FRAMEWORK_REPLAY_EXHAUSTED](../packages/core/tests/portal/executor/ipc-executor.replay.test.ts) |
| `TRANSPORT_CLOSED`           | 请求因传输关闭而结束                     | [cancelQuietly](../packages/core/src/portal/connection-request.ts) · [calls the executor cancel](../packages/core/tests/portal/connection-layer.disconnect.test.ts)                                |
| `TRANSPORT_SEND_FAILED`      | 结果无法写回                             | [sendReply](../packages/core/src/portal/connection-reply.ts) · [a result write that never settles](../packages/core/tests/portal/connection-layer.reply.test.ts)                                   |
| `INVALID_ENVELOPE`           | 入站帧不能解码为合法请求                 | [输入拒绝](#客户端线格式) · [answers invalid JSON](../packages/core/tests/portal/connection-layer.codec.test.ts)                                                                                   |
| `UNKNOWN_METHOD`             | 未注册该 method                          | [Dispatcher.dispatch](../packages/core/src/server/dispatcher.ts) · [an unknown method stays UNKNOWN_METHOD](../packages/core/tests/server/dispatcher.access.test.ts)                               |
| `INTERNAL_ERROR`             | 内部失败、未声明的业务异常或结果编码失败 | [encodeReply](../packages/core/src/portal/connection-reply.ts) · [a response that cannot be encoded](../packages/core/tests/portal/connection-layer.events.outcome.test.ts)                        |
| `AUTH_REQUIRED`              | Handler 要求 Session，入口未携带         | [Dispatcher.dispatch](../packages/core/src/server/dispatcher.ts) · [a default handler requires a session](../packages/core/tests/server/dispatcher.access.test.ts)                                 |
| `FORBIDDEN`                  | `authorize` 返回 `false`                 | [decideAccess](../packages/core/src/server/dispatcher.ts) · [a false decision refuses](../packages/core/tests/server/dispatcher.authorize.test.ts)                                                 |

Server 准入检查返回的 `FRAMEWORK_SERVER_BUSY` 表示这次投递未获准入，不证明此前的投递没有提交。它是普通失败 `result`，回显 `requestId`、`attemptId` 和可选的 `requestSessionId`，不带绑定变更或事件。Portal 按[通道、尝试与时限](#请求尝试凭据)匹配后结算失败，不因繁忙重试或淘汰该代。见 [accepts a server capacity refusal](../packages/core/tests/ipc/protocol.result.test.ts)。

Server 只对获准请求按 method、入口 Session、`authorize` 的顺序检查，然后才申请事务。授权抛错（包括 `BusinessError`）或返回非布尔值映射为 `INTERNAL_ERROR`；超时或取消已胜出时不采纳迟到决定。见 [a truthy non-boolean / a policy throwing / an accepted cancel wins](../packages/core/tests/server/dispatcher.authorize.test.ts)。

码可枚举不代表客户端必能收到失败帧。断线或写出失败时可能只见日志。`encodeReply` 编码失败先记 error `INTERNAL_ERROR`，再尝试编码同 `id` 的错误响应；再次失败记 warn `TRANSPORT_SEND_FAILED`（`stage: 'encode'`），不写帧。发送失败或等待超时则记同一 warn 码（`stage: 'send'`），均含 `connectionId` 和 `reason`。见 [a fallback that cannot be encoded](../packages/core/tests/portal/connection-layer.events.outcome.test.ts)。下文其它诊断码不加入框架错误码集合。

`close(reason)` 的框架原因仅有 `connection-limit`、`event-backlog`、`refusal-backlog`。传输可在 `close()` 内或之后报告断开，连接层[按相同规则处理这两种时序](../packages/core/tests/portal/connection-layer.refusal.backlog.test.ts)（`with the report $report`）。

- [Telnet 适配包](#telnet-行帧)对这三种原因均关闭 TCP 连接，不向客户端发送关闭码或额外的行帧。发送队列溢出或排队帧过期也会断开连接。
- [WebSocket 适配包](../packages/connector-ws/src/close-codes.ts)将这三种原因映射为 `1013`。自身发送队列溢出也尝试 `1013`，有时限的排队发送过期则终止连接，不等待关闭帧。见 [WsTransport.overflow / abandon](../packages/connector-ws/src/ws-transport.ts)、[maps the framework / send-backlog close code / drops it on timeout](../packages/connector-ws/tests/ws-transport.send.test.ts) 和[逐帧截止点](INTEGRATION.md#容量健康与部署)。

## 请求与存储日志

下文列出框架提供的字段，不含自定义 logger 的额外绑定。默认 [JsonLogger](../packages/core/src/logging/json-logger.ts) 按级别过滤，输出 `level`、`time`、`msg`；字段无法序列化时输出简化记录。见 [one line of valid JSON / degrades to a simplified line](../packages/core/tests/logging/json-logger.test.ts)。

[请求身份](../packages/core/src/shared/identity.ts)包含 `requestId`、`connectionId`，入口有值时加 `clientRequestId`、`sessionId`。`sessionChange` 不改写请求的入口身份，见 [keeps a newly bound session distinct](../packages/core/tests/server/request-runner.result.test.ts)。Server 已知注册信息时可带 `extension`；`attemptId` 不是通用日志字段。

[SessionRouter](../packages/core/src/portal/session-router.ts) 的路由日志例外：本次操作的字段优先于请求日志的同名绑定。绑定和接管时 `sessionId` 是目标 Session，解除绑定时是实际释放的 Session。例如首次绑定的请求没有入口 Session，但 [`session bound` 仍记录新 ID](../packages/core/tests/portal/connection-layer.session.contract.test.ts)。

- `storage capability degraded`（warn）：Server 启动时按[降级维度](../packages/core/src/storage/degradations.ts)各记一次：`transactions` 非 `full`、`concurrency` 为 `single`、`snapshotRead` 或 `uniqueConstraint` 为 `false`。字段为 `capability`、`declared`、`consequence`。见 [four weak dimensions](../packages/core/tests/server/server-process.degradation.test.ts)。
- `CANCEL_LOST_TO_COMMIT`（warn）：请求或内部工作因超时或取消结束，但事务已提交。[logLostCommit](../packages/core/src/server/dispatcher-scope.ts) 在对应身份的日志上记录 `code`、`durationMs`，不补发成功结果、绑定或事件。见 [logs CANCEL_LOST_TO_COMMIT](../packages/core/tests/server/dispatcher.cancel.test.ts) 和 [times out when a synchronous COMMIT](../packages/core/tests/server/dispatcher.timeout.test.ts)。

[内部工作](INTEGRATION.md#server-内部工作)使用独立 `workId` 和 `extension`，没有请求、连接、尝试或入口 Session 身份。以下日志码仅用于进程内诊断，不加入客户端错误码或 IPC 消息：

- `WORK_CAPACITY` / `WORK_STOPPED`（warn）：容量已满 / 已停收，含 `code`、`reason`、`pendingWork`、`limit`。已终态但未退出的工作仍占容量。
- `WORK_EVENT_LIMIT`（warn）：单次发射超限，含 `code`、`dimension`（`maxEventsPerWork`、`maxEventTargetsPerWork` 或 `maxEventBytesPerWork`）和 `limit`。捕获错误后可继续使用剩余额度。
- `WORK_TIMEOUT` / `WORK_CANCELLED`（warn）：工作到期 / 主动取消，含 `code`，前者带 `timeoutMs`，后者带 `durationMs`。`WORK_FAILED`（error）表示其他执行失败，带 `code`、`reason`。失败结局均不含事件。见 [ServerExecution](../packages/core/src/server/execution.ts)、[work event budgets / a queued cancellation](../packages/core/tests/server/execution.work.test.ts) 和 [SQLite 与 PostgreSQL 提交窗口](../tests/integration/server-execution.test.ts)。

## 许可与通知控制日志

以下诊断不加入[客户端错误码](#错误码语义)。`ready` 前的扩展批准失败与 `grant` 后的运行失败分别记录：

- [Server 注册](../packages/core/src/server/server-startup.ts)：有 `startWork` 却未获明确批准，记 error `SERVER_STARTUP_FAILED`（`code`、`reason`），不发 `ready`。
- [Server 运行](../packages/core/src/server/server-process.ts)：触发源安装或发送 `granted` 失败，记 error `WORK_GRANT_FAILED`（`code`、`generation`、`reason`），中止该代，`runServerProcess` 拒绝；发送抛错另记 `IPC_SEND_FAILED`。不合阶段或世代的控制消息、未知或重复的归还，记 warn `UNEXPECTED_IPC_MESSAGE`（`code`、`reason`）。见 [a failing trigger / an unapproved extension](../packages/core/tests/server/server-process.notices.test.ts)。
- [Portal](../packages/core/src/portal/executor/ipc-inbound.ts)：许可确认前收到 `result`，记 warn `ipc message rejected`（`pid`、`reason: 'result before grant'`），不结算请求；不合阶段、来源或世代的 `granted` 记同名 warn，带本地 `generation`、`reason`。解析失败仍带 `pid`、`reason`。发送 `grant`、`credit` 或 `revoke` 抛错按[该代失效](../packages/core/src/portal/executor/server-supervisor.ts)处理；停服中不重启。

## 传输日志

[TelnetTransport](../packages/connector-telnet/src/telnet-transport.ts) 配置 `logger` 后，以下日志均带 `transport: 'telnet'`，已知连接时另带 `connectionId`。这些 `code` 仅用于传输诊断，不属于[框架或客户端错误码](#错误码语义)。

入站单帧超限记 warn `inbound message too large; terminating connection`，带 `code: 'TRANSPORT_MESSAGE_TOO_LARGE'`、`maxMessageBytes` 和 `reason: 'message too large'`。传输以 `message too large` 断开该连接，不对超长帧调用 `onMessage`。见 [terminates only the overlong line](../packages/connector-telnet/tests/telnet-transport.message.test.ts)。

以下三条均为 error，带 `code: 'TRANSPORT_ERROR'` 和 `reason`。这里的 `reason` 是异常诊断文本，不是 `onDisconnect` 收到的断开原因：

- `telnet socket handler failed`：socket 回调出错，以 `socket error` 断开该连接。未知连接时不带 `connectionId`，只尝试终止 socket，不调用 `onDisconnect`。见 [contains an exception in a socket callback](../packages/connector-telnet/tests/telnet-transport.lifecycle.test.ts)。
- `telnet socket write failed`：[SendQueue.drain](../packages/connector-telnet/src/send-queue.ts) 出站写失败时拒绝所有排队写，以 `socket error` 断开该连接。见 [contains a %s write and fails remaining frames](../packages/connector-telnet/tests/send-queue.test.ts)。
- `telnet socket close failed`：`connection.close(reason)` 调用 `socket.end()` 时抛错，改为尝试终止 socket，保留原先指定的[断开原因](#错误码语义)。

## 积压日志

准入点的容量告警与事件、拒绝写出积压分开记录：

- [onConnect / refuseQueue](../packages/core/src/portal/connection-admission.ts)：连接数满时记 warn `connectionId`、`limit`、`closeReason: 'connection-limit'`。输入队列满时记 warn `code: FRAMEWORK_QUEUE_FULL`、`connectionId`、`queued`、`limit`；只对解码成功的请求给出 `requestId`、`clientRequestId`、`method`。见 [passes the semantic connection-limit reason](../packages/core/tests/portal/connection-layer.admission.test.ts)、[malformed frames consume / logs a queue rejection](../packages/core/tests/portal/connection-layer.queue.test.ts)。
- [IpcExecutor.refuseQueueFull](../packages/core/src/portal/executor/ipc-executor.ts)：未确认缓冲满时同样记 warn `code: FRAMEWORK_QUEUE_FULL`，带请求身份、`pending` 和 `limit`，不是每连接的 `queued`。见 [once the pending buffer is full](../packages/core/tests/portal/executor/ipc-executor.handshake.test.ts)。
- [Dispatcher.admitRequest](../packages/core/src/server/dispatcher.ts)：Server 请求名额已满时记 warn `code: FRAMEWORK_SERVER_BUSY`，带[请求身份](#请求与存储日志)、可得的 `extension`、`reason`、`pendingRequests`（与[关闭快照](#关闭日志)同口径）和 `limit`。见 [policy retains capacity](../packages/core/tests/server/execution.requests.test.ts)。

Portal 的以下四种积压日志均为 warn：

- `EVENT_BACKLOG_DISCONNECTED`：`code`、`reason`、`connectionId`、`buffer`、`closeReason`、`eventId`、`event`、`queuedEvents`、`queuedEventBytes`、`maxQueuedEvents`、`maxQueuedEventBytes`。按 Session 寻址时另带 `sessionId`（即使溢出的是 `buffer: 'connection'`），直接按连接寻址时不带。`closeReason` 为 `event-backlog`。
- `EVENT_BACKLOG_HIGH`：`code`、`bytes`、`frames`、`activeConnections`、`warnBytes`。聚合字节达到阈值时告警，积压稳定归零后才重新启用；`activeConnections` 是活跃连接数，不是非空事件队列数。
- `REFUSAL_BACKLOG_DISCONNECTED`：`code`、`reason`、`connectionId`、`closeReason`、`refusal`、`refusalsInFlight`、`maxRefusalsInFlight`、`requestId`、`clientRequestId`；`closeReason` 为 `refusal-backlog`，`refusal` 为超限那条拒绝的错误码。仅已分配请求标识时带 `requestId`，仅有非空客户端 ID 时带 `clientRequestId`。
- `REFUSAL_DROPPED`：`code`、`reason`、`connectionId`、`refusal`、`refusalsInFlight`、`maxRefusalsInFlight`、`requestId`、`clientRequestId`；连接已因积压被请求断开时记录超限的拒绝，不再次断开，`reason` 说明已有断开的原因，不带 `closeReason`，其余字段同 `REFUSAL_BACKLOG_DISCONNECTED`。

查证：

- 事件：见 [deliverEncoded](../packages/core/src/portal/connection-events.ts)、[enqueueSessionEvent / deliverToHolder](../packages/core/src/portal/session-event-queue.ts)、[closeForBacklog](../packages/core/src/portal/connection-admission.ts) 与 [checkWarning](../packages/core/src/portal/event-backlog.ts)；用例 [closes the Session holder / no holder / rearms only](../packages/core/tests/portal/connection-layer.events.backlog.test.ts)。
- 拒绝：见 [writeRefusal / refuseOverBound](../packages/core/src/portal/connection-admission.ts)、[only settled refusal sends / already closing / without closing again](../packages/core/tests/portal/connection-layer.refusal.backlog.test.ts)。断开请求不等于传输已断开，也不取消已开始的请求（[INV-018/019](INVARIANTS.md#容量诊断与包边界)）。

## 事件丢弃日志

以下路径整批丢弃一个 `result` 的事件时只记一条 warn 级 `EVENTS_DROPPED`，`count` 为丢弃的事件数，每个 `result` 至多一条；逐目标的投递丢弃另记 `EVENT_DROPPED`。

- Server：`code`、`count`、`reason`、`requestId`、`connectionId`、`clientRequestId`、`sessionId`、`extension`；`reason` 为 `result-send-failed`（带事件发送失败，改发一次不带事件的结果，即使再次失败也不重复记丢弃），后三项在可得时出现。
- `IpcExecutor`：`code`、`count`、`reason`、`requestId`、`sessionId`；`reason` 为 `request-not-buffered`（缓冲中没有匹配的尝试，包括同一 `requestId` 已换号）或 `deadline-expired`（匹配当前尝试，但到达时已到 deadline）；前者仅从 `requestSessionId` 取可选 `sessionId`，不带 `connectionId`、`clientRequestId`；后者改用原请求字段，带 `connectionId` 和入口可得的 `sessionId`、`clientRequestId`；同类丢弃但不带事件的 `result` 只记 debug。
- 连接层：`code`、`count`、`reason`、`requestId`、`connectionId`、`clientRequestId`、`sessionId`；在请求日志上记录，`reason` 为 `shutdown`（成功响应可编码但已停止接收事件）或 `response-encode-failed`（成功响应编码失败，先于关闭判断，即使替代响应也无法编码），`sessionId` 在请求入口带 Session 时出现。

整批路径见 [report](../packages/core/src/server/request-result-writer.ts) 和 [drops the events once](../packages/core/tests/server/request-runner.events.test.ts)、[discardLate](../packages/core/src/portal/executor/delivery-ledger.ts) 和 [drops the events / a late result without events](../packages/core/tests/portal/executor/ipc-executor.events.test.ts)、[handle](../packages/core/src/portal/connection-request.ts) 和 [completing during shutdown / a fallback that cannot be encoded](../packages/core/tests/portal/connection-layer.events.outcome.test.ts)。

自主通知的批次诊断也用 warn `EVENTS_DROPPED`，含 `code`、`workId`、`count`、`reason`，不带请求身份：

- [Server](../packages/core/src/server/work-permit.ts) 带 `generation`、`extension`、`limit`。`notice-no-credit` 表示没有额度，`notice-send-failed` 表示已扣额度但发送抛错，后者另记 `IPC_SEND_FAILED`。两者都不撤销提交或重试。
- [执行器](../packages/core/src/portal/executor/notice-ingress.ts) 带 `generation`。`notice-not-permitted` 表示来源未获准或已封闭，`notice-no-credit` 表示窗口已满或同一工作仍在处理中，`notice-receiver-failed` 带异常 `detail`，`shutdown` 表示 Portal 已停收。IPC 解析拒收另见[许可与通知控制日志](#许可与通知控制日志)。
- [连接层](../packages/core/src/portal/connection-events.ts) 收到自定义执行器直接交入的畸形批次，记 warn `INVALID_NOTICE`（`code`、`reason`）；停服后交入的合法批次按 `shutdown` 丢弃，不带 `generation`。两种来源若在投递中途触发停服，`EVENTS_DROPPED.count` 只统计尚未开始投递的事件；当前事件尚未投递的目标按 `EVENT_DROPPED` 记录。见 [stop re-entered / Portal stop revokes](../packages/core/tests/portal/connection-layer.notices.test.ts)。

开始逐目标投递后，区分两类 warn：

- 目标缺失、写前连接关闭等记 `EVENT_DROPPED`，按 `reason`、`targetKind` 和目标 ID 分桶。连接目标带 `connectionId`，Session 目标带 `sessionId`，已定位连接时也可带 `connectionId`。另含 `code`、本批首条的 `eventId` 和 `event`、本批数量 `count` 和桶内累计 `droppedTotal`。首条立即记录，后续合并，静默、淘汰或关闭时补记；统计丢弃量应累加 `count`。见 [warnDropped](../packages/core/src/portal/event-frame.ts)、[EventDropLog](../packages/core/src/portal/event-drop-log.ts) 和 [separates targets / close writes every folded batch](../packages/core/tests/portal/event-drop-log.test.ts)。
- 事件编码或写出失败记 `TRANSPORT_SEND_FAILED`，含 `code`、`eventId`、`event`、`stage`、`reason`。`encode` 带目标类型及 ID，多目标用 `targetKind: 'sessions'`、`targetCount` 和首个目标 ID；`send` 带 `connectionId`。见 [encodeEvent / logSendFailure](../packages/core/src/portal/event-frame.ts)、[names the shared frame](../packages/core/tests/portal/connection-layer.events.broadcast.test.ts) 和 [a failed write is a transport failure](../packages/core/tests/portal/connection-layer.events.test.ts)。

## IPC handler 故障日志

`IPC_HANDLER_FAILED` 是 error 级诊断日志码，不属于客户端错误码集合。发生 IPC `onMessage` 回调同步抛错的一侧记录一条：`code`、`side`、`reason`；`side` 为 `server` 或 `portal`，`reason` 为异常的诊断文本，不记录整条消息或 payload。无自定义 logger 时使用 JSON logger；自定义 logger 的失败不改变故障处理。

同步抛错即视为已消费该消息，丢弃剩余 inbox，重新注册也不恢复投递。注册时回放与到达时投递规则相同。消费不等于请求确认，丢弃的 `result` 不发布事件。

- 关闭前：该代 Server 失效。Server 侧故障按中止预算排空并关闭后端，不发 `closed`；Portal 侧故障关闭该代链路。未确认输入按[启动与恢复](#启动与恢复)处理，不重置重放额度。
- Server 已开始关闭：只记录故障，不重置预算、不改变 `closed` 语义或原关闭结局。入口处理见[进程装配](INTEGRATION.md#进程装配)。

见 [createInbox](../packages/core/src/ipc/channel.ts)、[createProcessChannel](../packages/core/src/ipc/bun-child.ts)、[spawnBunServer](../packages/core/src/ipc/bun-spawn.ts) 和 [ServerProcess.onHandlerError](../packages/core/src/server/server-process.ts)。用例 [a replayed handler throws / does not resume](../packages/core/tests/ipc/channel.test.ts)、[fault keeps the writer barrier](../packages/core/tests/portal/executor/ipc-executor.handler-fault.test.ts) 和[真实进程 fault retires the generation / after shutdown starts](../tests/integration/ipc-handler-fault.test.ts)。

与回调抛错分开：[ServerProcess.onParentGone / onChannelClose](../packages/core/src/server/server-process.ts) 在关闭前发现父进程消失或链路关闭记 error `IPC_PARENT_GONE` 或 `IPC_CHANNEL_CLOSED`（`code`、`reason`）；同文件的 `sendQuietly` 发送结果、`granted`、`notice` 或 `closed` 抛错记 error `IPC_SEND_FAILED`（`code`、`reason`）。`prepared` 或 `ready` 发送失败则启动失败。见 [rejects when the link closes / aborts when the parent process is gone](../packages/core/tests/server/server-process.lifecycle.test.ts)、[drops the events once](../packages/core/tests/server/request-runner.events.test.ts) 和 [fails the startup when the ready barrier / prepared barrier](../packages/core/tests/server/server-process.activation.activation-failure.test.ts)。

## 关闭日志

Server 的 info `server shutting down` 记录 `budgetMs` 和停收时的未收尾快照。它与 `SHUTDOWN_DRAIN_TIMEOUT`、运行期的 `STORAGE_CLOSE_TIMEOUT` 使用同一口径，分别取记日志时的快照：`pendingRequests`、`requestIds` 统计尚未实际收尾的请求尝试，含等待执行、已取消或超时但回调尚未退出或事务未结算者；同一 `requestId` 可重复。`pendingWork`、`workIds` 单列未收尾的内部工作，不计入请求。两类快照均不统计尚未归还的通知额度或客户端待写帧。释放 IPC 防重位不等于实际收尾。

Server 下列日志为 error。停收、排空、逆序清理、关库共享截止点；超时仅结束等待，不证明资源释放，也不阻止有序关闭继续。

- `SHUTDOWN_DRAIN_TIMEOUT`：`code`、`timeoutMs` 和未收尾快照。排空超预算，不代表后端关闭失败。
- `EXTENSION_DISPOSE_FAILED` / `EXTENSION_DISPOSE_TIMEOUT`：`code`、`extension`，另带失败的 `reason` 或该项开始时剩余的 `timeoutMs`；后端工厂登记的附属资源以 `createBackend` 标识。失败或超时后继续调用其余清理函数，剩余时间可以为 0。
- `STORAGE_CLOSE_FAILED`：`code`、`reason`，等待期间后端关闭失败。
- `STORAGE_CLOSE_TIMEOUT`：`code`、`timeoutMs`（发起关闭后剩余等待时间），只在 Server 已安装请求处理器时附未收尾快照。未开库或创建失败时没有后端可关，不记此码。
- `STORAGE_CREATE_TIMEOUT`：`code`、`timeoutMs`。启动中被停止，预算耗尽而 `createBackend` 仍未返回；所建后端在返回后关闭。
- `STORAGE_LATE_CLOSE_FAILED`：`code`、`reason`；记录 `STORAGE_CREATE_TIMEOUT` 之后，`createBackend` 才返回的后端关闭失败时记录。此时关闭流程已经结束，所以不用流程内的 `STORAGE_CLOSE_FAILED`，一次关闭流程只报告一种存储结局。
- `IPC_CLOSE_FAILED`：`code`、`stage`、`reason`；关闭 IPC 抛错时记录，`stage` 为 `shutdown`（有序关闭）、`abort`（父进程丢失或 IPC handler 故障后的中止）或 `startup`（启动失败的清理）。Portal 已关闭的链路不再关闭。

见 [ServerExecution.drain](../packages/core/src/server/execution.ts)、[ServerResources.release](../packages/core/src/server/server-resources.ts)、[ServerProcess.closeChannel](../packages/core/src/server/server-process.ts)。用例 [shutdown snapshots / one deadline covers every extension](../packages/core/tests/server/server-resources.test.ts)、[shutdown counts the pending request](../packages/core/tests/server/server-process.shutdown.work.test.ts)、[a new admission can overtake](../packages/core/tests/server/request-runner.reuse.test.ts)、[shares one deadline](../packages/core/tests/server/server-process.shutdown.test.ts)、[a creation still running / a backend created after / a close that fails](../packages/core/tests/server/server-process.activation.stop-budget.test.ts)、[a throwing channel close](../packages/core/tests/server/server-process.lifecycle.test.ts)。

Portal 的等待超时与 Server 的诊断分开，以下日志不带上述 Server 码：

- [ConnectionLayer.doStop](../packages/core/src/portal/connection-layer.ts) 排空请求超时记 error `timeoutMs`、`connectionIds`、`count`，只列仍有在途或排队请求的连接；记录后继续关闭。等待执行器关闭或传输停止超时则各记 error `timeoutMs` 并使 `stop()` 失败。见 [a handler never returns / rejects stop after executor close times out / transport timeout together](../packages/core/tests/portal/connection-layer.shutdown.test.ts)。
- [doClose / shutdownServer](../packages/core/src/portal/executor/executor-shutdown.ts) 排空未确认请求超时记 warn `timeoutMs`、`pending`；发送 `shutdown` 抛错记 warn `pid`、`reason`。链路仍在且未确认关闭，准备 kill 时记 warn `pid`、`timeoutMs`、`ready`。此处 `ready` 表示 Server 已完成本地初始化，不是执行器的健康状态。未初始化的进程不等 `closed`，已初始化且等待许可确认的进程仍有界排空。见 [drain timeout summary / kills the server when closed never arrives](../packages/core/tests/portal/executor/ipc-executor.close.test.ts)。

`ConnectionLayer.doStop` 另记以下 warn：

- `EVENT_BACKLOG_DISCARDED`：仅丢弃未写帧时汇总一次。含 `code`、`reason: 'shutdown'`、`count`、`frames`、`bytes`、`connections`；`count` 等于 `frames`，包含 Session 等待队列和交接中尚未写出的帧，`connections` 只计丢弃了帧的连接缓冲。见 [one discard summary](../packages/core/tests/portal/connection-layer.events.backlog.accounting.test.ts)、[stop during a takeover hand-off](../packages/core/tests/portal/connection-layer.events.test.ts)。
- `REQUEST_DROPPED_AT_SHUTDOWN`：排空后仍未开始且有请求标识的输入逐条记 `code`、`reason`、`requestId`、`connectionId`、`method` 和可得的 `clientRequestId`。未解码成请求的坏帧不算在内。见 [drops a request queued / graceful shutdown still runs](../packages/core/tests/portal/connection-layer.shutdown.requests.test.ts) 和 [a dropped malformed frame](../packages/core/tests/portal/connection-layer.queue.test.ts)。
