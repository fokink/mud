# mud-framework

基于 Bun + TypeScript 的通用 MUD 游戏框架。

## 快速开始

按[开发环境](docs/CONTRIBUTING.md#开发环境)准备 Bun，在仓库根目录运行：

```sh
bun install --frozen-lockfile             # 按锁文件安装依赖并启用 Git 钩子
bun run examples/minimal/src/portal.ts    # 终端一：Portal 自动启动 Server
bun run examples/minimal/src/client.ts    # 终端二：登录、查询、登出、再次查询
```

最后一次查询应返回 `AUTH_REQUIRED`。端口、数据目录与健康检查见[最小示例](examples/minimal/README.md)。

## 文档

- [INTEGRATION](docs/INTEGRATION.md)：双进程装配、适配接口、[业务版本切换](docs/INTEGRATION.md#业务版本切换)、[发布与退回](docs/INTEGRATION.md#发布与退回)。
- [PROTOCOL](docs/PROTOCOL.md)：客户端帧、IPC 握手、错误码与诊断字段。
- [INVARIANTS](docs/INVARIANTS.md)：产品承诺与查证入口。
- [RESPONSIBILITY](docs/RESPONSIBILITY.md)：框架、消费方与部署方的责任边界。
- [ADR](docs/adr)：架构决策与取舍。
- [CONTRIBUTING](docs/CONTRIBUTING.md)：开发、[本地门禁与通过条件](docs/CONTRIBUTING.md#本地门禁)；[TRIAGE](docs/TRIAGE.md)：issue 分诊。
- [游戏切片](examples/game-slice/README.md)与[无房间表决](examples/vote/README.md)：两套玩法，见[类型中立验证](docs/INTEGRATION.md#类型中立验证)。
- [基准](benchmarks/README.md)、[安全政策](SECURITY.md)。

## 许可证

MIT，版权归 `luck` 所有，全文见 [LICENSE](LICENSE)。
