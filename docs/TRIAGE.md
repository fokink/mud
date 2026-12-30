# Issue 分诊

维护者约定，不构成对外 SLA。

## 标签

| 维度     | 标签                                                                                                                   | 规则                                     |
| -------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| 入口     | `bug`、`enhancement`                                                                                                   | 来源或横切关注，不是类型/优先级。        |
| 类型     | `capacity`、`contract`、`events`、`release`、`decision`、`testing`、`maintenance`、`tooling`、`documentation`、`other` | 恰好一个。                               |
| 优先级   | `P0`、`P1`、`P2`                                                                                                       | 恰好一个。                               |
| 阻塞     | `blocked`                                                                                                              | 被依赖或决策卡住时加，解除或关闭后移除。 |
| 关闭原因 | `duplicate`、`invalid`、`wontfix`                                                                                      | 完成（`COMPLETED`）不加；非完成三选一。  |

维护者按主要目标补齐类型与优先级：`testing` 用于测试，`maintenance` 用于内部维护，`tooling` 用于工具与门禁，`documentation` 用于文档与流程；开放问题走 Discussions。

## 原生状态

| 状态   | 信号                               |
| ------ | ---------------------------------- |
| 待分诊 | 缺类型或优先级                     |
| 可开始 | 类型与优先级齐备，且没有 `blocked` |
| 进行中 | 有 assignee                        |
| 评审中 | 有 open PR                         |
| 完成   | issue closed                       |

在本仓库的 GitHub Issues 搜索框分别执行以下两式，取结果并集并按 issue 编号去重。查询只能发现缺标，不能发现重复标注、分类错误或尚未解除的依赖。`dependencies` 是 [Dependabot 的 PR 标签](../.github/dependabot.yml)，不替代 issue 类型或 `blocked`。

- 缺类型：`is:issue is:open -label:capacity -label:contract -label:events -label:release -label:decision -label:other -label:testing -label:maintenance -label:tooling -label:documentation`。
- 缺优先级：`is:issue is:open -label:P0 -label:P1 -label:P2`。

## 优先级

- **P0**：契约失效、数据丢失、安全、[业务版本热切换](INTEGRATION.md#业务版本切换)或连接保活失败，且没有可行绕过。当天处理。
- **P1**：可靠性或可用性显著受损；有绕过但成本高。进入当前阶段。
- **P2**：改进项或有界风险。进入 backlog。
