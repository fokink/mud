# ADR-0001: 选择 Bun 作为运行时

**状态：已采纳。** 适用于默认运行时与工具链；[ADR-0002](0002-two-process-split.md) 补充双进程分工。版本和安装见[开发环境](../CONTRIBUTING.md#开发环境)。

## 背景

框架需要低成本拉起业务进程并通过 IPC 通信，同时保持 core 的运行时依赖面足够窄。存储驱动与网络协议属于独立实现包，不由 core 承担。

## 决定

Bun 直接执行和测试 TypeScript。core 通过 `Bun.spawn` 使用原生 IPC，不引入运行时 npm 依赖。独立适配包通过 `bun:sqlite`、`SQL` 和 `Bun.serve` 提供 SQLite、PostgreSQL 与 WebSocket 接入。

## 后果

运行时自带驱动，简化了装配，但默认进程通道只支持 Bun 业务进程。异步 Handler 也不能避免同步 SQLite 长查询阻塞 Server 事件循环。
