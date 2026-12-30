# 无房间表决示例

同一批订阅者可以收到两种事件：玩家提交表决后随成功结果交付的 `vote.total`，以及 Server 响应系统信号发出的 `vote.snapshot`。两者使用同一种[客户端事件帧](../../docs/PROTOCOL.md#客户端线格式)，都只尽力投递。示例只使用 `mud-framework-core`、`mud-framework-connector-ws` 和 `mud-framework-storage-sqlite` 的公开入口及 Bun 运行时。

## 运行与切换

在支持 `SIGUSR2` 的系统上，从仓库根[安装依赖](../../docs/CONTRIBUTING.md#开发环境)，使用新的临时 SQLite 文件启动 [Portal](portal.ts)：

```sh
VOTE_DATABASE_PATH="$(mktemp -d)/vote.sqlite" bun run examples/vote/portal.ts
```

1. 用 WebSocket 客户端连接日志 `vote portal: listening on` 给出的地址。发送 `{"id":"1","method":"vote.join"}`，绑定匿名 Session 并登记订阅。可用第二条连接重复此步。
2. 发送 `{"id":"2","method":"vote.submit","payload":{"value":3}}`。发起连接先收到成功响应，再收到 `vote.total`；其他订阅者只收到事件。初始版本为 `v1`。
3. 向日志 `vote portal: control on` 给出的本地 `/switch` 地址发送 HTTP `POST`，JSON 请求体为 `{"version":"v2"}`。等成功响应后继续使用原 WebSocket 连接，无需重新加入。发送 `{"id":"3","method":"vote.submit","payload":{"value":5}}`，预期结果为 `{"version":"v2","count":2,"total":8}`。
4. 从 Portal 最新一条 `server ready` 或 `replacement server ready` 日志取得**当前 Server** 的 `pid`，替换 `kill -USR2 <server-pid>` 中的占位符后执行。不要向 Portal、候选或退役进程发信号；`server process ready` 只表示[初始化完成](../../docs/PROTOCOL.md#启动与恢复)。

## 自主快照

[Server](server.ts) 通过 `allowWork` 只批准表决扩展。[扩展](vote.ts)在获选并取得[运行许可](../../docs/INTEGRATION.md#server-内部工作)后，才在 `startWork` 中监听 `SIGUSR2`。每次触发用 `run` 读取已提交的计数、总数和订阅名单，向指定 Session 发射 `vote.snapshot`。它不累计票数、不改变绑定、不产生请求响应。停收时移除监听器。

Portal 将 `maxPendingNotices` 设为 1。连续触发时若上批额度尚未归还，下批通知会被丢弃，不排队补发。[集成用例](../../tests/integration/no-room-vote.test.ts)验证两条连接跨版本累计到 8、发起端先收到响应、同次广播共享事件 ID，以及切换后依次触发的两次快照复用一个额度、各有独立的事件 ID。
