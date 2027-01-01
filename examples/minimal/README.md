# 最小双进程示例

WebSocket + SQLite 装配，演示访问检查与 Session 绑定 / 解绑；环境准备见 [CONTRIBUTING](../../docs/CONTRIBUTING.md)，装配约束见 [INTEGRATION](../../docs/INTEGRATION.md)。

## 运行

在仓库根分别执行：

```sh
bun run examples/minimal/src/portal.ts
bun run examples/minimal/src/client.ts
```

Portal 自动启动 Server，不单独运行 `src/server.ts`；`Ctrl+C` 或 `SIGTERM` 停止 Portal，正常关闭退出码为 0。

客户端依次调用 `player.login`、`player.whoami`、`player.logout`、`player.whoami`，并核对登录名与 Session；最后一次返回 `AUTH_REQUIRED`。同名玩家共用 `player:<name>`，新连接登录成功后接管 Session，旧连接再调用 `player.whoami` 会收到 `AUTH_REQUIRED`。同时运行多个客户端时请分别设置不同的 `PLAYER_NAME`。

[登录示例](src/server.ts)只检查名字非空，不验证凭据；[Session 访问检查](../../docs/INTEGRATION.md#handler-与-session)不能代替身份认证。

| 环境变量      | 用途                                             |
| ------------- | ------------------------------------------------ |
| `PORTAL_PORT` | WebSocket 端口，默认 8080，Portal 与客户端需一致 |
| `HEALTH_PORT` | 健康端口，默认 8081                              |
| `PLAYER_NAME` | 客户端登录名，默认 `demo`                        |

两个监听均绑定 `127.0.0.1`。

## 数据与健康检查

Server 自动创建 `examples/minimal/data/world.sqlite` 及 `players` 表；重置数据前停止 Portal，再删除 `examples/minimal/data`。

```sh
curl -i http://127.0.0.1:8081/
```

健康端点按 `layer.health().ready` 返回 200 或 503，响应体为 `{status, health}`；修改 `HEALTH_PORT` 时相应修改请求地址。
