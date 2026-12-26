import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { memoryWorkspace, validatePath, WorkspaceError } from "../dist/workspace/index.js";
import { sqliteWorkspace } from "../dist/workspace/node.js";

const bytes = (text) => new TextEncoder().encode(text);
const error = (code) => (e) => e instanceof WorkspaceError && e.code === code;

function database(t) {
  const folder = mkdtempSync(join(tmpdir(), "truman-workspace-"));
  const path = join(folder, "workspace.db");
  const handles = [];
  t.after(async () => {
    for (const handle of handles) await handle.close();
    rmSync(folder, { force: true, recursive: true });
  });
  return {
    path,
    open(options) {
      const handle = sqliteWorkspace(path, options);
      handles.push(handle);
      return handle;
    },
  };
}

test("paths are canonical UTF-8 and cannot traverse directories", () => {
  for (const path of [
    undefined,
    {},
    "",
    ".",
    "..",
    "/root",
    "./x",
    "foo/../bar",
    "foo//bar",
    "foo/.",
    "a/",
    "a\\b",
    "D:report",
    "\x00",
    "x\ny",
    "\u007f",
    "\ud800",
    "💾".repeat(257),
  ]) {
    assert.throws(() => validatePath(path), error("INVALID"));
  }
  for (const path of [".file", "a/b", "Δ/日記", "__proto__", "💾".repeat(256)])
    assert.equal(validatePath(path), path);
});

test("invalid limits fail when opening a workspace", () => {
  for (const limit of [null, undefined, 1.2, -1, NaN, Infinity, "2", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => memoryWorkspace({ maxBytes: limit }), error("INVALID"));
  }
});

