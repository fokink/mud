# mud-framework

[![CI](https://img.shields.io/github/actions/workflow/status/fokink/mud/ci.yml?branch=main&label=CI)](https://github.com/fokink/mud/actions/workflows/ci.yml) [![Bun >= 1.4.5](https://img.shields.io/badge/Bun-%3E%3D1.4.5-000000?logo=bun)](https://bun.sh/)
[![npm @fokink/mud-core](https://img.shields.io/npm/v/@fokink/mud-core?label=@fokink%2Fmud-core)](https://www.npmjs.com/package/@fokink/mud-core) [![npm @fokink/mud-connector-ws](https://img.shields.io/npm/v/@fokink/mud-connector-ws?label=@fokink%2Fmud-connector-ws)](https://www.npmjs.com/package/@fokink/mud-connector-ws) [![npm @fokink/mud-storage-sqlite](https://img.shields.io/npm/v/@fokink/mud-storage-sqlite?label=@fokink%2Fmud-storage-sqlite)](https://www.npmjs.com/package/@fokink/mud-storage-sqlite) [![npm @fokink/mud-storage-postgres](https://img.shields.io/npm/v/@fokink/mud-storage-postgres?label=@fokink%2Fmud-storage-postgres)](https://www.npmjs.com/package/@fokink/mud-storage-postgres)

基于 Bun + TypeScript 的通用 MUD 游戏框架。

## 在项目中使用

各包直接提供 TypeScript 源码，运行需要 Bun >= 1.4.5，不支持 Node.js。安装命令与最小用法见各包的 README：

- [@fokink/mud-core](packages/core/README.md)：连接层、请求调度、编解码器与传输、存储接口。
- [@fokink/mud-connector-ws](packages/connector-ws/README.md)：WebSocket 传输。
- [@fokink/mud-storage-sqlite](packages/storage-sqlite/README.md)：SQLite 单连接存储。
- [@fokink/mud-storage-postgres](packages/storage-postgres/README.md)：PostgreSQL 连接池存储。

`@fokink/mud-test-support` 仅供仓库内的测试和基准使用，不发布到 npm。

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
