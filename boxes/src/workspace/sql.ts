import { StoredWorkspace, type Workspace, type WorkspaceLimits } from "./index.js";
import { maxIndexBytes, WorkspaceError, type Blobs, type Storage } from "./storage.js";

export type Binding = string | number | ArrayBuffer;
type Row = Record<string, unknown>;
interface Sql {
  all(statement: string, ...args: Binding[]): Row[];
  transaction<T>(write: boolean, run: () => T): T;
  close(): void;
}

const chunkBytes = 256 * 1024;
const damaged = () => new WorkspaceError("CORRUPT", "Workspace chunk is missing or damaged");

// A single catalog row keeps revisions for both active workspaces and tombstones.
// The digest and chunk number identify immutable data shared by saved snapshots.
export function sqlWorkspace(sql: Sql, limits: Readonly<WorkspaceLimits>): Workspace {
  function index(): string | undefined {
    const row = sql.all(
      "SELECT CASE WHEN length(CAST(body AS BLOB)) <= ? THEN body END AS body FROM truman_workspace WHERE id=1",
      maxIndexBytes,
    )[0];
    if (!row) return undefined;
    if (typeof row.body !== "string") throw damaged();
    return row.body;
  }

  const initial = sql.transaction(true, () => {
    sql.all("CREATE TABLE IF NOT EXISTS truman_workspace(id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
    sql.all(
      "CREATE TABLE IF NOT EXISTS truman_chunk(digest TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(digest,n)) WITHOUT ROWID",
    );
    return index();
  });

  const storage: Storage = {
    async transact(write, operation) {
      return sql.transaction(write, () => {
        const { value, read, change } = operation(index());
        const blobs: Blobs = new Map();
        for (const [, size, id] of read ?? []) {
          if (blobs.has(id)) continue;
          const bytes = new Uint8Array(size);
          let offset = 0;
          const rows = sql.all(
            "SELECT n, CASE WHEN length(data) <= ? THEN data END AS data FROM truman_chunk WHERE digest=? ORDER BY n LIMIT ?",
            chunkBytes,
            id,
            Math.ceil(size / chunkBytes) + 1,
          );
          for (const { n, data } of rows) {
            const part = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
            if (
              n !== offset / chunkBytes ||
              !(part instanceof Uint8Array) ||
              !part.byteLength ||
              part.byteLength !== Math.min(chunkBytes, size - offset)
            )
              throw damaged();
            bytes.set(part, offset);
            offset += part.byteLength;
          }
          if (offset !== size) throw damaged();
          blobs.set(id, bytes);
        }
        if (write && change) {
          for (const key of change.remove) sql.all("DELETE FROM truman_chunk WHERE digest=?", key);
          for (const [key, bytes] of change.put)
            for (let offset = 0; offset < bytes.length; offset += chunkBytes)
              sql.all(
                "INSERT INTO truman_chunk(digest,n,data) VALUES(?,?,?)",
                key,
                offset / chunkBytes,
                bytes.slice(offset, offset + chunkBytes).buffer,
              );
          sql.all("INSERT OR REPLACE INTO truman_workspace(id,body) VALUES(1,?)", change.index);
        }
        return { value, blobs };
      });
    },
    close: () => sql.close(),
  };
  return new StoredWorkspace(storage, limits, initial);
}
