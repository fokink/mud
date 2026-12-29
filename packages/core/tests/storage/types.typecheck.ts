import { read } from '../../src/index.ts';
import type { ReadStatement, StorageTransaction } from '../../src/index.ts';

interface Row {
  id: number;
}

// Compile only: never run the intentionally invalid writes against a backend.
export async function checkStatements(tx: StorageTransaction, sql: string) {
  // @ts-expect-error -- a row-returning write must migrate to write<Row>
  await tx.query<Row>('INSERT INTO t VALUES (?) RETURNING id', [1]);
  // @ts-expect-error -- omitting the type argument must not bypass the brand
  await tx.query('INSERT INTO t VALUES (1)');
  // @ts-expect-error -- read also requires an explicit read-only declaration
  await tx.read(sql);

  const statement: ReadStatement = read(sql);
  const rows: Row[] = await tx.read<Row>(statement);
  const queried: Row[] = await tx.query<Row>(statement);
  const inserted: Row[] = await tx.write<Row>(
    'INSERT INTO t VALUES (?) RETURNING id',
    [1],
  );
  const written: void[] = await tx.write('DELETE FROM t');
  return { rows, queried, inserted, written };
}
