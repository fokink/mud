# @fokink/mud-storage-sqlite

基于 `bun:sqlite` 的 MUD 存储后端。每个实例使用单个连接，串行执行事务。

仅支持 Bun >= 1.5.0。包内发布 TypeScript 源码，不支持 Node.js。

```sh
bun add @fokink/mud-storage-sqlite @fokink/mud-core
```

`SqliteBackend.open()` 默认打开内存库。将以下代码保存为 `example.ts`，运行 `bun run example.ts`，在事务中查询并打印结果：

```ts
import { read } from '@fokink/mud-core';
import { SqliteBackend } from '@fokink/mud-storage-sqlite';

const backend = SqliteBackend.open();
try {
  const rows = await backend.transaction((tx) =>
    tx.read<{ value: number }>(read('SELECT ? AS value'), [1]),
  );
  console.log(rows);
} finally {
  await backend.close();
}
```

`read(sql)` 由调用方声明 SQL 无副作用，不会检查语句。读写入口、文件库配置与事务能力见[存储指南](https://github.com/fokink/mud/blob/main/docs/INTEGRATION.md#存储)。
