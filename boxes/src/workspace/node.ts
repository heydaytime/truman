import { DatabaseSync } from "node:sqlite";
import { workspaceLimits, type Workspace, type WorkspaceOptions } from "./index.js";
import { sqlWorkspace } from "./sql.js";

/** Open one application-owned SQLite file per workspace. Never derive a path from guest code. */
export function sqliteWorkspace(path: string, options: WorkspaceOptions = {}): Workspace {
  const limits = workspaceLimits(options);
  const database = new DatabaseSync(path);
  try {
    database.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    return sqlWorkspace(
      {
        all: (query, ...args) =>
          database
            .prepare(query)
            .all(...args.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value))),
        transaction(write, run) {
          database.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
          try {
            const result = run();
            database.exec("COMMIT");
            return result;
          } catch (error) {
            if (database.isTransaction) database.exec("ROLLBACK");
            throw error;
          }
        },
        close: () => database.close(),
      },
      limits,
    );
  } catch (error) {
    database.close();
    throw error;
  }
}
