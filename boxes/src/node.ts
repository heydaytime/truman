import { hash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { availableParallelism, freemem } from "node:os";
import { Truman, Planner, verifiedModule } from "./index.js";
import type { Candidate } from "./planner.js";
import { pool, taskPool, type WorkerOptions, type PoolOptions, type CreateThread } from "./pool.js";
import { routerDigest, interpreterDigest } from "./digests.mjs";
import { DensePredictor } from "./compact.js";

export * from "./index.js";
export { NodeMachine, MachineReports } from "./machine.js";
export { NeuralPredictor, type NeuralOptions } from "./neural.js";
export { RoutingDatabase, writeRoutingSession } from "./routing-db.js";
export { httpTool, type HttpOptions } from "./http.js";
export { sqliteWorkspace } from "./workspace/node.js";

/** In-process inference with private task, machine and implementation embeddings. */
export class ProjectPredictor extends DensePredictor {
  constructor(data: unknown) {
    super(data, (id) => hash("sha256", id));
  }
}

const spawn: CreateThread = (receive, fail) => {
  const worker = new Worker(new URL("./node-worker.js", import.meta.url), { env: {}, execArgv: [] });
  let stopped = false;
  worker.on("message", receive);
  worker.on("error", fail);
  worker.on("messageerror", fail);
  worker.on("exit", (code) => {
    if (!stopped) fail(new Error(`Worker exited (${code})`));
  });
  return {
    send(msg) {
      worker.postMessage(msg);
    },
    async stop() {
      stopped = true;
      await worker.terminate();
    },
  };
};

export function nodeEngine(module: WebAssembly.Module, options: PoolOptions = {}) {
  return pool(module, { workers: Math.min(4, availableParallelism()), ...options }, spawn);
}

export function workerHandler(profile: Candidate, module: WebAssembly.Module, options: WorkerOptions = {}) {
  return taskPool(profile, module, options, spawn);
}

export function nodeResources() {
  return { cpus: availableParallelism(), memoryMiB: Math.floor(freemem() / 1048576) };
}

export async function createTruman(options: PoolOptions = {}) {
  const [router, interpreter] = await Promise.all([
    readFile(new URL("./router.wasm", import.meta.url)).then((data) =>
      verifiedModule(new Uint8Array(data), routerDigest),
    ),
    readFile(new URL("./quickjs.wasm", import.meta.url)).then((data) =>
      verifiedModule(new Uint8Array(data), interpreterDigest),
    ),
  ]);
  return new Truman(new Planner(router), [nodeEngine(interpreter, options)]);
}
