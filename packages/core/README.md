# @fokink/mud-core

MUD 框架核心，提供 Portal 连接层、Server 请求调度、IPC 和编解码器。传输和存储只定义接口，具体实现由应用装配。

仅支持 Bun >= 1.4.5。包内发布 TypeScript 源码，不支持 Node.js。

```sh
bun add @fokink/mud-core
```

用默认的 `JsonCodec` 解码一条客户端请求，再用相同的 `id` 编码成功响应。将以下代码保存为 `example.ts`，运行 `bun run example.ts`：

```ts
import { JsonCodec } from '@fokink/mud-core';

const codec = new JsonCodec();
const request = codec.decode('{"id":"1","method":"ping"}');
console.log(codec.encode({ id: request.id, ok: true, result: 'pong' }));
```

参见[客户端线格式](https://github.com/fokink/mud/blob/main/docs/PROTOCOL.md#客户端线格式)和[双进程装配](https://github.com/fokink/mud/blob/main/docs/INTEGRATION.md)。
