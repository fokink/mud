# @fokink/mud-connector-telnet

基于 `Bun.listen` 的 TCP 服务端，用 Telnet 行帧实现 `@fokink/mud-core` 的 `Transport` 接口。

仅支持 Bun >= 1.4.5。包内发布 TypeScript 源码，不支持 Node.js。

```sh
bun add @fokink/mud-connector-telnet
```

## 本机回显

保存为 `example.ts`，执行 `bun run example.ts`。示例在系统分配的端口上启动服务，用 Bun TCP 客户端发送一行，打印 `你好` 后退出。

```ts
import { TelnetTransport } from '@fokink/mud-connector-telnet';

const transport = new TelnetTransport();
await transport.start({
  onConnect() {},
  onMessage: (connection, payload) => connection.send(payload),
  onDisconnect() {},
});
try {
  const port = transport.port;
  if (port === undefined) throw new Error('未开始监听');
  const reply = Promise.withResolvers<string>();
  const decoder = new TextDecoder();
  let text = '';
  const client = await Bun.connect({
    hostname: '127.0.0.1',
    port,
    socket: {
      data(_socket, bytes) {
        text += decoder.decode(bytes, { stream: true });
        if (text.endsWith('\r\n')) reply.resolve(text.slice(0, -2));
      },
      close() {
        reply.reject(new Error('未收到完整回显'));
      },
    },
  });
  try {
    const line = new TextEncoder().encode('你好\n');
    if (client.write(line) !== line.length) throw new Error('未写完整行');
    console.log(await reply.promise);
  } finally {
    client.end();
  }
} finally {
  await transport.stop();
}
```

