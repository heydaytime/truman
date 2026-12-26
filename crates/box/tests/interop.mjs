import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { sqliteWorkspace } from "../../../boxes/dist/workspace/node.js";

const binary = process.env.TRUMAN_BOX_BIN ||
  fileURLToPath(new URL("../../../target/debug/truman-box", import.meta.url));

test("Rust and Node share SQLite revisions, snapshots, binary files and tombstones", async t => {
  const dir = mkdtempSync(join(tmpdir(), "truman-box-interop-"));
  const db = join(dir, "from-node.db");
  const fork = join(dir, "fork.db");
  const handles = [];
  t.after(async () => {
    for (const handle of handles) await handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const open = path => {
    const ws = sqliteWorkspace(path);
    handles.push(ws);
    return ws;
  };
  const command = (path, args, input, reject = false) => {
    const result = spawnSync(binary, [path, ...args], { input, maxBuffer: 32 * 1024 * 1024 });
    if (result.error) throw result.error;
    if (reject) {
      assert.equal(result.status, 1);
      return result.stderr.toString();
    }
    assert.equal(result.status, 0, result.stderr.toString());
    return result.stdout;
  };
  const ws = open(db);
  const binaryData = Uint8Array.from({ length: 600_000 }, (_, i) => i % 251);
  await ws.write("inputs/δ", binaryData);
  await ws.write("empty", "");
  await ws.save("source");
  assert.deepEqual(command(db, ["read", "inputs/δ"]), Buffer.from(binaryData));
  const before = await ws.load();
  const script = 'const v=read("inputs/δ",{bytes:true}); write("output", v.slice(0,3)); console.log(v.length)';
  const receipt = JSON.parse(command(db, ["run"], script));
  assert.equal(receipt.output, "600000");
  assert.equal(receipt.revision, before.revision + 1);
  assert.ok(receipt.fuelUsed > 0);
  assert.deepEqual(await ws.read("output"), binaryData.slice(0, 3));
  await assert.rejects(ws.commit(before.revision, before.files), { code: "CONFLICT" });
  command(db, ["snapshot", "result"]);
  await ws.restore("source");
  assert.deepEqual(await ws.snapshots(), ["result", "source"]);
  const snapshot = JSON.parse(command(db, ["export", "result"]));
  await ws.importSnapshot(snapshot, (await ws.load()).revision);
  command(db, ["fork", fork, "source"]);
  const copy = open(fork);
  assert.deepEqual((await copy.load()).files, before.files);
  assert.deepEqual(await copy.snapshots(), []);
  command(fork, ["import", "1"], JSON.stringify(await ws.exportSnapshot()));
  assert.deepEqual((await copy.load()).files, (await ws.load()).files);
  assert.match(command(fork, ["import", "1"], JSON.stringify(snapshot), true), /revision/);
  command(fork, ["write", "bytes"], binaryData);
  assert.deepEqual(await copy.read("bytes"), binaryData);
  command(db, ["destroy"]);
  await assert.rejects(ws.write("new", "stale"), { code: "CLOSED" });
  const next = open(db);
  assert.deepEqual(await next.list(), []);
  await next.write("kept", "yes");
  command(db, ["remove", "kept"]);
  assert.deepEqual(JSON.parse(command(db, ["list"])).files, []);
  await next.destroy();
  assert.ok(JSON.parse(command(db, ["list"])).revision > before.revision);
});
