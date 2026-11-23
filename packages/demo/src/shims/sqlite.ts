// node:sqlite's DatabaseSync, on SQLite compiled to WebAssembly (sql.js). In memory only.
import initSqlJs, { type Database, type SqlJsStatic, type Statement as SqlStatement, type SqlValue } from 'sql.js';

let SQL: SqlJsStatic | null = null;

/** Load the WebAssembly build once, before the server is created. */
export async function initSqlite(wasmUrl: string): Promise<void> {
  // Native ceil()/floor() etc., not sql.js's deprecated JavaScript versions.
  if (!SQL) SQL = await initSqlJs({ locateFile: () => wasmUrl, useOldExtensionFunctions: false } as never);
}

export type SQLInputValue = null | number | bigint | string | Uint8Array;
type Row = Record<string, SqlValue>;
const norm = (params: unknown[]): SqlValue[] => params.map((p) => (p === undefined ? null : typeof p === 'bigint' ? Number(p) : typeof p === 'boolean' ? (p ? 1 : 0) : (p as SqlValue)));

class StatementSync {
  private readonly db: DatabaseSync;
  private readonly st: SqlStatement;
  constructor(db: DatabaseSync, st: SqlStatement) { this.db = db; this.st = st; }
  all(...params: unknown[]): Row[] {
    const st = this.st;
    st.bind(norm(params));
    const rows: Row[] = [];
    try { while (st.step()) rows.push(st.getAsObject() as Row); } finally { st.reset(); }
    return rows;
  }
  get(...params: unknown[]): Row | undefined {
    const st = this.st;
    st.bind(norm(params));
    try { return st.step() ? (st.getAsObject() as Row) : undefined; } finally { st.reset(); }
  }
  run(...params: unknown[]): { changes: number; lastInsertRowid: number } {
    this.st.run(norm(params));
    return { changes: this.db.raw.getRowsModified(), lastInsertRowid: this.db.lastRowid() };
  }
}

export class DatabaseSync {
  readonly raw: Database;
  private readonly cache = new Map<string, StatementSync>();
  private rowidSt: SqlStatement | null = null;

  constructor(_file: string) {
    if (!SQL) throw new Error('initSqlite() first');
    this.raw = new SQL.Database();
  }
  exec(sql: string): void {
    // WAL and synchronous mean nothing for an in-memory database.
    this.raw.exec(sql.replace(/PRAGMA (journal_mode|synchronous)\s*=\s*\w+;/gi, ''));
  }
  prepare(sql: string): StatementSync {
    let st = this.cache.get(sql);
    if (!st) {
      st = new StatementSync(this, this.raw.prepare(sql));
      if (this.cache.size > 2000) this.cache.clear();
      this.cache.set(sql, st);
    }
    return st;
  }
  lastRowid(): number {
    this.rowidSt ??= this.raw.prepare('SELECT last_insert_rowid()');
    try { this.rowidSt.step(); return Number(this.rowidSt.get()[0]); } finally { this.rowidSt.reset(); }
  }
  close(): void { this.raw.close(); }
}