for (const [label, create] of [
  ["memory", (t, options) => memoryWorkspace(options)],
  ["sqlite", (t, options) => database(t).open(options)],
]) {
  test(label + " isolates byte buffers on write, read, commit, and load", async (t) => {
    const ws = create(t);
    assert.deepEqual(await ws.load(), { revision: 0, files: new Map() });
    const data = Buffer.from("hello");
    const writing = ws.write("input", data);
    data.fill(0);
    await writing;
    const first = await ws.read("input");
    first.fill(0);
    assert.equal(await ws.readText("input"), "hello");

    const { revision, files } = await ws.load();
    files.set("input", bytes("world"));
    files.set("empty", new Uint8Array());
    files.set("dup", files.get("input"));
    const committing = ws.commit(revision, files);
    files.get("input").fill(0);
    files.clear();
    assert.equal(await committing, 2);
    assert.deepEqual(await ws.list(), [
      { path: "dup", size: 5 },
      { path: "empty", size: 0 },
      { path: "input", size: 5 },
    ]);
    const state = await ws.load();
    state.files.get("dup").fill(0);
    assert.deepEqual(state.files.get("input"), bytes("world"));
    assert.equal(await ws.readText("dup"), "world");
    assert.equal(await ws.readText("empty"), "");
    assert.equal(await ws.commit(state.revision, new Map()), 3);
    assert.deepEqual(await ws.list(), []);
  });

  test(label + " rejects file/folder collisions in either insertion order", async (t) => {
    const ws = create(t);
    await ws.write("docs/a", "a");
    await ws.write("docs/a.txt", "b");
    await ws.write("docs/sub/b", "c");
    await ws.write("other", "d");
    await assert.rejects(ws.write("docs", "bad"), error("INVALID"));
    await assert.rejects(ws.write("docs/a/b", "bad"), error("INVALID"));
    const state = await ws.load();
    await assert.rejects(
      ws.commit(
        state.revision,
        new Map([
          ["docs/a/b", bytes("x")],
          ["docs/a", bytes("y")],
        ]),
      ),
      error("INVALID"),
    );
    await assert.rejects(ws.commit(state.revision, new Map([["../x", bytes("x")]])), error("INVALID"));
    await assert.rejects(ws.commit(state.revision, new Map([["x", "text"]])), error("INVALID"));
    assert.deepEqual(await ws.load(), state);
    await ws.remove("docs");
    assert.deepEqual(await ws.list(), [{ path: "other", size: 1 }]);
    await assert.rejects(ws.remove("docs"), error("NOT_FOUND"));
    await assert.rejects(ws.read("docs/a"), error("NOT_FOUND"));
  });

  test(label + " prevents stale commits after restore and recovers snapshot storage", async (t) => {
    const ws = create(t, { maxBytes: 6, maxFiles: 2, maxSnapshots: 2 });
    await ws.write("a", "abc");
    await ws.save("one");
    await ws.write("a", "def");
    await ws.save("two");
    const stale = await ws.load();
    await assert.rejects(ws.save("one"), error("EXISTS"));
    await assert.rejects(ws.save("three"), error("QUOTA"));
    await assert.rejects(ws.save("../one"), error("INVALID"));
    await assert.rejects(ws.write("b", "x"), error("QUOTA"));
    assert.deepEqual(await ws.load(), stale);
    await ws.restore("one");
    assert.equal(await ws.readText("a"), "abc");
    await ws.restore("two");
    await assert.rejects(ws.commit(stale.revision, stale.files), error("CONFLICT"));
    assert.deepEqual(await ws.snapshots(), ["one", "two"]);
    await ws.discard("one");
    assert.deepEqual(await ws.snapshots(), ["two"]);
    await assert.rejects(ws.restore("one"), error("NOT_FOUND"));
    await ws.write("b", "ghi");
    await assert.rejects(ws.write("empty", ""), error("QUOTA"));
    await assert.rejects(ws.write("b", "💾"), error("QUOTA"));
    assert.equal(await ws.readText("b"), "ghi");
    await assert.rejects(
      ws.commit((await ws.load()).revision, new Map([["a", bytes("toolarge")]])),
      error("QUOTA"),
    );
  });

  test(label + " caps file counts and logical bytes even for identical content", async (t) => {
    const ws = create(t, { maxBytes: 4, maxFiles: 2, maxSnapshots: 0 });
    await ws.write("a", "💾");
    await assert.rejects(ws.write("b", "💾"), error("QUOTA"));
    await ws.write("b", "");
    await assert.rejects(ws.save("x"), error("QUOTA"));
    await assert.rejects(ws.write("c", ""), error("QUOTA"));
    await assert.rejects(
      ws.commit(
        2,
        new Map([
          ["a", bytes("💾")],
          ["b", bytes("💾")],
        ]),
      ),
      error("QUOTA"),
    );
    assert.deepEqual(await ws.list(), [
      { path: "a", size: 4 },
      { path: "b", size: 0 },
    ]);
  });

  test(label + " exports and forks clean file trees without saved copies or credentials", async (t) => {
    const ws = create(t);
    const data = Uint8Array.from({ length: 513 * 1024 + 17 }, (_, i) => i % 253);
    await ws.write("images/圖", data);
    await ws.write("empty", "");
    await ws.save("clean");
    await ws.remove("images");
    const snapshot = await ws.exportSnapshot("clean");
    assert.deepEqual(Object.keys(snapshot).sort(), ["files", "format"]);
    const copy = memoryWorkspace();
    await copy.importSnapshot(JSON.parse(JSON.stringify(snapshot)), 0);
    assert.deepEqual(await copy.read("images/圖"), data);
    assert.deepEqual(await copy.snapshots(), []);
    const fork = await ws.fork(undefined, "clean");
    assert.deepEqual(await fork.read("images/圖"), data);
    await fork.write("a", "fork specific");
    assert.deepEqual(await ws.list(), [{ path: "empty", size: 0 }]);
    await assert.rejects(ws.fork(copy), error("CONFLICT"));
    await assert.rejects(ws.importSnapshot(snapshot, 0), error("CONFLICT"));
    await ws.importSnapshot(snapshot, (await ws.load()).revision);
    assert.deepEqual(await ws.read("images/圖"), data);
    await fork.destroy();
    await copy.destroy();
  });

  test(label + " invalid archives cannot make partial changes", async (t) => {
    const ws = create(t, { maxBytes: 4 });
    await ws.write("x", "ok");
    const { revision } = await ws.load();
    const good = await ws.exportSnapshot();
    const [entry] = good.files;
    for (const bad of [
      null,
      { ...good, format: "truman.workspace/2" },
      { ...good, files: {} },
      { ...good, permissions: [] },
      { ...good, files: [entry, entry] },
      { ...good, files: [null] },
      ...[
        { path: "/bad" },
        { sha256: "" },
        { sha256: "wrong" },
        { data: "????" },
        { data: "YWJj" },
        { data: "Zm8" },
        { metadata: {} },
      ].map((change) => ({ ...good, files: [{ ...entry, ...change }] })),
    ])
      await assert.rejects(ws.importSnapshot(bad, revision), error("INVALID"));
    const huge = { ...good, files: [{ ...entry, data: btoa("abcd!") }] };
    await assert.rejects(ws.importSnapshot(huge, revision), error("QUOTA"));
    assert.equal((await ws.load()).revision, revision);
    assert.equal(await ws.readText("x"), "ok");
  });

  test(label + " snapshots are captured before asynchronous verification starts", async (t) => {
    const ws = create(t);
    await ws.write("first", "x");
    await ws.write("second", "y");
    const snapshot = await ws.exportSnapshot();
    const copy = memoryWorkspace();
    const pending = copy.importSnapshot(snapshot, 0);
    snapshot.files[0].sha256 = "";
    snapshot.files[1].path = "changed";
    snapshot.files.length = 0;
    await pending;
    assert.deepEqual(await copy.list(), await ws.list());
    await copy.close();
  });

  test(label + " compare-and-swap admits just one writer and invalidates closed handles", async (t) => {
    const ws = create(t);
    const attempts = Array.from({ length: 12 }, (_, i) => ws.commit(0, new Map([["id", bytes(String(i))]])));
    const results = await Promise.allSettled(attempts);
    assert.equal(results.filter((r) => r.status === "fulfilled" && r.value === 1).length, 1);
    assert.equal(results.filter((r) => r.status === "rejected" && error("CONFLICT")(r.reason)).length, 11);
    await ws.close();
    await ws.close();
    await assert.rejects(ws.load(), error("CLOSED"));
    await assert.rejects(ws.write("x", "y"), error("CLOSED"));
    await assert.rejects(ws.destroy(), error("CLOSED"));
  });
}

