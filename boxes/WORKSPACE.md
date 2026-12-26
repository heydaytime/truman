# Workspaces

A workspace is a set of named byte files with a monotonically increasing revision. It can be used without any interpreter, worker or account. A Box reads a revision at the start of a run and commits the resulting files together on success.

```js
import { sqliteWorkspace } from "@truman/box/node";

const workspace = sqliteWorkspace("./analysis.db", { maxBytes: 8 * 1024 * 1024 });
try {
  await workspace.write("inputs/sales.csv", "north,20\nsouth,22\n");
  await workspace.save("before");
  const { revision, files } = await workspace.load();
  files.set("answer.txt", new TextEncoder().encode("42"));
  await workspace.commit(revision, files);
  console.log(await workspace.readText("answer.txt"));
} finally {
  await workspace.close();
}
```

## Choosing storage

| Export | Open a workspace | Lifetime |
| --- | --- | --- |
| `@truman/box/workspace` | `memoryWorkspace(options)` | Until close or process exit |
| `@truman/box/node` | `sqliteWorkspace(path, options)` | One private SQLite file, Node 24+ |
| `@truman/box/cloudflare` | `durableWorkspace(ctx.storage, options)` | One SQLite-backed Durable Object per workspace |
| `@truman/box/browser` | `await browserWorkspace(name, options)` | Origin-scoped IndexedDB in a secure context |

The host application authenticates the customer, selects a workspace and owns its storage. Assign separate files, object IDs or browser database names per customer and workspace. Never pass a guest-selected host filesystem path. Browser data can be evicted or deleted and can be accessed by other scripts on that origin. An application's same-origin JavaScript is trusted. The browser adapter writes locally and performs no synchronization.

## File API

- `write(path, textOrBytes)` replaces a file. `read(path)` returns a private byte array and `readText(path)` decodes it as UTF-8. Empty files are valid. `list()` returns all files sorted by path, each with `path` and byte `size`. Directories are implicit.
- `remove(path)` deletes a file or the entire subtree beneath a folder. A file cannot contain children. Names are case-sensitive. Paths must be relative, at most 1,024 UTF-8 bytes and free of empty parts, dot segments, drive prefixes, backslashes and control codes.
- `load()` returns a detached `Map<string, Uint8Array>` and revision. `commit(expectedRevision, files)` replaces the whole file tree and returns its new revision. Every mutation advances the revision, including snapshot operations. Concurrent writers targeting the same revision cannot both commit. A `WorkspaceError` with code `CONFLICT` requires a deliberate reload and reconciliation. Truman never repeats external effects for you.
- `save(name)` creates a named snapshot. Names start with an ASCII letter or digit and can contain letters, digits, dots, underscores and hyphens up to 128 characters. `snapshots()` lists names. `restore(name)` replaces the live tree with a saved version while keeping the snapshot. `discard(name)` releases its reference.
- `fork(destination?, name?)` copies the live tree or a named snapshot into a new revision-zero workspace. The default destination is in memory. The fork is independent and has no saved snapshots.
- `close()` releases the handle. `destroy()` atomically clears all current and saved files, invalidates existing handles and closes the caller. Persistent stores retain a revision marker so a stale writer cannot resurrect deleted data. Removing files outside the API discards this protection. For retention and physical erasure, manage the database, its journal, and backups under the host's storage policy.

## Transfer

```js
const archive = await source.exportSnapshot("reviewed");
const { revision } = await destination.load();
await destination.importSnapshot(archive, revision);
```

Transfer is explicit. The JSON archive has `format: "truman.workspace/1"` and a `files` array with one `{path, data, sha256}` entry per live file. Data uses standard padded base64 and each digest is lowercase hexadecimal over the raw bytes. Import validates names, sizes, duplicate paths, digests, revision and quota before atomically replacing the destination's live tree. Its saved snapshots remain. Only file contents and paths travel. Any secret written to a file travels too. Checksums detect corruption. Authenticate the sender and transport independently. Quiesce writers when handing off authority between hosts, since this operation copies data without transferring writer ownership.

## Bounds and consistency

Default limits are `maxBytes: 16 * 1024 * 1024`, `maxFiles: 1024` and `maxSnapshots: 16`. The byte limit applies both to the sum of live file sizes and to distinct retained contents across the live tree and snapshots. Identical contents within one workspace share storage. Serialized metadata has a separate 4 MiB cap. These are logical quotas. Database allocation, journal and backup space require additional disk. Use consistent host-side limits across all handles.

File data is content-addressed using SHA-256. SQLite stores chunks up to 256 KiB, indexed by digest and sequence. All edits to the catalog, retained data and revision happen in one storage transaction. File contents are verified on read. A whole-tree load, a Box run or an export materializes the selected data in memory. Size quotas for the copies and runtime overhead your host can afford. This API targets bounded workspaces.

The SQL adapters share a format. `truman_workspace` contains one row with `id=1` and `body` holding the versioned JSON catalog. Its `live` entries are tuples of path, byte length and digest. Its `saved` entries pair snapshot names with equivalent file trees. `generation` changes on destruction. `truman_chunk(digest,n,data)` stores content starting at index zero. An empty file requires no chunk rows. Use the snapshot API for transfers.