示例只演示传输层。交给 Portal 管理时，由连接层启动和停止传输。默认 `JsonCodec` 仍要求每行是一条完整的 JSON 请求，普通命令文本需要配套的 `Codec`。见[双进程装配](https://github.com/fokink/mud/blob/main/docs/INTEGRATION.md#进程装配)、[自定义传输](https://github.com/fokink/mud/blob/main/docs/INTEGRATION.md#自定义传输)和[等待超时与底层发送](https://github.com/fokink/mud/blob/main/docs/INTEGRATION.md#等待超时与底层发送)。

## 行帧与协商

- 入站先移除 Telnet 命令，`IAC IAC` 还原为一个数据字节 `0xFF`。按 LF 分行，去掉紧邻 LF 的一个 CR；行内其他 CR 保留。每行按 UTF-8 解码为字符串，非法字节序列替换为 `U+FFFD`，空行交付 `''`。断开时丢弃未结束的行和残缺命令。
- 单帧上限按去掉命令、还原转义并去除行尾后的数据字节计，在 UTF-8 解码前检查。入站超限立即断开该连接，不交付超长帧。
- `connection.send()` 接受 `string`（按 UTF-8 编码）或 `Uint8Array`。超过单帧上限或包含 CR / LF 时拒绝本次发送，不断开连接。写出时将每个 `0xFF` 转义为两个 `0xFF`，再追加 CRLF。
- 收到 `IAC WILL opt` 回复 `IAC DONT opt`，收到 `IAC DO opt` 回复 `IAC WONT opt`。忽略 WONT、DONT、其他两字节命令及完整的 `IAC SB … IAC SE` 子协商。协商回复是独立的三字节命令，不追加 CRLF。

## 选项与生命周期

`new TelnetTransport(options?)` 接受以下选项：

| 选项                 | 默认值                        | 约束与含义                                                               |
| -------------------- | ----------------------------- | ------------------------------------------------------------------------ |
| `hostname`           | `127.0.0.1`                   | 非空监听地址                                                             |
| `port`               | `0`                           | 0–65535 的整数；0 由系统分配                                             |
| `maxMessageBytes`    | 1 MiB                         | 正整数，双向单行数据字节上限                                             |
| `idleTimeoutSeconds` | `30`                          | 非负整数，读写均无进展的空闲秒数；0 关闭                                 |
| `sendTimeoutMs`      | `30000`                       | 单帧从入队起的毫秒时限，范围 `(0, 2^31−1]`；`Infinity` 关闭              |
| `maxQueuedFrames`    | `1024`                        | 正整数，每连接未结算的出站帧数上限                                       |
| `maxQueuedBytes`     | `max(4 MiB, maxMessageBytes)` | 正整数，每连接未结算的出站数据字节上限，不得小于 `maxMessageBytes`       |
| `logger`             | 无                            | 可选的 core `Logger`，绑定 `transport: 'telnet'` 和连接的 `connectionId` |

同连接允许并发 `send()`。行帧和协商回复共用一个 FIFO 队列，短写后等 `drain` 再续写剩余字节。部分写出的帧仍按整帧占用容量：行帧按原始 payload 字节计，不含 IAC 转义和 CRLF；每条协商回复占一帧、3 字节。若希望允许协商回复，`maxQueuedBytes` 至少设为 3。队列溢出或发送超时会使所有排队写失败并终止该连接。已写出的字节不保证撤回，`send()` 成功不代表对端已收到。

`start(handlers)` 成功后从 `transport.port` 取得监听端口，启动前和停止后为 `undefined`。绑定失败可重试，也可重复调用 `stop()` 清理，不影响重试。首次启动前调用 `stop()` 仍会被拒绝；成功启动并停止后不可重启。`transport.sendTimeoutMs` 返回实际配置。`stop()` 关闭监听和现有连接，使未结算的写入失败，等待在途回调结束，不为停服触发 `onDisconnect`。

请在回调外执行 `await transport.stop()`。`stop()` 要等待所有在途回调；在 `onConnect`、`onMessage` 或 `onDisconnect` 内等待或直接返回它会形成循环等待。传输检测到在尚未结束的回调及其异步上下文中调用自身 `stop()` 时，会立即拒绝该调用，不启动停服。若需由回调触发停服，请通知外部调用方并让回调返回。

如果 `await transport.stop()` 或 `return transport.stop()` 使拒绝传出回调，传输会按回调失败处理。`void transport.stop()` 只丢弃 Promise，不处理拒绝；传输不会将其记为回调失败，运行时可能触发 `unhandledRejection`。

`connection.close(reason)` 仅接受 `connection-limit`、`event-backlog`、`refusal-backlog`，断开回调原样上报，不向客户端写入原因行。其他断开原因包括 `peer closed`、`idle timeout`、`message too large`、`send queue full`、`send timeout`、`handler failed` 和 `socket error`。

本版不启用任何 Telnet 选项（包括 NAWS、TTYPE、CHARSET、MCCP、GMCP），不提供 TLS、客户端模式或连接级元数据。TCP 链路为明文，请将监听端置于受保护网络中。

## 传输诊断日志

配置 `logger` 后，以下[传输日志](https://github.com/fokink/mud/blob/main/docs/PROTOCOL.md#传输日志)均带 `transport: 'telnet'`，已知连接时另带 `connectionId`。日志中的 `code` 不是框架或客户端错误码。

入站单帧超限记 warn `inbound message too large; terminating connection`，带 `code: 'TRANSPORT_MESSAGE_TOO_LARGE'`、`maxMessageBytes` 和 `reason: 'message too large'`。传输以 `message too large` 断开该连接，不对超长帧调用 `onMessage`。

以下三条均为 error，带 `code: 'TRANSPORT_ERROR'` 和 `reason`（异常诊断文本）：

- `telnet socket handler failed`：socket 回调出错，以 `socket error` 断开该连接。未知连接时不带 `connectionId`，只尝试终止 socket。
- `telnet socket write failed`：出站写失败时，拒绝所有排队中的写入并以 `socket error` 断开该连接。
- `telnet socket close failed`：`socket.end()` 抛错，改为尝试终止 socket，保留 `connection.close(reason)` 指定的断开原因。
