import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { localWorker } from "../test/platforms.mjs";

export function openWorkerFixture() {
  const kernel = execFileSync("rustc", [
    "--edition=2024", "--crate-type=cdylib", "--target=wasm32-unknown-unknown",
    "-C", "panic=abort", "-O", fileURLToPath(new URL("./kernel.rs", import.meta.url)), "-o", "-",
  ]);
  assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(kernel)), []);
  return localWorker('export {default,WorkspaceDO} from "../bench/edge-worker.mjs";', {
    "kernel.wasm": kernel,
  });
}
