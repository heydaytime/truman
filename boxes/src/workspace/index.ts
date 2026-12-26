import { encode, decode } from "./base64.js";
import { maxIndexBytes, memoryStorage, WorkspaceError, type Blobs, type Entry, type Storage } from "./storage.js";
export { WorkspaceError, type WorkspaceErrorCode } from "./storage.js";

export interface WorkspaceLimits {
  /** Live bytes and total distinct retained file contents are both capped. */
  maxBytes: number;
  maxFiles: number;
  maxSnapshots: number;
}
export type WorkspaceOptions = Partial<WorkspaceLimits>;
export interface FileInfo {
  path: string;
  size: number;
}
export interface WorkspaceState {
  revision: number;
  files: Map<string, Uint8Array>;
}
export interface WorkspaceSnapshot {
  format: "truman.workspace/1";
  files: { path: string; data: string; sha256: string }[];
}
export interface Workspace {
  readonly limits: Readonly<WorkspaceLimits>;
  load(): Promise<WorkspaceState>;
  /** Atomically replace the entire live tree if revision still matches. */
  commit(expectedRevision: number, files: ReadonlyMap<string, Uint8Array>): Promise<number>;
  read(path: string): Promise<Uint8Array>;
  readText(path: string): Promise<string>;
  write(path: string, data: string | Uint8Array): Promise<void>;
  list(): Promise<FileInfo[]>;
  remove(path: string): Promise<void>;
  save(name: string): Promise<void>;
  snapshots(): Promise<string[]>;
  restore(name: string): Promise<void>;
  discard(name: string): Promise<void>;
  exportSnapshot(name?: string): Promise<WorkspaceSnapshot>;
  importSnapshot(snapshot: WorkspaceSnapshot, expectedRevision: number): Promise<number>;
  fork(destination?: Workspace, name?: string): Promise<Workspace>;
  destroy(): Promise<void>;
  close(): Promise<void>;
}

interface Index {
  version: 1;
  revision: number;
  generation: number;
  live: Entry[];
  saved: [name: string, files: Entry[]][];
}

const utf8 = new TextEncoder();
const invalid = (message: string) => new WorkspaceError("INVALID", message);
const quota = (message: string) => new WorkspaceError("QUOTA", message);
const corrupt = () => new WorkspaceError("CORRUPT", "Workspace data is damaged or uses an unsupported format");
const closed = () => new WorkspaceError("CLOSED", "Workspace has been closed or destroyed");
const conflict = () => new WorkspaceError("CONFLICT", "Workspace changed. Reload before applying changes.");

export function validatePath(path: string): string {
  if (
    typeof path !== "string" ||
    path.length > 1024 ||
    utf8.encode(path).length > 1024 ||
    /^[a-z]:/i.test(path) ||
    /[\u0000-\u001f\u007f\\\ud800-\udfff]/u.test(path) ||
    path.split("/").some((part) => part === "" || part === "." || part === "..")
  )
    throw invalid("Use a relative file path of at most 1024 UTF-8 bytes without empty, . or .. components");
  return path;
}

function snapshotName(name: string): string {
  if (typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name))
    throw invalid(
      "Use a snapshot name of 1–128 letters, digits, dots, hyphens or underscores, starting with a letter or digit",
    );
  return name;
}

function findSnapshot(index: Index, name: string): Entry[] {
  snapshotName(name);
  const tree = index.saved.find(([key]) => name === key);
  if (!tree) throw new WorkspaceError("NOT_FOUND", "Snapshot does not exist");
  return tree[1];
}

function parseIndex(raw: string | undefined, limits: WorkspaceLimits) {
  try {
    if (raw !== undefined && (typeof raw !== "string" || raw.length > maxIndexBytes)) throw corrupt();
    const index: Index =
      raw === undefined ? { version: 1, revision: 0, generation: 0, live: [], saved: [] } : JSON.parse(raw);
    if (
      index?.version !== 1 ||
      Object.keys(index).length !== 5 ||
      !Number.isSafeInteger(index.revision) ||
      index.revision < 0 ||
      !Number.isSafeInteger(index.generation) ||
      index.generation < 0 ||
      index.generation > index.revision
    )
      throw corrupt();
    return { index, contents: validateContents(index, limits) };
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === "QUOTA") throw error;
    throw corrupt();
  }
}

function validateContents(index: Index, limits: WorkspaceLimits): Map<string, number> {
  if (!Array.isArray(index.saved)) throw corrupt();
  if (index.saved.length > limits.maxSnapshots) throw quota("Too many workspace snapshots");
  const contents = new Map<string, number>();
  const names = new Set<string>();
  checkTree(index.live, limits, contents);
  for (const saved of index.saved) {
    if (!Array.isArray(saved) || saved.length !== 2 || names.has(saved[0])) throw corrupt();
    names.add(snapshotName(saved[0]));
    checkTree(saved[1], limits, contents);
  }
  let used = 0;
  for (const size of contents.values()) used += size;
  if (used > limits.maxBytes) throw quota("Workspace and retained snapshots exceed maxBytes");
  return contents;
}

