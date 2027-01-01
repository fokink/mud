# ADR-0012: 由 Portal 统一判定 Server 世代能否恢复服务

**状态：已采纳。** 补充 [ADR-0004](0004-ipc-and-recovery.md) 的恢复语义和 [ADR-0007](0007-two-phase-activation.md) 的写者交接。

## 背景

替换进程准备失败时，旧 Server 可能仍能服务，也可能在记录失败日志时同步断链、退出，或由 `close()` 接管。进程记录退出后，`exited` 可能还在等待 stderr 排空；即使已经结算，Portal 的续体也未必执行。重复读取自定义 `lastExit()` 会再次进入外部代码。Promise 品牌、尚未结算或等一轮事件循环都不能证明进程仍可服务。

## 决定

- [启动器](../../packages/core/src/portal/executor/server-launcher.ts)和[监督器](../../packages/core/src/portal/executor/server-supervisor.ts)按世代持有生命周期事实。自定义 [SpawnedServer](../../packages/core/src/ipc/spawn-port.ts) 必须提供 `onExitRecorded`：在记录退出时同步通知，早于该退出引起的通道通知、stderr 排空与 `exited` 结算；注册时已有记录则同步补报，登记成功同步返回 `true`。独立断链可以先于退出。
- 初始 `unknown`，登记成功且无失效信号才是 `running`。确认记录但仍在排空为 `exit-recorded`，断链、关闭确认或主动淘汰封闭本代（`closed`），无法观察退出为 `unknown`。一旦失效不可回到 `running`；只有新的世代能重新获准。运行中不等于已获许可，投递还须完成握手。
- 入口只订阅一次外部 `exited`，将其规范化为内部 Promise。**只有它明确报告 `observed: true`（`exited`）才解除写者屏障**。访问或订阅异常、拒绝、未观察到退出以及 kill 返回均不能放行。[槽位](../../packages/core/src/portal/executor/server-slot.ts)跟踪每个进程，切换、崩溃恢复和关闭共用这个集合，不另存一份待退出清单。
- `lastExit()` 是日志快照，不是存活凭证，也不能解除屏障。启动器隔离外部访问；若诊断抛错或与同步通知矛盾，按适配器故障处置，不把异常当作无退出记录。仅诊断返回 `undefined` 或 `observed: false` 不改变独立的运行状态。
- [提升前失败](../PROTOCOL.md#版本切换)时，外部回调返回后，只有本次切换仍持有同一个旧代、未中止且生命周期明确为运行中，才能恢复就绪并投递。失效或退役走原版本恢复；关闭接管则不重启。日志和故障详情均不能授权投递。

## 后果

这是自定义 spawn 的破坏性变更。`spawnBunServer` 和自定义实现共用同一通知契约；缺失通知、登记抛错或未同步确认时，在 `hello` 之前淘汰该代，不退回轮询。自定义实现可用 [`createServerExit`](../INTEGRATION.md#业务版本切换) 将记录、通知和排空结算绑定在同一个退出状态上。未知时宁可淘汰该代：按[既有退出等待预算](../../packages/core/src/shared/budget.ts)（`EXIT_WAIT_TIMEOUT_MS`，2 秒）等待确认，未确认则健康状态为 `blocked`，缓冲和新请求以 `INTERNAL_ERROR` 失败（各自期限和关闭仍可先到）。迟到的确认可恢复原版本，不能复活旧代。此取舍牺牲故障适配器的可用性，避免误投递白耗重放额度或产生两个写者。
