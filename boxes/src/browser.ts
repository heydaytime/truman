import { Truman, Planner, verifiedModule } from "./index.js";
import type { Candidate } from "./planner.js";
import { pool, taskPool, type WorkerOptions, type PoolOptions, type CreateThread } from "./pool.js";
import { routerDigest, interpreterDigest } from "./digests.mjs";
export * from "./index.js";
export { browserWorkspace } from "./workspace/browser.js";

function spawn(workerURL?: URL): CreateThread {
  return (receive, fail) => {
    const worker = new Worker(workerURL ?? new URL("./browser-worker.js", import.meta.url), {
      type: "module",
    });
    worker.onmessage = ({ data }) => receive(data);
    worker.onerror = (event) => fail(new Error(event.message || "Script worker failed"));
    worker.onmessageerror = () => fail(new Error("Invalid worker response"));
    return {
      send(msg) {
        worker.postMessage(msg);
      },
      async stop() {
        worker.terminate();
      },
    };
  };
}

export function browserEngine(module: WebAssembly.Module, options: PoolOptions & { workerURL?: URL } = {}) {
  return pool(module, options, spawn(options.workerURL));
}

export function workerHandler(
  profile: Candidate,
  module: WebAssembly.Module,
  options: WorkerOptions & { workerURL?: URL } = {},
) {
  return taskPool(profile, module, options, spawn(options.workerURL));
}

export async function createTruman(options: PoolOptions & { assets?: URL } = {}) {
  const dir = options.assets ?? new URL(".", import.meta.url);
  async function load(name: string, digest: string) {
    const r = await fetch(new URL(name, dir), { credentials: "omit", redirect: "error" });
    if (!r.ok) throw new Error(`Unable to load ${name} (${r.status})`);
    return verifiedModule(new Uint8Array(await r.arrayBuffer()), digest);
  }
  const [router, interpreter] = await Promise.all([
    load("router.wasm", routerDigest),
    load("quickjs.wasm", interpreterDigest),
  ]);
  return new Truman(new Planner(router), [
    browserEngine(interpreter, { ...options, workerURL: new URL("browser-worker.js", dir) }),
  ]);
}
