/** A prepared statement. Params may be passed positionally or as one named object
 * (`@name`), matching better-sqlite3. Result rows are typed `unknown` — callers
 * cast to their row shape, as the existing vault code already does. */
export interface SqliteStatement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteDb {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  pragma(source: string): unknown;
  /** Wraps `fn` so it runs atomically; the returned function executes it. */
  transaction<T>(fn: () => T): () => T;
  /** True while a transaction is open, where the driver reports it. VACUUM cannot run then. */
  readonly inTransaction?: boolean;
  close(): void;
}

export interface SqliteDriver {
  openFromImage(bytes: Uint8Array): SqliteDb;
  createEmpty(): SqliteDb;
  serialize(db: SqliteDb): Uint8Array;
}
