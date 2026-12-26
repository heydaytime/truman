import { Truman, Planner } from "./index.js";
import { verifiedBytes } from "./common.js";
import type { Candidate } from "./planner.js";
import { pool, taskPool, type WorkerOptions, type PoolOptions, type CreateThread } from "./pool.js";
import { routerDigest, interpreterDigest, workerDigest } from "./digests.mjs";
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

/** Owns the worker script so a new thread can start even after going offline. */
export class BrowserTruman extends Truman {
  readonly #workerURL: URL;
  readonly #owned: boolean;
  constructor(
    router: WebAssembly.Module,
    interpreter: WebAssembly.Module,
    worker: Blob | URL,
    options: PoolOptions,
  ) {
    const workerURL = worker instanceof URL ? worker : new URL(URL.createObjectURL(worker));
    try {
      super(new Planner(router), [browserEngine(interpreter, { ...options, workerURL })]);
    } catch (error) {
      if (worker instanceof Blob) URL.revokeObjectURL(workerURL.href);
      throw error;
    }
    this.#workerURL = workerURL;
    this.#owned = worker instanceof Blob;
  }

  workerHandler(profile: Candidate, module: WebAssembly.Module, options: WorkerOptions = {}) {
    return workerHandler(profile, module, { ...options, workerURL: this.#workerURL });
  }

  override async close() {
    try {
      await super.close();
    } finally {
      if (this.#owned) URL.revokeObjectURL(this.#workerURL.href);
    }
  }
}

export async function createTruman(options: PoolOptions & { assets?: URL; workerURL?: URL } = {}) {
  const dir = options.assets ?? new URL(".", import.meta.url);
  async function load(name: string, digest: string) {
    const r = await fetch(new URL(name, dir), { credentials: "omit", redirect: "error" });
    if (!r.ok) throw new Error(`Unable to load ${name} (${r.status})`);
    return verifiedBytes(new Uint8Array(await r.arrayBuffer()), digest);
  }
  const [router, interpreter, worker] = await Promise.all([
    load("router.wasm", routerDigest).then((bytes) => WebAssembly.compile(bytes)),
    load("quickjs.wasm", interpreterDigest).then((bytes) => WebAssembly.compile(bytes)),
    options.workerURL ??
      load("browser-worker.js", workerDigest).then((bytes) => new Blob([bytes], { type: "text/javascript" })),
  ]);
  return new BrowserTruman(router, interpreter, worker, options);
}
