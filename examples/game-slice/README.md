# 游戏切片示例

房间、移动、拾取 / 丢弃、同房间广播、登录 / 登出与同名接管；状态保存在 SQLite。环境准备见 [CONTRIBUTING](../../docs/CONTRIBUTING.md)，框架装配见 [INTEGRATION](../../docs/INTEGRATION.md)。

`game.login {name}` 不校验凭据，任意人可用同名接管 `player:<name>`；此示例不是生产认证方案。

## 运行

在仓库根分别运行 Portal 与客户端：

```sh
PORTAL_PORT=9090 bun run examples/game-slice/src/portal.ts
PORTAL_PORT=9090 bun run examples/game-slice/src/client.ts --name alice
```

脚本化双人演示连接已有 Portal：

```sh
GAME_SLICE_URL=ws://127.0.0.1:9090/ bun run examples/game-slice/src/demo.ts
```

演示每次以带随机后缀的新玩家（`alice-<后缀>`、`bob-<后缀>`）登录，从 `square` 出发，因此可在同一数据上重复运行。前提是 `market` 地面上有 `bread`：[演示](src/demo.ts)拾取后会放回，中途失败时也会尝试放回。若 `bread` 被其他玩家持有，或演示在拾取与放回之间被强制终止或断线，按下文重置数据。

| 配置                        | 用途                                                              |
| --------------------------- | ----------------------------------------------------------------- |
| `PORTAL_PORT`               | WebSocket 端口，默认 8080，0 为随机端口；监听地址打印到 stdout    |
| `GAME_SLICE_URL`            | 客户端 / demo 的完整连接地址，优先于端口配置                      |
| `PLAYER_NAME` / `--name`    | 客户端玩家名                                                      |
| `GAME_SLICE_DATA_DIR`       | 数据目录，默认 `examples/game-slice/data`，数据库为 `game.sqlite` |
| `GAME_SLICE_SERVER_ENTRY`   | 初始与替换 Server 共用的入口文件                                  |
| `GAME_SLICE_CONTROL=health` | 仅启用回环地址、随机端口的只读健康查询，默认关闭                  |
| `GAME_SLICE_CONTROL=1`      | 在同一控制端口启用健康查询与版本切换                              |

Portal 只监听 `127.0.0.1`；`Ctrl+C` 或 `SIGTERM` 停止 Portal。Server 自动创建数据目录、表与缺失种子，不覆盖已有行；重置数据前停止 Portal，再删除数据目录。

设置 `GAME_SLICE_CONTROL=health` 时，Portal 打印 `http://127.0.0.1:<port>/health`。`GET /health` 返回 `{eventBacklog: {connections, frames, bytes, backlogDisconnects}}`，仅包含[连接层事件积压快照](../../docs/INTEGRATION.md#健康快照与部署)，不触发业务请求或版本切换。此模式下 `/switch` 返回 404。

## 客户端命令

| 命令             | Handler          | 用途             |
| ---------------- | ---------------- | ---------------- |
| `look` / `l`     | `game.look`      | 当前房间快照     |
| `who`            | `game.look`      | 同房间其他玩家   |
| `go <direction>` | `game.move`      | 沿出口移动       |
| `say <text>`     | `game.say`       | 同房间广播       |
| `take <item>`    | `game.take`      | 按 ID 或名字拾取 |
| `drop <item>`    | `game.drop`      | 丢下背包物品     |
| `inv`            | `game.inventory` | 背包             |
| `quit` / `exit`  | `game.logout`    | 解绑并关闭连接   |

Handler 注册、返回值、参数限制、业务错误与事件 payload 见 [`src/game.ts`](src/game.ts)；客户端在 [`client-lib.ts`](src/client-lib.ts) 中分流响应与事件。世界种子与 schema 见 [`src/world.ts`](src/world.ts)。

## 持久化与接管

- 同一连接改名登录时，在同一事务中清理仍由它持有的旧身份并写入新身份。登出不清空位置或背包；若在线标记已清理但响应丢失，重放仍成功并通知 Portal 解绑。
- 同名接管后，旧连接再发 `game.logout` 会因失去 Session 被拒绝（`AUTH_REQUIRED`）。已通过 Session 检查的登出若发现 holder 是另一连接，则返回 `{loggedOut: false, superseded: true}`，保留新 holder 的标记。
- 登录使用 upsert；移动以 `requestId` 写入 `applied_moves` 幂等账本；重复 take / drop 返回 `alreadyOwned` / `alreadyHere`，不重复转移物品。
- 发言、移动与物品事件均用 `emitToSessions` 按事件广播，同次广播的接收者共享 `eventId`。移动重放按当前成员重发；若离开房间已无接收者，省略的 `room.left` 会改变 `room.entered` 的发射序号，不能仅凭 `eventId` 消除重复。通用投递语义见 [主动事件](../../docs/INTEGRATION.md#主动事件)。
- 突然断线不清理数据库在线标记，快照可包含已离线玩家；`applied_moves` 不清理，示例没有在线态超时与账本保留任务。

## 热升级演练

这里演练的是[业务版本切换](../../docs/INTEGRATION.md#业务版本切换)。Portal 和 IPC 协议不变；两个 Server 版本共用 schema 与种子。Server 从 argv 读取 `v1` 或 `v2`，缺省 `v1`。`v2` 的 `room.say` 文本带 `[v2] ` 前缀。

设置 `GAME_SLICE_CONTROL=1` 时，Portal 打印 `http://127.0.0.1:<port>/switch`，同端口仍支持 `GET /health`。`POST /switch` 接受 `{"version":"v1"}` 或 `{"version":"v2"}`，并发切换返回 409，成功返回 `{ok: true, durationMs, fromPid?, toPid?}`，失败返回 500 与 `error`。

```sh
bun run examples/game-slice/hot-switch.ts
```

演练自行创建 Portal、客户端与临时数据，执行 v1 → v2 → v1；断线、超时、命令最终失败、延迟超限、状态丢失或清理失败均判失败，事件缺口只报告。

演练以 Portal 授权后的就绪日志判定服务进程；Server 自报的 PID 只用于清理。正常收尾时，只有 Portal 以 0 退出、日志读到末尾、无需强制清理且没有残留 Server，才删除临时数据。信号终止或无法确认退出时保留现场。

## 验证

[集成用例](../../tests/integration/game-slice.portal.test.ts)覆盖房间事件与同名接管。与无房间表决同时运行的步骤见[类型中立验证](../../docs/INTEGRATION.md#类型中立验证)。

```sh
bun test tests/integration/game-slice.*.test.ts --parallel
```
