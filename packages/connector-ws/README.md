# @fokink/mud-connector-ws

基于 `Bun.serve` 的 WebSocket 传输，实现 `@fokink/mud-core` 的 `Transport` 接口。

仅支持 Bun >= 1.5.0。包内发布 TypeScript 源码，不支持 Node.js。

```sh
bun add @fokink/mud-connector-ws
```

以下回显服务仅监听本机，由系统分配端口。保存为 `example.ts`，运行 `bun run example.ts`，用 WebSocket 客户端连接打印的地址。按 Ctrl+C 停止。

```ts
import { WsTransport } from '@fokink/mud-connector-ws';

const transport = new WsTransport({ hostname: '127.0.0.1', path: '/echo' });
await transport.start({
  onConnect() {},
  onMessage: (connection, payload) => connection.send(payload),
  onDisconnect() {},
});
console.log(`ws://127.0.0.1:${transport.port}/echo`);
await new Promise<void>((resolve) => {
  process.once('SIGINT', () => resolve());
});
await transport.stop();
```

`path` 默认 `/`，必须以 `/` 开头且不能含查询串或片段（字面 `?`、`#` 请写成 `%3F`、`%23`）。配置与 Upgrade 请求按 `URL.pathname` 规范化后精确匹配：`/游戏` 和 `/%E6%B8%B8%E6%88%8F` 等价，空格会编码，点段会消解；不额外解码 `%2F`，请求的查询参数不参与匹配。

`idleTimeoutSeconds` 默认 30，接受 0–960 的整数。Bun 将 1–7 秒上调到 8 秒，0 关闭超时和自动 Ping。该选项检测 WebSocket 连接是否存活：Bun 默认主动发送 Ping，客户端只要应答，即使没有应用消息也能保持连接。若需限制玩家无操作的时长，请在应用层单独计时。

连接打开时，`connection.send()` 接受空字符串和有效的零长度 `Uint8Array`。如果调用时底层缓冲区已分离（detached），或缓冲区缩小导致视图越界，无论是否有背压，返回的 Promise 都以 `TypeError` 拒绝，不写出帧，也不影响同一连接上的其他发送。

端口绑定失败后可重试 `start()`，也可重复调用 `stop()` 清理，不影响重试。首次启动前调用 `stop()` 仍会被拒绝；成功启动并停止后不可重启。

停服时请在回调外执行 `await transport.stop()`。不要在 `onConnect`、`onMessage` 或 `onDisconnect` 中等待或直接返回 `transport.stop()`：`stop()` 也要等当前回调结束，会形成循环等待。

示例只演示传输层。将 `WsTransport` 交给 Portal 管理时，见[双进程装配](https://github.com/fokink/mud/blob/main/docs/INTEGRATION.md#进程装配)和[发送等待与背压](https://github.com/fokink/mud/blob/main/docs/INTEGRATION.md#等待超时与底层发送)。
