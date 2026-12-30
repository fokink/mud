# 无房间表决示例

同一批订阅者可以收到两种事件：玩家提交表决后随成功结果交付的 `vote.total`，以及 Server 响应系统信号发出的 `vote.snapshot`。两者使用同一种[客户端事件帧](../../docs/PROTOCOL.md#客户端线格式)，都只尽力投递。示例只使用 `mud-framework-core`、`mud-framework-connector-ws` 和 `mud-framework-storage-sqlite` 的公开入口及 Bun 运行时。

## 运行与切换

在支持 `SIGUSR2` 的系统上，从仓库根[安装依赖](../../docs/CONTRIBUTING.md#开发环境)，使用新的临时 SQLite 文件启动 [Portal](portal.ts)。下文的 `v1`、`v2` 是共享同一存档和 IPC 协议的[业务版本](../../docs/INTEGRATION.md#业务版本切换)：

```sh
PORTAL_PORT=0 VOTE_DATABASE_PATH="$(mktemp -d)/vote.sqlite" bun run examples/vote/portal.ts
```

1. 用 WebSocket 客户端连接日志 `vote portal: listening on` 给出的地址。发送 `{"id":"1","method":"vote.join"}`，绑定匿名 Session 并登记订阅。可用第二条连接重复此步。
2. 发送 `{"id":"2","method":"vote.submit","payload":{"value":3}}`。发起连接先收到成功响应，再收到 `vote.total`；其他订阅者只收到事件。初始版本为 `v1`。
3. 向日志 `vote portal: control on` 给出的本地 `/switch` 地址发送 HTTP `POST`，JSON 请求体为 `{"version":"v2"}`。等成功响应后继续使用原 WebSocket 连接，无需重新加入。发送 `{"id":"3","method":"vote.submit","payload":{"value":5}}`，预期结果为 `{"version":"v2","count":2,"total":8}`。
4. 等 `vote.total` 到达后，保持连接，不再发请求。从 Portal 最新一条 `server ready` 或 `replacement server ready` 日志取得**当前 Server** 的 `pid`，替换 `kill -USR2 <server-pid>` 中的占位符后执行。不要向 Portal、候选或退役进程发信号；`server process ready` 只表示[初始化完成](../../docs/PROTOCOL.md#启动与恢复)。
5. 在订阅连接上观察 `vote.snapshot` 事件，预期 `payload` 仍为 `{"version":"v2","count":2,"total":8}`。这次没有请求响应，快照不累计票数、不改变绑定。

示例中的 [`vote.submit`](vote.ts) 每次执行都累加，没有业务去重。若 Server 在提交后、回报前退出，[请求重放](../../docs/INTEGRATION.md#请求时限与恢复)可能重复计票。使用 `Ctrl+C` 或 `SIGTERM` 停止 Portal。

## 自主快照

[Server](server.ts) 用 `allowWork` 只批准表决扩展。Portal 选定世代并发出 [`grant`](../../docs/PROTOCOL.md#自主运行许可与通知) 后，Server 调用[扩展](vote.ts)的 `startWork`，传入 [WorkSource](../../packages/core/src/server/work.ts)。扩展同步安装 `SIGUSR2` 监听器，Server 随后回 `granted`。`stopping` 中止时，扩展移除监听器。

收到信号后，扩展通过 `WorkSource` 的 `run` 发起[内部工作](../../docs/INTEGRATION.md#server-内部工作)。`vote.snapshot` 是只读快照：扩展在同一 SQLite 事务中仅读取计数、总数和订阅名单，用 `emitToSessions` 向指定 Session 发射事件。没有订阅者就不产生事件。

只有事务成功提交且事件未被抑制，Server 才尝试用 `notice` 交付非空批次。通知按 `workId` 关联，不伪造连接、请求结果、尝试号或请求事件标识。Portal 给快照分配 `work:${workId}#0`，与 `vote.total` 共用[编码、路由、单写者和背压](../../docs/INTEGRATION.md#主动事件)。

[Portal](portal.ts) 将 `maxPendingNotices` 设为 1，每代只有一个通知额度。Portal 将通知入队或丢弃后向仍有效的原代归还 `credit`，这不是客户端收件回执。若下一批通知发送前仍无额度，Server 整批丢弃，记录 [`EVENTS_DROPPED`](../../docs/PROTOCOL.md#事件丢弃日志)（`reason: 'notice-no-credit'`），不排队补发。

[表决集成用例](../../tests/integration/no-room-vote.test.ts)验证两条连接跨版本累计到 8、发起端先收到响应、同次广播共享事件 ID，以及两次快照复用一个额度、各有独立的事件 ID。

[类型中立用例](../../tests/integration/type-neutral.test.ts)还验证本示例与游戏切片并行运行。用 `SIGUSR2` 触发 SQLite 或 PostgreSQL 写入、暂扣首个 `credit` 的场景使用[独立测试夹具](../../docs/INTEGRATION.md#类型中立验证)，不走 `vote.snapshot` 路径。
