import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Sql } from "../sql.js";

export type Database = Sql & { close(): void };

export function open(file: string, { alone = false } = {}): Database {
  const db = new DatabaseSync(file, { timeout: alone ? 0 : 10_000 });
  db.exec(
    `${alone ? "PRAGMA locking_mode = EXCLUSIVE;" : ""} PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -2048;`,
  );
  if (alone) db.exec("BEGIN IMMEDIATE; COMMIT");
  const statements = new Map<string, StatementSync>();
  return {
    all(query, ...params) {
      let statement = statements.get(query);
      if (!statement) statements.set(query, (statement = db.prepare(query)));
      return statement.all(...params) as Record<string, any>[];
    },
    transaction(run) {
      if (db.isTransaction) return run();
      db.exec("BEGIN IMMEDIATE");
      try {
        const value = run();
        db.exec("COMMIT");
        return value;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    },
    close() {
      statements.clear();
      db.close();
    },
  };
}
