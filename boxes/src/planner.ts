import { Timings } from "./history.js";
import { bind, MAX_BYTES, readBounded } from "./abi.mjs";
import { cancellable, deadline, decode, elapsed, encode, integer, unpack } from "./common.js";

export interface Selector {
  target?: string;
  implementation?: string;
  objective?: "latency" | "cost" | "preferLocal";
  requiredCapabilities?: string[];
}
export interface Constraints {
  localOnly?: boolean;
  allowedTargets?: string[];
  allowedImplementations?: string[];
  maxRemoteBytes?: number;
  deadlineMs?: number;
  maxCostMicros?: number;
}
export interface Candidate {
  target: string;
  implementation: string;
  local: boolean;
  memoryMiB: number;
  capabilities?: string[];
  available?: boolean;
  maxInputBytes?: number;
  slots?: number;
  cpus?: number;
  gpus?: number;
  requiredMemoryMiB?: number;
  requiredCpus?: number;
  requiredGpus?: number;
  maxParallelism?: number;
  warm?: boolean;
  startupMs?: number;
  baseMs?: number;
  queueMs?: number;
  msPerUnit?: number;
  msPerKiB?: number;
  shardMs?: number;
  uploadMbps?: number;
  costMicros?: number;
  microsPerUnit?: number;
  microsPerMs?: number;
}
export interface Measurement {
  invocations?: number;
  target: string;
  implementation: string;
  bytes: number;
  workUnits: number;
  parallelism: number;
  warm: boolean;
  elapsedMs: number;
  finishedMs: number;
}
export interface PlanRequest extends Selector {
  invocations?: number;
  largestInputBytes?: number;
  bytes: number;
  candidates: Candidate[];
  policy?: Constraints;
  workUnits?: number;
  maxParallelism?: number;
  history?: Measurement[];
  nowMs?: number;
  ttlMs?: number;
}
export interface Decision {
  target: string;
  implementation: string;
  local: boolean;
  parallelism: number;
  estimatedMs: number;
  estimatedCostMicros: number;
  measured: boolean;
  reason: string;
  rejected: { target: string; implementation: string; reason: string }[];
}

// Marginal creation fee only, independent of CPU, requests and remaining allowance.
// https://developers.cloudflare.com/dynamic-workers/pricing/
export const dynamicWorkerCreationMicros = 2_000;

/** Use the release's Rust planner. No credentials or payloads enter this module. */
export class Planner {
  readonly #run: ReturnType<typeof bind>;
  constructor(router: WebAssembly.Module) {
    this.#run = bind(router);
  }
  plan(request: PlanRequest): Decision {
    // Apply the pin requirement before scoring, including preview, batches and learned timings.
    const candidates = request.candidates.map((candidate) => {
      if (!candidate.capabilities?.includes("dynamic-worker")) return candidate;
      return {
        ...candidate,
        available: request.implementation === candidate.implementation ? candidate.available : false,
        costMicros: Math.max(candidate.costMicros ?? 0, dynamicWorkerCreationMicros),
      };
    });
    const plan = unpack(
      this.#run(encode({ plan: { ...request, candidates } }, MAX_BYTES, "planner metadata")),
    ) as Decision;
    if (!plan || !Number.isInteger(plan.parallelism) || !Array.isArray(plan.rejected))
      throw new Error("Expected a resource-aware Truman router");
    return plan;
  }
}

export interface Handler {
  profile: Candidate;
  close?(): Promise<void>;
  /** Called before planning. Read free capacity from your scheduler or a health snapshot. */
  resources?(): Partial<
    Pick<Candidate, "available" | "memoryMiB" | "cpus" | "gpus" | "slots" | "queueMs" | "warm">
  >;
  invoke(input: unknown, signal: AbortSignal): Promise<unknown>;
}
export interface TaskOptions {
  policy?: Constraints;
  timeoutMs?: number;
  /** Estimate cost for non-linear computation. Undefined means one unit. */
  workUnits?: (input: unknown) => number;
  ttlMs?: number;
}
export interface RunOptions extends Selector {
  signal?: AbortSignal;
}
export interface TaskResult<T> {
  value: T;
  decision: Decision;
  elapsedMs: number;
  inputBytes: number;
  sentBytes: number;
}

