// Check both the actual dependency bytes and the transformation. Never
// overwrite the approved runtime while verifying a package upgrade.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const directory = import.meta.dirname;
const base = resolve(directory, "../../node_modules/quickjs-wasi");
const input = join(base, "quickjs.wasm");
const artifact = join(directory, "quickjs.wasm");
const hash = path => createHash("sha256").update(readFileSync(path)).digest("hex");
assert.equal(JSON.parse(readFileSync(join(base, "package.json"), "utf8")).version, "3.6.0");
assert.equal(hash(input), "b006d95d9475edf7c6648cc3eb391d3b780efdd99022fbfbb470f2359da460ff");
assert.equal(hash(artifact), "c83c95f24e36e586da60b1bd9cec48949d772d6c2e38a4f79ea90f95fb3b205b");

const target = resolve(directory, "../../../target");
mkdirSync(target, { recursive: true });
const scratch = mkdtempSync(join(target, "quickjs-check-"));
try {
  const generated = join(scratch, "quickjs.wasm");
  execFileSync("cargo", [
    "run", "--quiet", "--locked", "--jobs", "2",
    "--manifest-path", join(directory, "meter/Cargo.toml"), "--target-dir", join(scratch, "build"),
    "--", input, generated, "1073741824",
  ], { stdio: "inherit" });
  assert.ok(readFileSync(artifact).equals(readFileSync(generated)), "Metered QuickJS artifact differs");
  console.log("Verified metered QuickJS", hash(artifact));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