test("SQLite persists revisions and snapshots across closes and prevents resurrection after destroy", async (t) => {
  const db = database(t);
  const a = db.open(),
    b = db.open();
  await a.write("secret", "x");
  await a.save("before");
  await a.write("secret", "y");
  const old = await b.load();
  await a.close();
  const reopened = db.open();
  assert.deepEqual(await reopened.load(), old);
  await reopened.restore("before");
  assert.equal(await reopened.readText("secret"), "x");
  await reopened.destroy();
  await assert.rejects(reopened.load(), error("CLOSED"));
  const next = db.open();
  const empty = await next.load();
  assert.ok(empty.revision > old.revision);
  assert.deepEqual(empty.files, new Map());
  assert.deepEqual(await next.snapshots(), []);
  await assert.rejects(next.commit(old.revision, old.files), error("CONFLICT"));
  await next.write("new", "z");
  await assert.rejects(b.read("new"), error("CLOSED"));
  await assert.rejects(b.destroy(), error("CLOSED"));
  await assert.rejects(b.write("new", "stale"), error("CLOSED"));
  assert.equal(await next.readText("new"), "z");
});

test("SQLite independent handles cannot lose updates", async (t) => {
  const db = database(t);
  const a = db.open(),
    b = db.open();
  await Promise.all([a.write("first", "hello"), b.write("second", "world")]);
  const [one, two] = await Promise.all([a.load(), b.load()]);
  one.files.set("a", bytes("a"));
  two.files.set("b", bytes("b"));
  const results = await Promise.allSettled([a.commit(one.revision, one.files), b.commit(two.revision, two.files)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.filter((r) => r.status === "rejected" && error("CONFLICT")(r.reason)).length, 1);
  assert.deepEqual(await a.load(), await b.load());
  assert.equal((await a.list()).length, 3);
});

test("SQLite write failure rolls back deleted and partially inserted chunks", async (t) => {
  const db = database(t),
    ws = db.open();
  await ws.write("x", "original");
  const admin = new DatabaseSync(db.path);
  try {
    admin.exec(
      "CREATE TRIGGER fault BEFORE INSERT ON truman_chunk WHEN NEW.n = 1 BEGIN SELECT RAISE(ABORT, 'write failed'); END;",
    );
    await assert.rejects(ws.write("x", new Uint8Array(300_000)), /write failed/);
    assert.equal(await ws.readText("x"), "original");
    assert.equal((await ws.load()).revision, 1);
    assert.equal(admin.prepare("SELECT count(*) AS n FROM truman_chunk").get().n, 1);
    admin.exec("DROP TRIGGER fault");
    await ws.write("x", "recovered");
    assert.equal(await ws.readText("x"), "recovered");
  } finally {
    admin.close();
  }
});

test("SQLite detects stored content corruption", async (t) => {
  const db = database(t),
    ws = db.open();
  await ws.write("x", "hello");
  const admin = new DatabaseSync(db.path);
  try {
    admin.exec("UPDATE truman_chunk SET data=zeroblob(5)");
    await assert.rejects(ws.read("x"), error("CORRUPT"));
    admin.exec("DELETE FROM truman_chunk");
    await assert.rejects(ws.load(), error("CORRUPT"));
  } finally {
    admin.close();
  }
});

test("SQLite validates catalog and quota before metadata reads and mutation", async (t) => {
  const db = database(t),
    ws = db.open();
  await ws.write("input", "hello");
  await ws.save("good");
  assert.throws(() => db.open({ maxBytes: 4 }), error("QUOTA"));
  assert.throws(() => db.open({ maxSnapshots: 0 }), error("QUOTA"));
  const admin = new DatabaseSync(db.path);
  try {
    const get = admin.prepare("SELECT body FROM truman_workspace WHERE id=1");
    const set = admin.prepare("UPDATE truman_workspace SET body=? WHERE id=1");
    const good = JSON.parse(get.get().body);
    const [entry] = good.live;
    for (const patch of [
      { live: [entry, entry] },
      { live: [null] },
      { saved: [[null]] },
      { version: 2 },
      { revision: -1 },
      { saved: [...good.saved, ...good.saved] },
      { saved: [["bad", [["../secret", 5, entry[2]]]]] },
      { live: [entry, ["input/inner", 5, entry[2]]] },
      { live: [["x", 1, entry[2]]] },
      { live: [["x", -1, entry[2]]] },
      { live: [["x", 1, "not-a-digest"]] },
      { limits: {} },
    ]) {
      const raw = JSON.stringify({ ...good, ...patch });
      set.run(raw);
      assert.throws(() => db.open(), error("CORRUPT"));
      await assert.rejects(ws.list(), error("CORRUPT"));
      await assert.rejects(ws.write("x", "x"), error("CORRUPT"));
      assert.equal(get.get().body, raw);
    }
    set.run(JSON.stringify(good) + " ".repeat(4 * 1024 * 1024));
    await assert.rejects(ws.load(), error("CORRUPT"));
    set.run(JSON.stringify(good));
    assert.equal(await ws.readText("input"), "hello");
  } finally {
    admin.close();
  }
});
