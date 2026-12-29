export interface StorageCapabilities {
  transactions: 'full' | 'limited' | 'none';
  concurrency: 'single' | 'pooled';
  snapshotRead: boolean;
  uniqueConstraint: boolean;
  /** Backend's own ceiling; declare Number.POSITIVE_INFINITY when unbounded. */
  maxTransactionDurationMs: number;
}

declare const readOnly: unique symbol;

/** SQL the caller declares free of side effects. */
export type ReadStatement = string & { readonly [readOnly]: true };

/** Mark a read-only statement. The framework does not inspect SQL at runtime. */
export function read(sql: string): ReadStatement;
export function read(sql: string): string {
  return sql;
}

/**
 * A handle for one transaction scope, never for a later transaction. Callers
 * must not retain it for work after the transaction callback has settled.
 */
export interface StorageTransaction {
  /** Read without side effects. */
  read<T>(sql: ReadStatement, params?: readonly unknown[]): Promise<T[]>;
  /** Read-only like read; use write for statements such as INSERT ... RETURNING. */
  query<T>(sql: ReadStatement, params?: readonly unknown[]): Promise<T[]>;
  /** Use for any possible write, including statements with RETURNING. */
  write<T = void>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  /** Write without retaining returned rows. */
  execute(sql: string, params?: readonly unknown[]): Promise<void>;
}

export interface StorageBackend {
  capabilities(): StorageCapabilities;
  transaction<T>(fn: (tx: StorageTransaction) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
