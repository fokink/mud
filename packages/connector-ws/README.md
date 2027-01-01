# @fokink/mud-connector-ws

基于 `Bun.serve` 的 WebSocket 传输，实现 `@fokink/mud-core` 的 `Transport` 接口。

仅支持 Bun >= 1.4.5。包内发布 TypeScript 源码，不支持 Node.js。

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

停服时请在回调外执行 `await transport.stop()`。不要在 `onConnect`、`onMessage` 或 `onDisconnect` 中等待或直接返回 `transport.stop()`：`stop()` 也要等当前回调结束，会形成循环等待。

示例只演示传输层。将 `WsTransport` 交给 Portal 管理时，见[双进程装配](https://github.com/fokink/mud/blob/main/docs/INTEGRATION.md#进程装配)和[发送等待与背压](https://github.com/fokink/mud/blob/main/docs/INTEGRATION.md#等待超时与底层发送)。
