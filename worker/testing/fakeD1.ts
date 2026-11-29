/**
 * テスト用: node:sqlite で D1 のごく一部(prepare / bind / first / all / run / batch)を真似る。
 * migrations/ の SQL をそのまま流すので、スキーマの書き間違いもテストで見つかる。
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../../migrations");

type Param = string | number | null;

class FakeStatement {
  db: DatabaseSync;
  sql: string;
  params: Param[];

  constructor(db: DatabaseSync, sql: string, params: Param[] = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...params: unknown[]) {
    for (const p of params) {
      if (p === undefined) throw new Error(`D1_TYPE_ERROR: undefined を bind しました: ${this.sql}`);
    }
    return new FakeStatement(this.db, this.sql, params as Param[]);
  }

  async first<T>(): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.params);
    return row ? ({ ...row } as T) : null;
  }

  async all<T>() {
    const rows = this.db.prepare(this.sql).all(...this.params).map((r) => ({ ...r }));
    return { results: rows as T[], success: true, meta: {} };
  }

  async run() {
    return this.runSync();
  }

  runSync() {
    const info = this.db.prepare(this.sql).run(...this.params);
    return { results: [], success: true, meta: { changes: Number(info.changes) } };
  }
}

export function createFakeD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((n) => n.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  const fake = {
    prepare: (sql: string) => new FakeStatement(db, sql),
    async batch(stmts: FakeStatement[]) {
      db.exec("BEGIN");
      try {
        const results = stmts.map((s) => s.runSync());
        db.exec("COMMIT");
        return results;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  return fake as unknown as D1Database;
}
