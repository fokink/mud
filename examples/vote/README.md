# 无房间表决示例

同一批订阅者可以收到两种事件：玩家提交表决后随成功结果交付的 `vote.total`，以及 Server 响应系统信号发出的 `vote.snapshot`。两者使用同一种[客户端事件帧](../../docs/PROTOCOL.md#客户端线格式)，都只尽力投递。示例只使用 `mud-framework-core`、`mud-framework-connector-ws` 和 `mud-framework-storage-sqlite` 的公开入口及 Bun 运行时。

## 运行与切换

在支持 `SIGUSR2` 的系统上，从仓库根[安装依赖](../../docs/CONTRIBUTING.md#开发环境)，使用新的临时 SQLite 文件启动 [Portal](portal.ts)。下文的 `v1`、`v2` 是共享同一存档和 IPC 协议的[业务版本](../../docs/INTEGRATION.md#业务版本切换)：

```sh
PORTAL_PORT=0 VOTE_DATABASE_PATH="$(mktemp -d)/vote.sqlite" bun run examples/vote/portal.ts
```

1. 用 WebSocket 客户端连接日志 `vote portal: listening on` 给出的地址。发送 `{"id":"1","method":"vote.join"}`，绑定匿名 Session 并登记 **60 秒**的订阅。可用第二条连接重复此步。操作较慢时，在每条连接上用新请求 ID 重发 `vote.join` 续订。
2. 发送 `{"id":"2","method":"vote.submit","payload":{"value":3}}`。发起连接先收到成功响应，再收到 `vote.total`；其他订阅者只收到事件。初始版本为 `v1`。
3. 向日志 `vote portal: control on` 给出的本地 `/switch` 地址发送 HTTP `POST`，JSON 请求体为 `{"version":"v2"}`。等成功响应后继续使用原 WebSocket 连接，未到期的订阅无需重新加入。发送 `{"id":"3","method":"vote.submit","payload":{"value":5}}`，预期结果为 `{"version":"v2","count":2,"total":8}`。
4. 等 `vote.total` 到达后，保持连接，不再发请求。从 Portal 最新一条 `server ready` 或 `replacement server ready` 日志取得**当前 Server** 的 `pid`，替换 `kill -USR2 <server-pid>` 中的占位符后执行。不要向 Portal、候选或退役进程发信号；`server process ready` 只表示[初始化完成](../../docs/PROTOCOL.md#启动与恢复)。
5. 在订阅连接上观察 `vote.snapshot` 事件，预期 `payload` 仍为 `{"version":"v2","count":2,"total":8}`。这次没有请求响应，快照不累计票数、不改变绑定。

使用 `Ctrl+C` 或 `SIGTERM` 停止 Portal。

## 订阅与收件

- `vote.join` 是公开入口。成功返回 `{"sessionId":"anonymous:<连接 ID>"}`。同一连接重复加入只更新同一行，期限从本次登记重新算 60 秒，不叠加。建议每 20 秒续订，留出重试时间。重连会得到新的连接 ID，须重新加入；断线不立即释放旧名额，订阅不代表在线。
- `vote.total` 和 `vote.snapshot` 都按 Server 事务内选取名单时的系统时间判断，只有 `expires_at_ms` **大于**当前 Unix 毫秒数才有资格收件。到期不撤回已选中的事件，不解除 Session 绑定。已绑定者仍可提交，提交不会续订；到期后再次加入按新订阅检查容量。成功的 `vote.join` 和 `vote.submit` 顺带删除过期行，空闲时无需清理定时器。
- [扩展](vote.ts)和 [Server 装配](server.ts)共用[单次工作上限](../../docs/INTEGRATION.md#server-内部工作)：4,096 个目标、1 MiB（1,048,576 字节）。新加入时，在写入租约的同一 SQLite 事务内，按加入后的所有有效 Session 计算一条 `vote.snapshot` 的完整事件数组 JSON 的 UTF-8 字节数，含事件名、目标对象、标点与 payload。为免计票增长挤占空间，`count` 和 `total` 都按最大安全整数预留；`v1` 和 `v2` 等长。
- 恰好装满允许，已有有效订阅仍可续订。新订阅超出任一预算返回业务码 `VOTE_SUBSCRIPTION_FULL`，不登记、不变更绑定、不广播。示例选择拒绝新订阅，保留一次事务、一条完整快照，不截断名单或分页；同一工作拆成多次发射也不能重置预算。

**旧库升级**：首次用新版 [Server 后端](backend.ts)打开只有 `session_id` 的旧订阅表时，自动在初始化事务中补 `expires_at_ms`，历史行默认值为 `0`，视为已过期。累计行保留，客户端须重新加入。此后重开库或在本示例的 `v1` / `v2` 间热切换都不会重置租约或延长期限。使用已有数据前先停旧写者并备份，演示建议用上述新临时库。

## 计票范围

`vote.submit` 仍要求已绑定 Session。单笔 `payload.value` 必须是非负安全整数，否则返回 `BAD_REQUEST`。在同一 SQLite 事务内，写入前检查已有和候选的 `count`、`total`，两者均限于 `0` 至 `9007199254740991`（含端点）。

- 本次加法越界返回 `VOTE_OVERFLOW`。总数达上限而笔数未满时仍可投 `0`；笔数已满则连 `0` 也不能投。拒绝不更新累计行、不发 `vote.total`，下次快照仍反映已提交值。
- 已有累计值非法时，提交返回 `VOTE_INVALID_TOTALS`，Server 记录同码错误。快照也拒绝发布坏值。示例不截断或重算存量数据；应从可信记录核对并恢复。

每次成功执行都会累加，没有业务去重。若 Server 在提交后、回报前退出，[请求重放](../../docs/INTEGRATION.md#请求时限与恢复)可能重复计票。

## 自主快照

[Server](server.ts) 用 `allowWork` 只批准表决扩展。Portal 选定世代并发出 [`grant`](../../docs/PROTOCOL.md#自主运行许可与通知) 后，Server 调用[扩展](vote.ts)的 `startWork`，传入 [WorkSource](../../packages/core/src/server/work.ts)。扩展同步安装 `SIGUSR2` 监听器，Server 随后回 `granted`。`stopping` 中止时，扩展移除监听器。

收到信号后，扩展通过 `WorkSource` 的 `run` 发起[内部工作](../../docs/INTEGRATION.md#server-内部工作)。`vote.snapshot` 是只读快照：扩展在同一 SQLite 事务中仅读取计数、总数和有效订阅名单，用 `emitToSessions` 向指定 Session 发射事件。不计票、不续订、不清理；没有有效订阅就不产生事件。

只有事务成功提交且事件未被抑制，Server 才尝试用 `notice` 交付非空批次。通知按 `workId` 关联，不伪造连接、请求结果、尝试号或请求事件标识。Portal 给快照分配 `work:${workId}#0`，与 `vote.total` 共用[编码、路由、单写者和背压](../../docs/INTEGRATION.md#主动事件)。

[Portal](portal.ts) 将 `maxPendingNotices` 设为 1，每代只有一个通知额度。Portal 将通知入队或丢弃后向仍有效的原代归还 `credit`，这不是客户端收件回执。若下一批通知发送前仍无额度，Server 整批丢弃，记录 [`EVENTS_DROPPED`](../../docs/PROTOCOL.md#事件丢弃日志)（`reason: 'notice-no-credit'`），不排队补发。

[旧库用例](tests/backend.test.ts)验证一次性迁移与重开；[边界用例](../../tests/integration/vote-limits.test.ts)用真实内存 SQLite 验证计票、到期、续订和两项预算。[表决集成用例](../../tests/integration/no-room-vote.test.ts)验证两条连接的有效订阅跨版本保留、累计到 8、发起端先收到响应、同次广播共享事件 ID，以及两次快照复用一个额度、各有独立的事件 ID。

[类型中立用例](../../tests/integration/type-neutral.test.ts)还验证本示例与游戏切片并行运行。用 `SIGUSR2` 触发 SQLite 或 PostgreSQL 写入、暂扣首个 `credit` 的场景使用[独立测试夹具](../../docs/INTEGRATION.md#类型中立验证)，不走 `vote.snapshot` 路径。
