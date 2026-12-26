export type WorkspaceErrorCode = "CONFLICT" | "CLOSED" | "NOT_FOUND" | "EXISTS" | "INVALID" | "QUOTA" | "CORRUPT";
export const maxIndexBytes = 4 * 1024 * 1024;

export class WorkspaceError extends Error {
  constructor(
    readonly code: WorkspaceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceError";
  }
}

export type Entry = [path: string, size: number, digest: string];
export type Blobs = Map<string, Uint8Array>;

export interface Change {
  index: string;
  put: Blobs;
  remove: string[];
}

// The storage transaction starts before the current index is read. The callback
// runs synchronously so both IndexedDB and Durable Objects keep it atomic.
export type Operation<T> = (index: string | undefined) => {
  value: T;
  read?: Entry[];
  change?: Change;
};

export interface Storage {
  transact<T>(write: boolean, operation: Operation<T>): Promise<{ value: T; blobs: Blobs }>;
  close(): void;
}

export function memoryStorage(): Storage {
  let index: string | undefined;
  const contents: Blobs = new Map();
  return {
    async transact(write, operation) {
      const { value, read, change } = operation(index);
      const blobs: Blobs = new Map();
      for (const [, , digest] of read ?? []) {
        const content = contents.get(digest);
        if (content) blobs.set(digest, content);
      }
      if (write && change) {
        for (const [key, bytes] of change.put) contents.set(key, bytes);
        for (const key of change.remove) contents.delete(key);
        index = change.index;
      }
      return { value, blobs };
    },
    close() {
      index = undefined;
      contents.clear();
    },
  };
}
