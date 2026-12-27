import { Timings } from "./history.js";
import { broker, grants, type Grants, type CallRecord } from "./capabilities.js";
import { cancellable, deadline, integer, elapsed, utf8, MiB } from "./common.js";
import type { ScriptEngine } from "./engine.js";
import type { Constraints, Decision, Planner, RunOptions } from "./planner.js";
import type { EngineRequest, EngineResult } from "./protocol.js";
import { memoryWorkspace, validatePath, type Workspace } from "./workspace/index.js";

export type Limits = EngineRequest["limits"];
export interface SandboxOptions {
  planner: Planner;
  engines: ScriptEngine[];
  limits?: Partial<Limits>;
  policy?: Constraints;
  tools?: Grants;
  /** Close every active invocation when its host shuts down. */
  shutdown?: AbortSignal;
}
export interface BoxOptions extends SandboxOptions {
  workspace: Workspace;
  /** Maximum number of accepted runs, including the active one. */
  capacity?: number;
}
export interface ScriptOptions extends RunOptions {
  workUnits?: number;
  /** App-supplied class of equivalent workloads. Omit for unrelated scripts. */
  workload?: string;
  /** Optionally narrow the configured grants. */
  tools?: string[];
}
export interface Receipt {
  id: string;
  decision: Decision;
  calls: CallRecord[];
  fuelUsed?: number;
  elapsedMs: number;
  outputBytes: number;
}
export interface Run extends Receipt {
  output: string;
  revision: number;
}
export interface HistoryEntry {
  id: string;
  status: "committed" | "failed" | "cancelled";
  elapsedMs: number;
  calls: CallRecord[];
  decision?: Decision;
  revision?: number;
}
const defaultLimits: Limits = {
  memoryMiB: 32,
  timeoutMs: 10_000,
  fuel: 1_000_000_000,
  storageBytes: 16 * MiB,
  outputBytes: 64 * 1024,
  maxToolBytes: MiB,
  maxCalls: 32,
  maxFiles: 1024,
};

function budgets(options: SandboxOptions, storage: number): Limits {
  const configured = options.limits ?? {};
  const limits = { ...defaultLimits, storageBytes: storage, ...configured };
  for (const k of Object.keys(configured))
    if (!Object.hasOwn(defaultLimits, k)) throw new Error(`Unknown limit ${k}`);
  integer("memoryMiB", limits.memoryMiB, 1, 1024);
  integer("fuel", limits.fuel, 1, Number.MAX_SAFE_INTEGER);
  integer("timeoutMs", limits.timeoutMs, 1, 2_147_483_647);
  integer("storageBytes", limits.storageBytes, 0, storage);
  integer("outputBytes", limits.outputBytes, 0, 16 * MiB);
  integer("maxToolBytes", limits.maxToolBytes, 0, 16 * MiB);
  integer("maxCalls", limits.maxCalls, 0, 1024);
  integer("maxFiles", limits.maxFiles!, 0, 1024);
  const deadlineMs = options.policy?.deadlineMs;
  if (deadlineMs !== undefined)
    limits.timeoutMs = Math.min(limits.timeoutMs, integer("deadlineMs", deadlineMs, 1, 2_147_483_647));
  return Object.freeze(limits);
}

function checkFiles(files: Map<string, Uint8Array>, limit: number, maxFiles: number) {
  if (!(files instanceof Map) || files.size > maxFiles) throw new Error("Invalid file count");
  let total = 0;
  for (const [path, data] of files) {
    validatePath(path);
    for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
      if (files.has(path.slice(0, i))) throw new Error("A file cannot also be a directory");
    }
    if (!(data instanceof Uint8Array)) throw new Error("Invalid file contents");
    total += data.byteLength;
    if (total > limit) throw new Error("Exceeded workspace storage limit");
  }
  return total;
}

interface State {
  id: string;
  started: number;
  decision?: Decision;
  calls: CallRecord[];
  controller: AbortController;
}