/** One operation, one customer. No retry, speculation, or data-dependent network probing. */
export class Task {
  readonly #handlers: Handler[];
  readonly #history = new Timings();
  #generation = 0;
  readonly #origin = performance.now();
  readonly #policy: Constraints;
  readonly #timeout: number;
  readonly #work?: TaskOptions["workUnits"];
  readonly #ttl?: number;
  readonly #shutdown?: AbortSignal;
  readonly #active = new Map<string, { slots: number; cpus: number; gpus: number; memoryMiB: number }>();
  constructor(
    readonly planner: Planner,
    handlers: Handler[],
    options: TaskOptions = {},
    shutdown?: AbortSignal,
  ) {
    this.#shutdown = shutdown;
    this.#handlers = handlers.map((h) => ({
      profile: structuredClone(h.profile),
      resources: h.resources?.bind(h),
      invoke: h.invoke.bind(h),
    }));

    this.#policy = structuredClone(options.policy ?? {});
    if (
      this.#policy.deadlineMs !== undefined &&
      (!Number.isFinite(this.#policy.deadlineMs) || this.#policy.deadlineMs <= 0)
    )
      throw new Error("Invalid deadlineMs");
    this.#timeout = integer("timeoutMs", options.timeoutMs ?? 30_000, 1, 2_147_483_647);
    this.#work = options.workUnits;
    this.#ttl = options.ttlMs;
  }
  get localOnly(): boolean {
    return this.#policy.localOnly === true || this.#handlers.every((h) => h.profile.local);
  }
  diagnostics() {
    return this.#history.diagnostics();
  }
  resetHistory() {
    this.#generation++;
    this.#history.clear();
  }
  #candidates(): Candidate[] {
    return this.#handlers.map(({ profile, resources }) => {
      const update = resources?.() ?? {};
      const used = this.#active.get(profile.target);
      function free(key: "slots" | "cpus" | "memoryMiB" | "gpus", initial: number) {
        const configured = profile[key] === undefined ? initial : profile[key];
        const n = update[key] === undefined ? configured : update[key];
        return Math.max(0, integer(key, n, 0, 0xffffffff) - (used?.[key] ?? 0));
      }
      for (const v of [profile.available, update.available])
        if (v !== undefined && typeof v !== "boolean") throw new TypeError("Expected a boolean availability");
      return {
        ...profile,
        available: profile.available !== false && update.available !== false,
        memoryMiB: free("memoryMiB", NaN),
        cpus: free("cpus", 1),
        gpus: free("gpus", 0),
        slots: free("slots", 1),
        queueMs: update.queueMs === undefined ? profile.queueMs : update.queueMs,
        warm: update.warm === undefined ? profile.warm : update.warm,
      };
    });
  }
  #reserve(c: Candidate, lanes: number) {
    const used = this.#active.get(c.target) ?? { slots: 0, cpus: 0, gpus: 0, memoryMiB: 0 };
    this.#active.set(c.target, used);
    const cpus = c.requiredCpus ?? 1,
      gpus = c.requiredGpus ?? 0,
      memory = c.requiredMemoryMiB ?? 1;
    used.slots += lanes;
    used.cpus += cpus * lanes;
    used.gpus += gpus * lanes;
    used.memoryMiB += memory * lanes;
    return () => {
      used.slots--;
      used.cpus -= cpus;
      used.gpus -= gpus;
      used.memoryMiB -= memory;
      if (!used.slots) this.#active.delete(c.target);
    };
  }
  #now() {
    return Math.floor(elapsed(this.#origin));
  }
  preview(value: unknown, options: RunOptions = {}): Decision {
    return this.#prepare([value], 1, options, performance.now()).decision;
  }
  async run<T = unknown>(value: unknown, options: RunOptions = {}): Promise<TaskResult<T>> {
    const output = await this.#execute([value], 1, options);
    return { ...output, value: output.value[0] as T };
  }
  /** Each element is a separately valid invocation. Results preserve input order. */
  async batch<T = unknown>(
    values: readonly unknown[],
    maxParallelism: number,
    options: RunOptions = {},
  ): Promise<TaskResult<T[]>> {
    return this.#execute(values, maxParallelism, options) as Promise<TaskResult<T[]>>;
  }
  #prepare(values: readonly unknown[], maxParallelism: number, options: RunOptions, start: number) {
    integer("batch length", values.length, 1, 4096);
    options.signal?.throwIfAborted();
    this.#shutdown?.throwIfAborted();
    let bytes = 0;
    let workUnits = 0;
    let largest = 0;
    const items = Array.from(values, (v) => {
      const data = encode(v, MAX_BYTES, "task input");
      bytes += data.length;
      largest = Math.max(largest, data.length);
      if (bytes > MAX_BYTES * 32) throw new RangeError("Task batch exceeds 32 MiB");
      const clean = decode(data);
      workUnits += integer("workUnits", this.#work ? this.#work(structuredClone(clean)) : 1, 1, 0xffffffff);
      return clean;
    });
    const candidates = this.#candidates();
    const { target, implementation, objective, requiredCapabilities } = options;
    const duration = Math.min(this.#timeout, this.#policy.deadlineMs ?? Infinity);
    const remaining = duration - elapsed(start);
    if (remaining <= 0) throw new DOMException("Truman deadline exceeded", "TimeoutError");
    const decision = this.planner.plan({
      target,
      implementation,
      objective,
      requiredCapabilities,
      bytes,
      workUnits,
      invocations: items.length,
      largestInputBytes: largest,
      policy: { ...this.#policy, deadlineMs: remaining },
      candidates,
      maxParallelism: Math.min(items.length, integer("maxParallelism", maxParallelism, 1, 256)),
      history: this.#history.matching(bytes, workUnits, items.length),
      nowMs: this.#now(),
      ttlMs: this.#ttl,
    });
    const index = candidates.findIndex(
      (c) => c.target === decision.target && c.implementation === decision.implementation,
    );
    return {
      decision,
      duration,
      items,
      bytes,
      workUnits,
      chosen: candidates[index],
      invoke: this.#handlers[index].invoke,
    };
  }
  async #execute(values: readonly unknown[], maxParallelism: number, options: RunOptions) {
    const start = performance.now();
    const generation = this.#generation;
    const { decision, duration, items, bytes, workUnits, chosen, invoke } = this.#prepare(
      values,
      maxParallelism,
      options,
      start,
    );
    const left = duration - elapsed(start);
    const timeout = () => new DOMException("Truman deadline exceeded", "TimeoutError");
    if (left <= 0) throw timeout();
    const scope = deadline(Math.ceil(left), options.signal, this.#shutdown);
    const result = new Array<unknown>(items.length);
    let next = 0,
      outputBytes = 0,
      failed = false;
    const begin = performance.now();
    try {
      scope.signal.throwIfAborted();
      const release = this.#reserve(chosen, decision.parallelism);
      const lane = async () => {
        try {
          while (!failed && next < items.length) {
            scope.signal.throwIfAborted();
            if (elapsed(start) >= duration) throw timeout();
            const i = next++;
            const output = encode(await invoke(items[i], scope.signal), MAX_BYTES, "task output");
            outputBytes += output.length;
            if (outputBytes > MAX_BYTES * 32) throw new RangeError("Task batch output exceeds 32 MiB");
            result[i] = decode(output);
          }
        } catch (error) {
          failed = true;
          throw error;
        } finally {
          release();
        }
      };
      const work = Promise.all(Array.from({ length: decision.parallelism }, lane));
      // A callback may abort synchronously. Observe every lane even in that case.
      const completed = work.then(
        () => ({ ok: true as const }),
        (error) => ({ ok: false as const, error }),
      );
      const outcome = await cancellable(scope.signal, () => completed);
      if (!outcome.ok) throw outcome.error;
      scope.signal.throwIfAborted();
      const elapsedMs = elapsed(begin);
      if (elapsed(start) > duration) throw timeout();
      const overhead =
        (chosen.queueMs ?? 0) + (chosen.local ? 0 : (bytes * 0.008) / (chosen.uploadMbps ?? 20));
      if (generation === this.#generation && elapsedMs > overhead && this.#ttl !== 0) {
        this.#history.record({
          target: decision.target,
          implementation: decision.implementation,
          invocations: items.length,
          bytes,
          workUnits,
          parallelism: decision.parallelism,
          elapsedMs: elapsedMs - overhead,
          warm: chosen.warm ?? false,
          finishedMs: this.#now(),
        });
      }
      return {
        value: result,
        decision,
        elapsedMs: elapsed(start),
        inputBytes: bytes,
        sentBytes: decision.local ? 0 : bytes,
      };
    } finally {
      scope.end();
    }
  }
}

