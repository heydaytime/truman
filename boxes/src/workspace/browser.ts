import { StoredWorkspace, workspaceLimits, type Workspace, type WorkspaceOptions } from "./index.js";
import { WorkspaceError, type Blobs, type Operation, type Storage } from "./storage.js";

const storeName = "files";
const indexKey = "index";

function open(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("truman.workspace/" + name, 1);
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(new WorkspaceError("CONFLICT", "Close other tabs using this workspace before upgrading"));
    };
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) return db.close();
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

function transact<T>(
  db: IDBDatabase,
  write: boolean,
  operation: Operation<T>,
): Promise<{ value: T; blobs: Blobs }> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, write ? "readwrite" : "readonly");
    const store = tx.objectStore(storeName);
    const blobs: Blobs = new Map();
    let value: T;
    let failure: unknown;
    tx.onabort = () => reject(failure ?? tx.error);
    tx.oncomplete = () => resolve({ value, blobs });

    // Schedule all requests in this callback. Awaiting here could auto-commit
    // the IndexedDB transaction before its write set has been submitted.
    const index = store.get(indexKey);
    index.onsuccess = () => {
      try {
        const plan = operation(index.result);
        value = plan.value;
        const ids = new Set(plan.read?.map((entry) => entry[2]));
        for (const id of ids) {
          const request = store.get(id);
          request.onsuccess = () => {
            if (request.result instanceof Uint8Array) blobs.set(id, request.result);
          };
        }
        if (write && plan.change) {
          for (const key of plan.change.remove) store.delete(key);
          for (const [key, bytes] of plan.change.put) store.put(bytes, key);
          store.put(plan.change.index, indexKey);
        }
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
  });
}

/** Origin-scoped storage. An application with multiple customers must allocate separate names. */
export async function browserWorkspace(name: string, options: WorkspaceOptions = {}): Promise<Workspace> {
  if (typeof name !== "string" || !name || name.length > 256 || /[\x00-\x1f\x7f\ud800-\udfff]/u.test(name))
    throw new WorkspaceError("INVALID", "Workspace name must contain 1–256 characters without control codes");
  const limits = workspaceLimits(options);
  const db = await open(name);
  const storage: Storage = {
    transact: (write, operation) => transact(db, write, operation),
    close: () => db.close(),
  };
  try {
    const { value } = await storage.transact(false, (raw) => ({ value: raw }));
    return new StoredWorkspace(storage, limits, value);
  } catch (error) {
    db.close();
    throw error;
  }
}