/** Runs share no interpreter state. A Sandbox stages files for one run only. */
class Session {
  readonly limits: Limits;
  readonly #planner: Planner;
  readonly shutdown?: AbortSignal;
  readonly #engines: ScriptEngine[];
  readonly #policy: Constraints;
  readonly #tools;
  readonly #hardBudget: boolean;
  readonly #origin = performance.now();
  readonly #samples = new Timings();
  constructor(options: SandboxOptions, storage = defaultLimits.storageBytes) {
    this.#planner = options.planner;
    this.shutdown = options.shutdown;
    this.#engines = [...options.engines];
    this.#policy = structuredClone(options.policy ?? {});
    this.#tools = grants(options.tools ?? {}, this.#policy.localOnly === true);
    this.limits = budgets(options, storage);
    this.#hardBudget = options.limits?.fuel !== undefined || options.limits?.memoryMiB !== undefined;
  }
  usesDynamicWorker(implementation: string) {
    return this.#engines.some((engine) => {
      const candidate = engine.profile();
      return candidate.implementation === implementation && candidate.capabilities?.includes("dynamic-worker");
    });
  }
  #scope(names?: string[]) {
    if (names === undefined) return this.#tools;
    if (!Array.isArray(names) || new Set(names).size !== names.length)
      throw new Error("Expected distinct tool names");
    return new Map(
      names.map((name) => {
        const tool = this.#tools.get(name);
        if (!tool) throw new Error(`Unknown tool ${name}`);
        return [name, tool] as const;
      }),
    );
  }
  manual(tools?: string[]): string {
    const scope = this.#scope(tools);
    return [
      "Run JavaScript with top-level await in a fresh environment. Use console.log to print results.",
      "read(path[, {bytes:true}]), write(path, textOrBytesOrJSON), edit(path, old, replacement), remove(path), list(folder), find(glob), grep(pattern, folder). Paths are relative.",
      "No shell or ambient network. Await every call. External actions cannot be undone by a failed run.",
      `Limits: ${this.limits.timeoutMs} ms, ${this.limits.storageBytes} file bytes, ${this.limits.outputBytes} output bytes, ${this.limits.maxCalls} calls.`,
      ...Array.from(
        scope,
        ([name, tool]) => `await call(${JSON.stringify(name)}, input) — ${tool.description}`,
      ),
      ...(scope.has("fetch") ? ["await fetch(url[, {method, headers}]) uses the fetch tool."] : []),
    ].join("\n");
  }
  /** Invoked by Box after acquiring its turn and loading a revision. */
  async execute(
    code: string,
    files: Map<string, Uint8Array>,
    options: ScriptOptions,
    signal: AbortSignal,
    state: State,
    maxFiles: number,
  ): Promise<EngineResult & Receipt> {
    signal.throwIfAborted();
    if (typeof code !== "string" || !code.trim() || code.length > MiB)
      throw new Error("Expected non-empty JavaScript up to 1 MiB");
    const codeBytes = utf8.encode(code).length;
    if (codeBytes > MiB) throw new Error("Script exceeds 1 MiB");
    maxFiles = Math.min(this.limits.maxFiles!, maxFiles);
    const bytes = codeBytes + checkFiles(files, this.limits.storageBytes, maxFiles);
    const scope = this.#scope(options.tools);
    const candidates = this.#engines.map((engine) => {
      const c = engine.profile();
      if (!c.local) throw new Error("Script engines must run at the workspace home");
      return { ...c, requiredMemoryMiB: Math.max(c.requiredMemoryMiB ?? 1, this.limits.memoryMiB) };
    });
    const required = new Set(options.requiredCapabilities ?? []);
    if (this.#hardBudget) required.add("metered");
    const { target, implementation, objective, workUnits, workload } = options;
    if (
      workload !== undefined &&
      (typeof workload !== "string" || !/^[A-Za-z0-9_./-]{1,128}$/.test(workload))
    )
      throw new Error("Use a short workload name without customer data");
    const remaining = Math.floor(this.limits.timeoutMs - elapsed(state.started));
    if (remaining < 1) throw new DOMException("Run timed out", "TimeoutError");
    const decision = this.#planner.plan({
      bytes,
      workUnits,
      target,
      implementation,
      objective,
      requiredCapabilities: [...required],
      policy: { ...this.#policy, deadlineMs: remaining },
      candidates,
      history:
        workload === undefined ? [] : this.#samples.matching(bytes, workUnits ?? 1, undefined, workload),
      nowMs: Math.floor(elapsed(this.#origin)),
    });
    state.decision = decision;
    const index = candidates.findIndex(
      (c) => c.target === decision.target && c.implementation === decision.implementation,
    );
    const engine = this.#engines[index];
    const request: EngineRequest = {
      code,
      files,
      limits: { ...this.limits, maxFiles, timeoutMs: remaining },
      tools: [...scope.keys()],
    };
    const tools = broker(scope, this.limits, { runId: state.id, signal });
    state.calls = tools.calls;
    try {
      const begin = performance.now();
      const response = await cancellable(signal, () => engine.execute(request, tools.call, signal));
      const runtime = elapsed(begin) - (candidates[index].queueMs ?? 0);
      tools.finish();
      signal.throwIfAborted();
      if (elapsed(state.started) > this.limits.timeoutMs)
        throw new DOMException("Run timed out", "TimeoutError");
      checkFiles(response.files, this.limits.storageBytes, maxFiles);
      if (typeof response.output !== "string") throw new Error("Invalid script output");
      const outputBytes = utf8.encode(response.output).length;
      if (outputBytes > this.limits.outputBytes) throw new Error("Output limit exceeded");
      if (response.fuelUsed !== undefined) integer("fuelUsed", response.fuelUsed, 0, this.limits.fuel);
      // Coarse clocks may report zero. Never train the compute estimate on time spent waiting for tools.
      if (workload !== undefined && runtime > 0 && tools.calls.length === 0) {
        this.#samples.record(
          {
            target: decision.target,
            implementation: decision.implementation,
            bytes,
            workUnits: workUnits ?? 1,
            parallelism: 1,
            warm: candidates[index].warm ?? false,
            elapsedMs: runtime,
            finishedMs: Math.floor(elapsed(this.#origin)),
          },
          workload,
        );
      }
      return {
        id: state.id,
        files: response.files,
        output: response.output,
        outputBytes,
        fuelUsed: response.fuelUsed,
        calls: structuredClone(tools.calls),
        decision,
        elapsedMs: elapsed(state.started),
      };
    } finally {
      tools.revoke();
    }
  }
}

export class Sandbox {
  readonly #session: Session;
  constructor(options: SandboxOptions) {
    this.#session = new Session(options, options.limits?.storageBytes ?? defaultLimits.storageBytes);
  }
  usesDynamicWorker(implementation: string) {
    return this.#session.usesDynamicWorker(implementation);
  }
  get limits() {
    return this.#session.limits;
  }
  manual(tools?: string[]) {
    return this.#session.manual(tools);
  }
  async evaluate(code: string, options: ScriptOptions = {}, files = new Map<string, Uint8Array>()) {
    const state = newState();
    const scope = deadline(this.limits.timeoutMs, options.signal, this.#session.shutdown);
    try {
      return await this.#session.execute(code, structuredClone(files), options, scope.signal, state, 1024);
    } finally {
      scope.end();
    }
  }
}
function newState(): State {
  return {
    id: crypto.randomUUID(),
    started: performance.now(),
    controller: new AbortController(),
    calls: [],
  };
}

/** FIFO within a handle. Concurrent writers across handles are detected at commit. */
export class Box {
  readonly #session: Session;
  readonly workspace: Workspace;
  readonly #capacity: number;
  #queue = new Set<() => void>();
  #drained?: PromiseWithResolvers<void>;
  #active?: State;
  #closed = new AbortController();
  #history: HistoryEntry[] = [];
  constructor(options: BoxOptions) {
    this.#session = new Session(options, options.workspace.limits.maxBytes);
    this.workspace = options.workspace;
    this.#capacity = integer("capacity", options.capacity ?? 32, 1, 1024);
  }
  get limits() {
    return this.#session.limits;
  }
  manual(tools?: string[]) {
    return (
      this.#session.manual(tools) +
      "\nFiles persist across successful runs. Failed runs discard their staged file changes. Variables never persist."
    );
  }
  history() {
    return structuredClone(this.#history);
  }
  get pending() {
    return this.#queue.size + Number(this.#drained !== undefined);
  }
  stop() {
    this.#active?.controller.abort(new DOMException("Box stopped", "AbortError"));
  }

  async run(code: string, options: ScriptOptions = {}): Promise<Run> {
    this.#closed.signal.throwIfAborted();
    if (this.pending >= this.#capacity) throw new Error("Box queue full");
    const state = newState();
    const { signal, ...choice } = options;
    const config = structuredClone(choice);
    const clock = deadline(
      this.limits.timeoutMs,
      signal,
      state.controller.signal,
      this.#closed.signal,
      this.#session.shutdown,
    );
    const acquire = () =>
      new Promise<void>((resolve, reject) => {
        clock.signal.throwIfAborted();
        const cancel = () => {
          this.#queue.delete(enter);
          reject(clock.signal.reason);
        };
        const enter = () => {
          this.#queue.delete(enter);
          clock.signal.removeEventListener("abort", cancel);
          this.#drained ??= Promise.withResolvers<void>();
          this.#active = state;
          resolve();
        };
        if (!this.#drained) enter();
        else {
          this.#queue.add(enter);
          clock.signal.addEventListener("abort", cancel, { once: true });
        }
      });
    const record = (status: HistoryEntry["status"], revision?: number) => {
      this.#history.push(
        structuredClone({
          id: state.id,
          status,
          elapsedMs: elapsed(state.started),
          decision: state.decision,
          calls: state.calls,
          revision,
        }),
      );
      if (this.#history.length > 64) this.#history.shift();
    };
    let acquired = false;
    try {
      await acquire();
      acquired = true;
      clock.signal.throwIfAborted();
      const { revision, files } = await this.workspace.load();
      const { files: next, ...result } = await this.#session.execute(
        code,
        files,
        config,
        clock.signal,
        state,
        this.workspace.limits.maxFiles,
      );
      clock.signal.throwIfAborted();
      // Atomic commit is the point of no return. Never report cancellation after admission to it.
      this.#active = undefined;
      const committed = await this.workspace.commit(revision, next);
      record("committed", committed);
      return { ...result, revision: committed, elapsedMs: elapsed(state.started) };
    } catch (error) {
      record(clock.signal.aborted ? "cancelled" : "failed");
      throw error;
    } finally {
      clock.end();
      if (acquired) {
        this.#active = undefined;
        const next = this.#queue.values().next().value;
        if (next) next();
        else {
          this.#drained!.resolve();
          this.#drained = undefined;
        }
      }
    }
  }
  async close() {
    this.#closed.abort(new DOMException("Box closed", "AbortError"));
    await this.#drained?.promise;
    await this.workspace.close();
  }
  async destroy() {
    this.#closed.abort(new DOMException("Box destroyed", "AbortError"));
    await this.#drained?.promise;
    await this.workspace.destroy();
  }
}

/** A disposable Box, useful for independently reproducing a computation offline. */
export function temporaryBox(options: SandboxOptions) {
  return new Box({
    ...options,
    workspace: memoryWorkspace({ maxBytes: options.limits?.storageBytes ?? defaultLimits.storageBytes }),
  });
}
