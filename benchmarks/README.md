# Benchmarks

基准不进 CI、不做性能断言；全部在同一主机运行，结果不作为跨机器容量或性能承诺。命令吞吐与延迟默认排除 warmup；覆盖预热的探针和进程级统计在下文单列。配置默认值以对应入口与配置源码为准。

| 命令                      | 测量对象                              |
| ------------------------- | ------------------------------------- |
| `bun run bench:logger`    | `safeLogger` 每调用开销               |
| `bun run bench:broadcast` | 请求广播 IPC 往返及单额度自主通知周期 |
| `bun run bench:game`      | 游戏请求热路径与空闲崩溃恢复          |
| `bun run bench:switch`    | 一次真实版本切换期间的等待与耗时      |
| `bun run bench:load`      | 独立生成器进程驱动的玩家级负载        |
| `bun run bench`           | 仅聚合 logger 与 game                 |

## 历史同配置对照

[PR #9 的 Evidence](https://github.com/fokink/mud/pull/9) 记录了 `d3dea64` 与 `5ebbd5c`（与合入的 `d6eb38f` 同树）在同机 Bun 1.4.5 上的四项对照：游戏热路径、请求广播、版本切换，以及 `realistic` / `saturate` 负载下 Portal 事件积压的峰值与释放。每版仅两轮（ABAB），默认临时目录是 tmpfs 而非目标盘，原始样本未入库。

当时观察到两项尾延迟上升：1,024 目标 × 4 MiB 请求广播 p99 从 5.425 升至 5.96 ms（+9.9%），切换窗口 `look` p99 从 21.4 升至 25.8 ms（+20.6%）。广播每组仅 100 个样本，新版先测自主通知，预热历史不同。积压每 100 ms 采样，可能漏峰；饱和负载的帧峰值中位数从 397.5 降至 373，但第二轮方向相反，生成器退出后均观测到归零。不能据此认定性能收益或退化原因。

### 尾延迟只读复测

复测使用 `d3dea64`（A）和 `5ebbd5c`（B）的独立副本。在同一主机上使用 Bun 1.4.5 和 tmpfs，两项基准分别按 ABBA × 6 串行运行（各 12 对）。复测使用自定义 harness；为控制预热差异，两版均未先测自主通知（B 版默认先测 110 次），不能直接使用默认 `bun run bench:broadcast` 原样重现本次复测结果。每版切换 12 次，请求间隔 15 ms。正式测量的 48 个基准进程均以 0 退出；用 Python 从原始纳秒样本重算，结果与原生统计逐项一致。以下变化均为 B 相对 A，合并 p99 按版本汇总各轮样本后计算。

- **请求广播（1,024 目标 × 4 MiB）**：各轮 p99 的中位数为 10.109 → 10.357 ms（+2.46%，B 在 5/12 对中较慢），合并 p99 −3.14%。配对差中位数为 −0.72 ms，符号法参考区间 `[−2.13, +2.85] ms` 跨 0。控制预热后，原先的 +9.9% 未稳定复现。另观察到各轮 p50 的中位数增加 0.394 ms（约 +10%，B 在 9/12 对中较慢）。
- **切换窗口 `game.look`**：各轮 p99 的中位数为 37.090 → 39.979 ms（+7.79%，B 在 9/12 对中较慢），合并 p99 +23.97%。配对变化率中位数为 +24.36%，但配对差中位数为 +8.35 ms，符号法参考区间 `[−4.63, +14.69] ms` 跨 0。`switchTo` 耗时中位数为 39.155 → 38.727 ms，未见同幅变慢。

切换窗口各轮 p99 的均值差为 +5.201 ms，可分解为控制往返耗时 +1.441 ms、请求相对切换触发的提前量 +3.781 ms、请求完成时间相对控制返回的偏移 −0.021 ms。切换在 15 ms 请求节拍内的触发相位对观测结果有实质影响。

复测主机非独占，绝对延迟高于历史记录，原始历史样本不可得。每版仅 12 轮，符号法参考区间不等于等价性检验，不能据此宣称无回归。切换窗口有偏慢信号，但证据不足以修改核心或授权握手。若该延迟关系到 SLO，建议在较空闲或独占的环境中增加独立切换次数，对 0–15 ms 内的触发相位做配对或随机平衡，并分段计时。详细复测报告不入库。

## Logger

[`logger.ts`](logger.ts) 对比同一 no-op logger 的直接调用与 `safeLogger` 包装，按 ABBA 交替采样，报告 ns/call、ops/s 与配对差值的中位数 / 范围；只有差值中位数与整个范围均大于零才报告成本与 ratio。`createJsonLogger` 的无 I/O sink 结果单独列作参照。

## 广播往返

在仓库根[安装依赖](../docs/CONTRIBUTING.md#开发环境)后运行 `bun run bench:broadcast`。[脚本](broadcast.ts)在同一对 Bun 进程中先测自主通知，再按下表测请求广播。每组先预热 10 次，再串行测 100 次。两种测量都直接使用 `IpcExecutor`，不经过连接层，不含客户端帧编码、逐目标投递或网络写出。

**自主通知周期（`cycle ms`）**：Portal 调用 `executor.start(receive)` 安装接收函数，设 `maxPendingNotices: 1`。Server 仅批准基准扩展，获许可后由 `startWork` 发起首批工作；此后基准监听 `credit` 触发下一批，不靠客户端请求驱动。每批是一个名为 `sample` 的事件，含 1,024 个 Session 目标和 1 KiB 字符串。计时取相邻两次进入 `NoticeReceiver` 的间隔，涵盖[额度归还](../docs/PROTOCOL.md#自主运行许可与通知)、下一次事务、事件快照与 IPC 传递和校验，不是客户端收件延迟。启动后 30 秒内未收齐样本或批次校验失败则非零退出。

**请求广播往返（`latency ms`）**：

- **计时边界**：在 Portal 侧用 `Bun.nanoseconds()` 记录调用 `IpcExecutor.execute()` 到其 Promise 结算的耗时。包括请求与结果的双向 IPC、Server 调度、内存 SQLite 空事务、`emitToSessions` 构造目标和 Portal 解析校验，不是单独的序列化耗时。
- **负载**：请求 `payload: null`，每次只发射一条名为 `notice` 的请求事件，**不是** `type: 'notice'` 的自主通知。成功的 [`result`](../docs/PROTOCOL.md#进程间握手顺序) 带 `result: null` 和 `events: [{targets, event: 'notice', payload}]`。Server 预建不同的 Session ID（`s0` 起递增）和共享的 ASCII 字符串（重复 `x`），每次发射生成 `{kind: 'session', sessionId}` 目标数组。[Bun IPC](../packages/core/src/ipc/bun-spawn.ts) 使用默认的 `advanced` 序列化；表中大小仅指事件 payload，不是整个 result 的线字节数。
- **统计**：请求时限 30 秒，不重放。每次计时后检查结果、事件、目标数和字符串长度；请求失败或校验不符（包括去掉事件的重发）时非零退出，不报告延迟。排除预热后按耗时升序取第 `ceil(p × 100)` 个样本（从 1 起），见 [latencyStats](game/support.ts)。执行器确认 Server 退出后才输出结果；stderr 中的 SQLite 单连接和关停诊断不计入样本。

以下是请求广播往返的历史样本，不包含新增的自主通知周期。环境：Bun 1.4.5，Linux x64（WSL2，内核 `6.18.58.1-microsoft-standard-WSL2`），AMD Ryzen 5 7500F，12 个逻辑核，系统可见内存 15.4 GiB。耗时单位为 ms。

| Session 目标数 | 事件 payload |   min |   p50 |  p95 |  p99 |  max |
| -------------: | -----------: | ----: | ----: | ---: | ---: | ---: |
|          1,024 |        1 KiB | 0.618 | 0.791 | 1.52 | 2.38 | 3.81 |
|         65,536 |        1 KiB |  51.9 |  61.7 | 81.4 | 88.8 | 92.1 |
|          1,024 |        4 MiB |  1.81 |  2.19 | 4.29 | 6.36 | 6.44 |
|          1,024 |       32 MiB |  20.4 |  21.0 | 31.5 | 37.0 | 37.5 |

本次实测中，65,536 个目标携带 1 KiB payload 的往返中位数高于 1,024 个目标携带 32 MiB payload 的中位数。不能只按 payload 大小推算耗时；这些样本不是性能保证、验收门槛或优化收益。要测到客户端收件为止的延迟，见[玩家级负载](#玩家级负载)。

## 游戏热路径

[`game/index.ts`](game/index.ts) 测单客户端顺序 look、不同客户端数的并发 look、往返 move、say 响应与接收事件延迟，以及空闲时 kill Server 到首个成功响应的恢复耗时；每客户端至多一个在途请求。恢复轮询在确认原 Server 已退出或替代 Server 就绪后才发请求，被杀 Server 的响应不计为恢复；发不出 kill 或已 kill 但超时未观测到恢复时非零退出，无法取得 Server PID 时标注跳过。

三个游戏基准都校验 `room.say` 的发送者和本轮标识，只兼容 v1 原文和 v2 的 `[v2] ` 前缀，不剥离未知版本标记。

默认启动真实 Portal + Server + WebSocket + SQLite，数据放临时目录；设置 `BENCH_URL` 或 `GAME_SLICE_URL` 时复用 Portal，不再启动或终止其进程，也不测恢复。

配置：`BENCH_REQUESTS`、`BENCH_WARMUP`、`BENCH_CLIENTS`、`BENCH_PER_CLIENT`、`BENCH_DATA_DIR`、`BENCH_KEEP=1`、`REQUEST_TIMEOUT_MS`。

## 版本切换

[`game/switch/index.ts`](game/switch/index.ts) 自建 Portal 从 v1 启动，先测基线，再触发 `switchTo` 升级到 v2，最后测恢复段；切换窗口为触发至切换完成再加固定余量，与窗口重叠的请求计入窗口。

- 报告切换耗时、控制端点往返、三段成功请求延迟、失败 / 超时 / 掉线与错误码；失败和超时不进入延迟分布，超时分列 client / framework，无成功样本不记零延迟。
- 连接、按码汇总的错误和默认开启的双客户端 say 探针覆盖全程（含 warmup）。序号仅在成功后推进；排空后按成功发送序号对账，缺口按发送阶段归类，乱序补到不算重复。超时重试可能产生同序号事件，观察到的序号缺口或重复都不等同于确认丢失或重复执行。无可比样本时缺口显示 `n/a`。
- 装配、连接、切换拒绝、控制请求超时（含响应体读取与解析）、清理失败或基线 / 窗口无样本时非零退出；请求错误、超时、掉线、事件缺口仅报告。

配置见 [`game/switch/support.ts`](game/switch/support.ts)：`SWITCH_CLIENTS`、`SWITCH_INTERVAL_MS`、`SWITCH_DURATION_SEC`（含 warmup）、`SWITCH_WARMUP_SEC`、`SWITCH_DATA_DIR`、`SWITCH_KEEP=1`、`SWITCH_EVENTS=0`、`REQUEST_TIMEOUT_MS`。

复用外部 Portal 时同时设置 `SWITCH_URL` 与 `SWITCH_CONTROL_URL`，跳过进程启动、PID 检查与数据清理；可直接使用 `GAME_SLICE_CONTROL=1` 的 game-slice Portal 及其 `/switch` 地址。控制请求是 `POST` JSON `{"version":"v2"}`，只接受 HTTP 成功状态且 `ok: true`、`durationNs` 或 `durationMs` 为非负有限数的响应。若外部 Portal 原本已经是 v2，测到的是同版本换进程，不是业务升级。

## 玩家级负载

[`game/load/index.ts`](game/load/index.ts) 启动 Portal、Server 与多个生成器进程；客户端登录并按房间分组，统一 go 屏障后 warmup，再测量。

- 每客户端至多一个在途请求；sender 执行命令，listener 只接收事件。`realistic` 的随机 think time 截止于窗尾，`saturate` 不等待；`who` 计入 `game.look` 读路径。测量截止预算另含一次在途请求超时和排空、登出余量；合成计时器不得超过平台上限，`LOAD_MIX` 权重须为非负十进制整数且总和为正。
- 每个生成器按 sender / listener 分列 setup、warmup、测量窗的断开数与存活人数，并报告在测量窗内发起过命令的 sender 人数。预热全员掉线也等待完整测量窗；任一客户端掉线，或任一 sender 未在测量窗内发起命令，本次测量即无效，非零退出且不输出正常汇总。按发起时间计，失败命令也算；预热请求即使在测量窗内返回也不算。
- say 的序号仅在成功后推进，失败重试复用序号；只接受本轮分区内有发送资格的 sender。按 sender / 房间 epoch 统计观察到的序号缺口与重复，乱序补到会抵消缺口。固定接收者（禁用 move 时为同房其他客户端，否则为同房 listener）保留各 epoch 的去重和补洞记录至排空，按各房成功发送量和同房去重收件量跨生成器核对首尾；移动接收者只能观察同一 epoch 内的缺口。无可比样本显示 `n/a`，缺口不是可靠投递结论，超时后仍广播可能影响对账。收件时房间不符的事件计入到达和延迟，但不抵扣同房缺口；旧 epoch 的收件另计 `late-epoch`，仍可补洞或判重。无法解析的事件按到达时间是否在测量窗内计数。事件延迟由同机 `Date.now()` 对齐，分辨率为毫秒。
- 延迟直方图分位数取桶上界，min / max 单独精确记录；60 s 以上的溢出桶没有上界，落在其中的分位数只标下界（`>60000.0`）；无样本时不记零延迟，延迟显示 `no samples`，room.say 窗口表的空窗显示 `n/a`；ops/s 的分母为各生成器测量窗口的并集；`deliveries/say` 以成功 say 为分母，超时但已提交时可能大于 1。
- `room.say` 另按发送时间分入测量起点对齐的 5 分钟窗口，使用半开测量区间；JSON 仅保存有样本窗口，报告补齐中间空窗。
- 自建 Portal 无论是否启用 `LOAD_SERVER_STATS`，都通过只读回环端点[采样](game/load/backlog.ts) `health().eventBacklog`。`measurement` 只覆盖 go 屏障对齐的测量窗口；每 100 ms 尝试一次，前一次未结束则跳过该轮，单次最多 500 ms。`samples` / `failures` 分别是有效样本和失败次数，无有效样本显示 `unavailable`。`sampled peaks` 分列非空连接队列数 `connections`、事件帧数 `frames` 与编码字节数 `bytes` 的观测最大值，后两项含 Session 队列和在写帧。快照可能漏掉两次采样之间的峰值，观测为零不代表从未积压。
- `after generators` 在生成器退出、Portal 停止前重新轮询，最长 2 s。`status=zero` 表示同一快照中上述三项均归零，`timeout` 表示有样本但未观察到归零，`unavailable` 表示全程无有效样本。`elapsedMs` 仅计这段轮询，不含生成器停止发送后等待事件到达和登出的时间；`last` 为最后一次有效余量。两段都另列最后一次采样时 Portal 启动以来因事件积压断开的累计连接数 `backlogDisconnects`，它不参与归零判断。
- Linux 下采样 Portal / Server 的 RSS 与 fd，包含 Portal 回环监听和采样连接的开销。可用 `LOAD_RESOURCE_JSONL` 输出资源采样，文件在运行开始时截断，进程退出或读取失败时指标可缺失。
- 默认启用[计数 Server](game/load/server-stats.ts)。IPC 统计包含握手和许可等控制消息，字节数按 JSON 序列化估算，不是 Bun IPC 实际传输量。sender 请求耗时只统计成功请求，失败另计次数。统计范围含 setup、login、warmup、logout；sender Session 清单通过临时文件传递，不占用大环境项；性能比较须使用相同 `LOAD_SERVER_STATS` 配置，崩溃或重启时统计可能缺失或只含最后一个 Server。

| 配置组            | 环境变量                                                                                                                   |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 规模与分组        | `LOAD_CLIENTS`、`LOAD_SENDERS`、`LOAD_GENERATORS`、`LOAD_ROOM_SIZE`                                                        |
| 节奏与时长        | `LOAD_MODE=realistic\|saturate`、`LOAD_MIX`、`LOAD_THINK_MS`、`LOAD_DURATION_SEC`、`LOAD_WARMUP_SEC`、`REQUEST_TIMEOUT_MS` |
| 数据与结果        | `LOAD_RUN_TAG`、`LOAD_DATA_DIR`、`LOAD_KEEP=1`、`LOAD_RESOURCE_JSONL`                                                      |
| 统计与外部 Portal | `LOAD_SERVER_STATS=true\|false`（默认 true）、`LOAD_URL`                                                                   |

完整配置见 [`game/load/support.ts`](game/load/support.ts)。`LOAD_ROOM_SIZE` 是在 square、market、smithy、tavern 四房间循环分组的步长，不是每房人数上限。默认 50 人、步长 10 的初始分布为 20/10/10/10；move 会使玩家逐渐集中到 square 与 market。报告列出初始、测量窗内按客户端观察到的停留时间加权的平均人数、结束时分布及实收 `deliveries/say`，不能据此推断独立多房扩展性。

固定同房实验要禁用 move，并让步长不小于客户端数，例如 `LOAD_CLIENTS=50 LOAD_ROOM_SIZE=50 LOAD_SENDERS=1 LOAD_MIX=say:1 bun run bench:load`。生成器也可能先饱和，可调整 `LOAD_GENERATORS`。

`LOAD_URL` 复用外部 Portal 时不启动或清理其进程，不提供 PID 采样或精确 IPC / Handler 统计；WebSocket 地址不包含控制端点，积压观测显示 `skipped`。并发运行不得共用数据库。负载超时、队列满、事件缺口和积压采样失败本身只报告；装配、连接或清理失败，或测量无效（掉线、任一 sender 未在测量窗内发起命令）时非零退出。

存储比较时将 `LOAD_DATA_DIR` 指向目标文件系统，不能把临时目录结果直接当作真实磁盘表现：

```sh
LOAD_DATA_DIR=benchmarks/.load-data bun run bench:load
```

## 清理

自建装配在关闭客户端 / 生成器后向 Portal 发送 SIGTERM，有界等待并检查 Server 退出，必要时 SIGKILL；排空日志后再核对幸存 PID。`server process ready` 只用于清理，当前服务代看获准后的 `server ready` / `replacement server ready`。只有未强制停止、Portal 返回可确认的 0 退出码且无幸存 Server 才删除临时目录，否则（包括 signal 退出或无法确认退出）保留现场并非零退出。切换基准运行失败时也保留现场。

负载基准向生成器发送 SIGTERM 和 SIGKILL 后，若仍无法确认其退出，会报告残留 PID、保留临时结果目录并非零退出。复用外部 Portal 时也适用。

`*_KEEP=1` 保留临时数据；显式指定的数据目录属于用户数据，不删除；复用外部 Portal 不负责其生命周期。停止等待使用[外部停止预算](../docs/INTEGRATION.md#外部停止预算)。