function checkTree(tree: Entry[], limits: WorkspaceLimits, contents: Map<string, number>): void {
  if (!Array.isArray(tree)) throw corrupt();
  if (tree.length > limits.maxFiles) throw quota("Too many workspace files");
  const paths = new Set<string>();
  let total = 0;
  for (const entry of tree) {
    if (!Array.isArray(entry) || entry.length !== 3) throw corrupt();
    const [path, size, id] = entry;
    if (paths.has(path)) throw invalid("Duplicate file path");
    paths.add(validatePath(path));
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      typeof id !== "string" ||
      !/^[0-9a-f]{64}$/.test(id) ||
      (contents.has(id) && contents.get(id) !== size)
    )
      throw corrupt();
    contents.set(id, size);
    total += size;
    if (total > limits.maxBytes) throw quota("Workspace exceeds maxBytes");
  }
  for (const path of paths) {
    for (let n = path.indexOf("/"); n !== -1; n = path.indexOf("/", n + 1))
      if (paths.has(path.slice(0, n))) throw invalid("A file cannot also be a directory");
  }
}

async function digest(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function workspaceLimits(options: WorkspaceOptions): Readonly<WorkspaceLimits> {
  const defaults = { maxBytes: 16 * 1024 * 1024, maxFiles: 1024, maxSnapshots: 16 };
  if (Object.keys(options).some((key) => !Object.hasOwn(defaults, key))) throw invalid("Unknown workspace limit");
  const limits = { ...defaults, ...options };
  for (const [key, count] of Object.entries(limits))
    if (!Number.isSafeInteger(count) || count < 0) throw invalid(key + " must be a nonnegative safe integer");
  return Object.freeze(limits);
}

export class StoredWorkspace implements Workspace {
  private isClosed = false;
  private readonly generation: number;
  constructor(
    private readonly storage: Storage,
    readonly limits: Readonly<WorkspaceLimits>,
    initial?: string,
  ) {
    this.generation = parseIndex(initial, limits).index.generation;
  }

  private current(raw: string | undefined) {
    const state = parseIndex(raw, this.limits);
    if (this.isClosed || state.index.generation !== this.generation) throw closed();
    return state;
  }

  private async inspect<T>(select: (index: Index) => T): Promise<T> {
    if (this.isClosed) throw closed();
    const result = await this.storage.transact(false, (raw) => ({ value: select(this.current(raw).index) }));
    return result.value;
  }

  private async change(apply: (index: Index) => void, additions?: Blobs): Promise<number> {
    if (this.isClosed) throw closed();
    const result = await this.storage.transact(true, (raw) => {
      const { index, contents: previous } = this.current(raw);
      apply(index);
      const next = validateContents(index, this.limits);
      if (!Number.isSafeInteger(++index.revision)) throw quota("Workspace revision exhausted");
      const serialized = JSON.stringify(index);
      if (utf8.encode(serialized).length > maxIndexBytes) throw quota("Workspace metadata exceeds 4 MiB");
      const put: Blobs = new Map();
      for (const [id, bytes] of additions ?? []) if (!previous.has(id)) put.set(id, bytes);
      const remove = [...previous.keys()].filter((id) => !next.has(id));
      return { value: index.revision, change: { index: serialized, put, remove } };
    });
    return result.value;
  }

  private async verified(select: (index: Index) => Entry[]) {
    if (this.isClosed) throw closed();
    const { value, blobs } = await this.storage.transact(false, (raw) => {
      const { index } = this.current(raw);
      const tree = select(index);
      return { value: { revision: index.revision, tree }, read: tree };
    });
    const checked = new Set<string>();
    for (const [, size, key] of value.tree) {
      if (checked.has(key)) continue;
      const bytes = blobs.get(key);
      if (!bytes || size !== bytes.byteLength || (await digest(bytes)) !== key) throw corrupt();
      checked.add(key);
    }
    return { ...value, blobs };
  }

  private async readTree(select: (index: Index) => Entry[]): Promise<WorkspaceState> {
    const { revision, tree, blobs } = await this.verified(select);
    const files = new Map<string, Uint8Array>();
    for (const [path, , key] of tree) files.set(path, new Uint8Array(blobs.get(key)!));
    return { revision, files };
  }

  load(): Promise<WorkspaceState> {
    return this.readTree((index) => index.live);
  }

  async commit(expectedRevision: number, files: ReadonlyMap<string, Uint8Array>): Promise<number> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
      throw invalid("Invalid workspace revision");
    const tree: Entry[] = [],
      values: Uint8Array[] = [];
    let total = 0;
    for (const [path, data] of files) {
      if (!(data instanceof Uint8Array)) throw invalid("Workspace files must be Uint8Array values");
      total += data.byteLength;
      if (total > this.limits.maxBytes || tree.length >= this.limits.maxFiles)
        throw quota("Workspace exceeds file or byte limit");
      tree.push([validatePath(path), data.byteLength, ""]);
      values.push(new Uint8Array(data));
    }
    return this.replace(expectedRevision, tree, values);
  }

  private async replace(expectedRevision: number, tree: Entry[], values: Uint8Array[]): Promise<number> {
    const additions: Blobs = new Map();
    for (const [i, bytes] of values.entries()) {
      const key = await digest(bytes);
      if (tree[i][2] && tree[i][2] !== key) throw invalid("Snapshot content digest mismatch");
      tree[i][2] = key;
      additions.set(key, bytes);
    }
    return this.change((index) => {
      if (index.revision !== expectedRevision) throw conflict();
      index.live = tree;
    }, additions);
  }

  async read(path: string): Promise<Uint8Array> {
    validatePath(path);
    const state = await this.readTree((index) => {
      const entry = index.live.find(([name]) => path === name);
      if (!entry) throw new WorkspaceError("NOT_FOUND", "File does not exist");
      return [entry];
    });
    return state.files.get(path)!;
  }

  async readText(path: string): Promise<string> {
    return new TextDecoder().decode(await this.read(path));
  }

  async write(path: string, data: string | Uint8Array): Promise<void> {
    validatePath(path);
    if (typeof data !== "string" && !(data instanceof Uint8Array)) throw invalid("write accepts text or bytes");
    if (data.length > this.limits.maxBytes) throw quota("File exceeds maxBytes");
    const bytes = typeof data === "string" ? utf8.encode(data) : new Uint8Array(data);
    if (bytes.byteLength > this.limits.maxBytes) throw quota("File exceeds maxBytes");
    const key = await digest(bytes);
    await this.change(
      (index) => {
        index.live = index.live.filter(([name]) => path !== name);
        index.live.push([path, bytes.byteLength, key]);
      },
      new Map([[key, bytes]]),
    );
  }

  list(): Promise<FileInfo[]> {
    return this.inspect((index) =>
      index.live
        .map(([path, size]) => ({ path, size }))
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    );
  }

  async remove(path: string): Promise<void> {
    validatePath(path);
    await this.change((index) => {
      const entries = index.live.filter(([name]) => path !== name && !name.startsWith(path + "/"));
      if (entries.length === index.live.length)
        throw new WorkspaceError("NOT_FOUND", "File or folder does not exist");
      index.live = entries;
    });
  }

  async save(name: string): Promise<void> {
    snapshotName(name);
    await this.change((index) => {
      if (index.saved.some(([key]) => key === name))
        throw new WorkspaceError("EXISTS", "Snapshot name already exists");
      index.saved.push([name, index.live]);
    });
  }

  snapshots(): Promise<string[]> {
    return this.inspect((index) => index.saved.map(([key]) => key).sort());
  }

  async restore(name: string): Promise<void> {
    await this.change((index) => {
      index.live = findSnapshot(index, name);
    });
  }

  async discard(name: string): Promise<void> {
    await this.change((index) => {
      findSnapshot(index, name);
      index.saved = index.saved.filter(([key]) => key !== name);
    });
  }

  async exportSnapshot(name?: string): Promise<WorkspaceSnapshot> {
    const { tree, blobs } = await this.verified((index) =>
      name === undefined ? index.live : findSnapshot(index, name),
    );
    return {
      format: "truman.workspace/1",
      files: tree.map(([path, , sha256]) => ({ path, data: encode(blobs.get(sha256)!), sha256 })),
    };
  }

  async importSnapshot(snapshot: WorkspaceSnapshot, expectedRevision: number): Promise<number> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
      throw invalid("Invalid workspace revision");
    if (
      snapshot?.format !== "truman.workspace/1" ||
      Object.keys(snapshot).length !== 2 ||
      !Array.isArray(snapshot.files)
    )
      throw invalid("Unsupported workspace snapshot");
    if (snapshot.files.length > this.limits.maxFiles) throw quota("Too many workspace files");
    const tree: Entry[] = [],
      values: Uint8Array[] = [];
    let remaining = this.limits.maxBytes;
    for (const entry of snapshot.files) {
      const path = validatePath(entry?.path);
      const sha256 = entry.sha256;
      if (Object.keys(entry).length !== 3 || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256))
        throw invalid("Invalid snapshot entry");
      const bytes = decode(entry.data, remaining);
      remaining -= bytes.byteLength;
      tree.push([path, bytes.byteLength, sha256]);
      values.push(bytes);
    }
    return this.replace(expectedRevision, tree, values);
  }

  async fork(destination: Workspace = memoryWorkspace(this.limits), name?: string): Promise<Workspace> {
    if (destination === this) throw invalid("Fork into a different workspace");
    const source = await this.readTree((index) => (name === undefined ? index.live : findSnapshot(index, name)));
    await destination.commit(0, source.files);
    return destination;
  }

  async destroy(): Promise<void> {
    await this.change((index) => {
      index.generation = index.revision + 1;
      index.live = [];
      index.saved = [];
    });
    await this.close();
  }

  async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    this.storage.close();
  }
}

export function memoryWorkspace(options: WorkspaceOptions = {}): Workspace {
  return new StoredWorkspace(memoryStorage(), workspaceLimits(options));
}
