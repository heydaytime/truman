import { Box, Sandbox, type BoxOptions, type SandboxOptions } from "./box.js";
import { type ScriptEngine } from "./engine.js";
import { Planner, Task, type Handler, type TaskOptions } from "./planner.js";
export * from "./workspace/index.js";
export * from "./agent.js";
export * from "./planner.js";
export * from "./learning.js";
export * from "./regression.js";
export * from "./calibration.js";
export { CompactPredictor } from "./compact.js";
export * from "./box.js";
export type { ScriptEngine, EngineOptions } from "./engine.js";
export type { PoolOptions, WorkerOptions } from "./pool.js";
export type { Tool, ToolContext, Grants, CallRecord } from "./capabilities.js";
export type { EngineRequest, EngineResult, ToolCall } from "./protocol.js";
export { taskTool } from "./capabilities.js";
export { verifiedModule } from "./common.js";

/** A host owns engine resources. The application owns workspace lifetime and grants. */
export class Truman {
  readonly #engines: ScriptEngine[];
  readonly planner: Planner;
  readonly #shutdown = new AbortController();
  readonly #handlers = new Set<Handler>();
  constructor(planner: Planner, engines: ScriptEngine[]) {
    this.#engines = [...engines];
    this.planner = planner;
  }
  #ready() {
    if (this.#shutdown.signal.aborted) throw new Error("Truman closed");
  }
  box(options: Omit<BoxOptions, "engines" | "planner" | "shutdown">): Box {
    this.#ready();
    return new Box({
      ...options,
      planner: this.planner,
      engines: this.#engines,
      shutdown: this.#shutdown.signal,
    });
  }
  sandbox(options: Omit<SandboxOptions, "engines" | "planner" | "shutdown"> = {}): Sandbox {
    this.#ready();
    return new Sandbox({
      ...options,
      planner: this.planner,
      engines: this.#engines,
      shutdown: this.#shutdown.signal,
    });
  }
  task(handlers: Handler[], options?: TaskOptions) {
    this.#ready();
    const task = new Task(this.planner, handlers, options, this.#shutdown.signal);
    for (const h of handlers) if (h.close) this.#handlers.add(h);
    return task;
  }
  async close() {
    this.#shutdown.abort(new DOMException("Truman closed", "AbortError"));
    await Promise.all([...this.#engines, ...this.#handlers].map((e) => e.close?.()));
    this.#handlers.clear();
  }
}

export { scriptHandler, type ScriptRequest, type ScriptService } from "./script.js";
