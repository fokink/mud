# @fokink/mud-storage-postgres

基于 Bun `SQL` 的 PostgreSQL 存储后端。事务可并发执行，并行度受连接池容量限制。

仅支持 Bun >= 1.4.5。包内发布 TypeScript 源码，不支持 Node.js。

```sh
bun add @fokink/mud-storage-postgres @fokink/mud-core
```

将环境变量 `DATABASE_URL` 设为 PostgreSQL 连接地址。将以下代码保存为 `example.ts`，运行 `bun run example.ts`，在事务中查询并打印结果：

```ts
import { read } from '@fokink/mud-core';
import { PostgresBackend } from '@fokink/mud-storage-postgres';

const url = Bun.env.DATABASE_URL;
if (!url) throw new Error('请设置 DATABASE_URL');
const backend = await PostgresBackend.connect({ url });
try {
  const rows = await backend.transaction((tx) =>
    tx.read<{ value: number }>(read('SELECT $1::int AS value'), [1]),
  );
  console.log(rows);
} finally {
  await backend.close();
}
```

`connect()` 等待首个连接建立，`open()` 则延迟到首次查询时连接。连接池配置、读写入口和事务能力见[存储指南](https://github.com/fokink/mud/blob/main/docs/INTEGRATION.md#存储)。