/** Only link application-trusted modules in-process. Hostile code belongs in a sandbox. */
export function wasmHandler(profile: Candidate, module: WebAssembly.Module): Handler {
  if (!profile.local) throw new Error("An embedded Wasm implementation must be local");
  return {
    profile: { ...profile, maxParallelism: 1 },
    async invoke(input, signal) {
      signal.throwIfAborted();
      return unpack(bind(module)(encode(input, MAX_BYTES, "task input")));
    },
  };
}

export interface RemoteOptions {
  origin: string;
  digest: string;
  token(signal: AbortSignal): Promise<string> | string;
}
export function remoteHandler(profile: Candidate, options: RemoteOptions): Handler {
  if (profile.local) throw new Error("Remote handlers must be declared remote");
  const url = new URL(options.origin);
  const { digest, token } = options;
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "[::1]", "127.0.0.1"].includes(url.hostname))
    )
  )
    throw new Error("Use HTTPS or a loopback endpoint without credentials or path");
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Expected a task digest");
  return {
    profile: structuredClone(profile),
    async invoke(input, signal) {
      const body = encode(input, MAX_BYTES, "task input");
      const secret = await token(signal);
      signal.throwIfAborted();
      if (!secret || typeof secret !== "string") throw new Error("Missing task token");
      const r = await fetch(`${url.origin}/v1/run/${digest}`, {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        signal,
        body,
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      });
      if (r.status !== 200) {
        await r.body?.cancel();
        throw new Error(`Remote returned HTTP ${r.status}`);
      }
      return unpack(await readBounded(r));
    },
  };
}
