# 无房间表决示例

这个示例只使用 `mud-framework-core`、`mud-framework-connector-ws` 和
`mud-framework-storage-sqlite` 的公开入口，以及 Bun 自带的 HTTP/WebSocket 能力。

- `portal.ts` 持有 WebSocket 连接，并通过控制端点调用 `IpcExecutor.switchTo`。
- `server.ts` 只负责扩展和 SQLite；命令行参数选择 `v1` 或 `v2`。
- `vote.ts` 提供 `vote.join`（公开、绑定匿名 Session）和 `vote.submit`（Session
  访问、事务内累计并广播 `vote.total`）。

集成回归用例 `tests/integration/no-room-vote.test.ts` 会启动真实 Portal 和 Server
子进程、使用临时 SQLite，验证两条连接在切换后仍然可用、累计值为 8、两端收到相同
广播事件 ID，以及发起端先收到响应再收到事件。
