# ADR-0002: 双进程分离

**状态：已采纳。** 基于 [ADR-0001](0001-bun-runtime.md) 的运行时。

## 背景

业务崩溃或升级时要保留玩家连接和未确认输入，同时避免新旧进程并发写入存储。

## 决定

Portal 持有连接、Session 路由、输入队列和未确认缓冲，不执行业务或访问存储。Server 执行 Extension 与 Handler，是唯一存储写者。Portal 负责[监督与恢复](0004-ipc-and-recovery.md)，通过[两阶段激活](0007-two-phase-activation.md)交接写入权。

## 后果

使用同一 IPC 协议时，Server 可[独立替换](../INTEGRATION.md#业务版本切换)，代价是每次客户端请求都需跨进程传递。Portal 崩溃仍会断开连接并丢失内存缓冲；业务状态能否跨 Server 重启保留取决于后端持久化配置。
