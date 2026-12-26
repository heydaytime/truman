import { workspaceLimits, type Workspace, type WorkspaceOptions } from "./index.js";
import { sqlWorkspace, type Binding } from "./sql.js";

export interface DurableStorage {
  sql: {
    exec(query: string, ...args: Binding[]): { toArray(): Record<string, unknown>[] };
  };
  transactionSync<T>(operation: () => T): T;
}

/** Use one SQLite-backed Durable Object per workspace and pass ctx.storage. */
export function durableWorkspace(storage: DurableStorage, options: WorkspaceOptions = {}): Workspace {
  return sqlWorkspace(
    {
      all: (query, ...args) => storage.sql.exec(query, ...args).toArray(),
      transaction: (_write, run) => storage.transactionSync(run),
      close() {},
    },
    workspaceLimits(options),
  );
}
