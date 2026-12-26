import { Timings } from "./history.js";
import type { Calibration } from "./calibration.js";
import type { Ranking } from "./learning.js";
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

export interface Choices {
  selected: Decision;
  options: Decision[];
}
/** Utilization is a fraction, and the age is measured from the time of sampling. */
export interface MachineSnapshot {
  ageMs: number;
  cpus?: number;
  freeMiB?: number;
  cpuBusy?: number;
  gpuBusy?: number;
  gpuFreeMiB?: number;
  cpuUnitsPerMs?: number;
  memoryMiBPerMs?: number;
}

export function machineSnapshot(report: MachineSnapshot): MachineSnapshot {
  const clean: MachineSnapshot = { ageMs: report.ageMs };
  if (!Number.isFinite(report.ageMs) || report.ageMs < 0) throw new RangeError("Invalid ageMs");
  for (const key of [
    "cpus",
    "freeMiB",
    "cpuBusy",
    "gpuBusy",
    "gpuFreeMiB",
    "cpuUnitsPerMs",
    "memoryMiBPerMs",
  ] as const) {
    const value = report[key];
    if (value === undefined) continue;
    if (
      !Number.isFinite(value) ||
      value < 0 ||
      (key.endsWith("Busy") && value > 1) ||
      (key === "cpus" && (!Number.isSafeInteger(value) || !value))
    )
      throw new RangeError("Invalid machine " + key);
    clean[key] = value;
  }
  return clean;
}
export interface RoutingContext {
  operation: string;
  version: string;
  source: string;
  bytes: number;
  workUnits: number;
  invocations: number;
  largestInputBytes: number;
  /** Option zero is the default. No payloads, rejected destinations or executable handles. */
  options: (Decision & { resources: Candidate; machine?: MachineSnapshot })[];
}
export interface Selection {
  index: number;
  /** Available for ranked live decisions. Shadow proposals arrive via the observation log. */
  ranking?: Ranking;
  /** Optional tighter admission ceiling for an experimental choice. */
  maxCostMicros?: number;
  probe?: true;
}
export interface RoutingOutcome {
  status: "ok" | "failed" | "timeout" | "cancelled";
  /** Submission through completion, before the observation callback. */
  elapsedMs: number;
  selectionMs: number;
  /** Time waiting for a shared synthetic calibration pass, excluded from route training. */
  calibrationMs?: number;
  /** Serialized input bytes handed to non-local handlers, including attempted calls on error. */
  sentBytes: number;
}
export interface RoutingPolicy {
  /** The same opaque token pairs selection with feedback even for overlapping calls. */
  choose(context: RoutingContext, signal: AbortSignal, token?: object): Selection | Promise<Selection>;
  observe?(
    context: RoutingContext,
    selection: Selection,
    outcome: RoutingOutcome,
    token?: object,
    signal?: AbortSignal,
  ): void | Promise<void>;
}
export interface RoutingOptions extends Pick<RoutingContext, "operation" | "version" | "source"> {
  policy: RoutingPolicy;
  /** Rank every eligible batch lane count. At most 128 options including all widths. */
  rankWidths?: boolean;
  /** Run explicitly approved synthetic fixtures on first use and after their TTL. */
  calibration?: Calibration;
  machine?(target: string): MachineSnapshot | undefined;
}
type TaskRequest = PlanRequest &
  Required<Pick<PlanRequest, "workUnits" | "invocations" | "largestInputBytes">>;

function sameHandler(a: Pick<Candidate, "target" | "implementation">, b: Decision) {
  return a.target === b.target && a.implementation === b.implementation;
}

/** Use the release's Rust planner. No credentials or payloads enter this module. */
export class Planner {
  readonly #run: ReturnType<typeof bind>;
  constructor(router: WebAssembly.Module) {
    this.#run = bind(router);
  }
  plan(request: PlanRequest): Decision {
    const plan = unpack(this.#run(encode({ plan: request }, MAX_BYTES, "planner metadata"))) as Decision;
    if (!plan || !Number.isInteger(plan.parallelism) || !Array.isArray(plan.rejected))
      throw new Error("Expected a resource-aware Truman router");
    return plan;
  }
  choices(request: PlanRequest, rankWidths = false): Choices {
    const set = unpack(
      this.#run(encode({ choices: request, rankWidths }, MAX_BYTES, "planner metadata")),
    ) as Choices;
    if (!Array.isArray(set.options) || !set.options.length || !sameHandler(set.options[0], set.selected))
      throw new Error("Expected a Truman router with ranked choices");
    return set;
  }
}

export interface Handler {
  profile: Candidate;
  close?(): Promise<void>;
  /** Return capacity after external load, before subtracting this Task's active reservations. */
  resources?(): Partial<
    Pick<Candidate, "available" | "memoryMiB" | "cpus" | "gpus" | "slots" | "queueMs" | "warm">
  >;
  invoke(input: unknown, signal: AbortSignal): Promise<unknown>;
}
export interface TaskOptions {
  policy?: Constraints;
  routing?: RoutingOptions;
  timeoutMs?: number;
  /** Estimate cost for non-linear computation. Undefined means one unit. */
  workUnits?: (input: unknown) => number;
  ttlMs?: number;
}
export interface RunOptions extends Selector {
  signal?: AbortSignal;
}
export interface ProbeOptions {
  target: string;
  implementation: string;
  signal: AbortSignal;
  maxRemoteBytes: number;
  maxCostMicros: number;
  timeoutMs: number;
  verify(output: unknown): boolean;
}
export interface TaskResult<T> {
  value: T;
  decision: Decision;
  elapsedMs: number;
  inputBytes: number;
  sentBytes: number;
  selection?: Selection;
  calibrationMs?: number;
}

/** The invocation has already run. A logging/training failure must never trigger a retry. */
export class RoutingObservationError extends Error {
  constructor(
    readonly outcome: RoutingOutcome,
    cause: unknown,
  ) {
    super("Task already ran but its routing observer failed. Do not retry.", { cause });
  }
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
  readonly #routing?: RoutingOptions;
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

    const { policy = {} } = options;
    if (
      !policy ||
      (Object.getPrototypeOf(policy) !== Object.prototype && Object.getPrototypeOf(policy) !== null)
    )
      throw new TypeError("Expected a task policy object");
    this.#policy = structuredClone(policy);
    if (this.#policy.maxRemoteBytes !== undefined)
      integer("maxRemoteBytes", this.#policy.maxRemoteBytes, 0, Number.MAX_SAFE_INTEGER);
    if (
      this.#policy.maxCostMicros !== undefined &&
      (!Number.isFinite(this.#policy.maxCostMicros) || this.#policy.maxCostMicros < 0)
    )
      throw new RangeError("Invalid maxCostMicros");
    if (
      this.#policy.deadlineMs !== undefined &&
      (!Number.isFinite(this.#policy.deadlineMs) || this.#policy.deadlineMs <= 0)
    )
      throw new Error("Invalid deadlineMs");
    this.#timeout = integer("timeoutMs", options.timeoutMs ?? 30_000, 1, 2_147_483_647);
    this.#work = options.workUnits;
    this.#ttl = options.ttlMs;
    if (options.routing) {
      const { source, operation, version, policy } = options.routing;
      for (const value of [source, operation, version])
        if (typeof value !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(value))
          throw new Error("Routing requires opaque source, operation and version names");
      this.#routing = {
        source,
        operation,
        version,
        policy,
        machine: options.routing.machine,
        rankWidths: options.routing.rankWidths,
        calibration: options.routing.calibration,
      };
    }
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
    return this.planner.plan(this.#prepare([value], 1, options, performance.now()).request);
  }
  /** Previews never call a selector, reserve capacity or train a model. */
  choices(value: unknown, options: RunOptions = {}): RoutingContext {
    return this.batchChoices([value], 1, options);
  }
  batchChoices(values: readonly unknown[], maxParallelism: number, options: RunOptions = {}): RoutingContext {
    const { request } = this.#prepare(values, maxParallelism, options, performance.now());
    return this.#context(request);
  }
  #context(request: TaskRequest): RoutingContext {
    if (!this.#routing) throw new Error("Configure routing for a named operation before requesting choices");
    const { source, operation, version, machine } = this.#routing;
    const { bytes, workUnits, invocations, largestInputBytes, candidates } = request;
    const { options } = this.planner.choices(request, this.#routing.rankWidths);
    const sensors = new Map<string, MachineSnapshot | undefined>();
    return {
      operation,
      version,
      source,
      bytes,
      workUnits,
      invocations,
      largestInputBytes,
      options: options.map((o) => {
        if (!sensors.has(o.target)) {
          const reading = machine?.(o.target);
          sensors.set(o.target, reading && machineSnapshot(reading));
        }
        const report = sensors.get(o.target);
        // Rust checks capabilities. Repeating the entire list per width can exceed the worker frame.
        const resources = { ...candidates.find((c) => sameHandler(c, o))! };
        delete resources.capabilities;
        return {
          ...o,
          rejected: [],
          resources,
          ...(report && { machine: { ...report } }),
        };
      }),
    };
  }
  async run<T = unknown>(value: unknown, options: RunOptions = {}): Promise<TaskResult<T>> {
    const output = await this.#execute([value], 1, options);
    return { ...output, value: output.value[0] as T };
  }
  /** Only for app-supplied repeatable fixtures. No prediction is requested. */
  async probe(input: unknown, options: ProbeOptions): Promise<TaskResult<unknown>> {
    if (!this.#routing) throw new Error("Probes require a named routing policy");
    if (typeof options.verify !== "function") throw new TypeError("Probes require a verifier");
    integer("maxRemoteBytes", options.maxRemoteBytes, 0, Number.MAX_SAFE_INTEGER);
    if (!Number.isFinite(options.maxCostMicros) || options.maxCostMicros < 0)
      throw new RangeError("Invalid maxCostMicros");
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
      throw new RangeError("Invalid probe timeout");
    const output = await this.#execute([input], 1, { signal: options.signal }, { ...options });
    return { ...output, value: output.value[0] };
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
    const sizes: number[] = [];
    const items = Array.from(values, (v) => {
      const data = encode(v, MAX_BYTES, "task input");
      if (this.#routing) sizes.push(data.length);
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
    const request = {
      target,
      implementation,
      objective,
      requiredCapabilities: structuredClone(requiredCapabilities),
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
    };
    return { request, duration, items, sizes, bytes, workUnits };
  }
  async #execute(
    values: readonly unknown[],
    maxParallelism: number,
    options: RunOptions,
    probe?: ProbeOptions,
  ) {
    const start = performance.now();
    const generation = this.#generation;
    const {
      request,
      duration: taskDuration,
      items,
      sizes,
      bytes,
      workUnits,
    } = this.#prepare(values, maxParallelism, options, start);
    const duration = Math.min(taskDuration, probe?.timeoutMs ?? Infinity);
    if (probe) {
      request.policy.maxRemoteBytes = Math.min(
        request.policy.maxRemoteBytes ?? Infinity,
        probe.maxRemoteBytes,
      );
      request.policy.maxCostMicros = Math.min(request.policy.maxCostMicros ?? Infinity, probe.maxCostMicros);
      request.policy.deadlineMs = duration - elapsed(start);
    }
    const left = duration - elapsed(start);
    const timeout = () => new DOMException("Truman deadline exceeded", "TimeoutError");
    if (left <= 0) throw timeout();
    const scope = deadline(Math.ceil(left), options.signal, this.#shutdown);
    const result = new Array<unknown>(items.length);
    let next = 0,
      outputBytes = 0,
      failed = false;
    let routing:
      { context: RoutingContext; selection: Selection; selectionMs: number; token: object } | undefined;
    let sentBytes = 0;
    let calibrationMs: number | undefined;
    let finishedMs: number | undefined;
    let failure: unknown;
    let status: RoutingOutcome["status"] = "failed";
    try {
      scope.signal.throwIfAborted();
      let decision: Decision;
      if (this.#routing) {
        const { policy, calibration } = this.#routing;
        const refresh = () => {
          scope.signal.throwIfAborted();
          request.candidates = this.#candidates();
          request.history = this.#history.matching(bytes, workUnits, items.length);
          request.nowMs = this.#now();
          request.policy.deadlineMs = duration - elapsed(start);
          if (request.policy.deadlineMs <= 0) throw timeout();
        };
        if (calibration && !probe) {
          if (!calibration.running(this)) this.planner.plan(request);
          const before = performance.now();
          await calibration.join(this, scope.signal);
          calibrationMs = elapsed(before);
          refresh();
        }
        const context = this.#context(request);
        const token = {};
        const before = performance.now();
        const selection: Selection = probe
          ? { index: context.options.findIndex((o) => sameHandler(probe, o)), probe: true }
          : structuredClone(
              await cancellable(scope.signal, async () =>
                policy.choose(structuredClone(context), scope.signal, token),
              ),
            );
        if (probe && selection.index < 0) throw new Error("Probe target is no longer eligible");
        const selectionMs = elapsed(before);
        const picked =
          context.options[integer("selection index", selection.index, 0, context.options.length - 1)];
        // Capacity and remaining budget can change while a selector is pending.
        // Only the identity crosses this boundary. Rust makes a fresh admission decision.
        refresh();
        if (selection.maxCostMicros !== undefined) {
          if (!Number.isFinite(selection.maxCostMicros) || selection.maxCostMicros < 0)
            throw new RangeError("Invalid selection cost limit");
          request.policy.maxCostMicros = Math.min(
            request.policy.maxCostMicros ?? Infinity,
            selection.maxCostMicros,
          );
        }
        const current = this.planner.choices(request, this.#routing.rankWidths);
        const fresh = current.options.find(
          (c) => sameHandler(c, picked) && c.parallelism === picked.parallelism,
        );
        if (!fresh) throw new Error("Selected route is no longer eligible");
        decision = { ...fresh, rejected: current.selected.rejected };
        if (selection.index !== 0 || !sameHandler(current.selected, fresh))
          decision.reason = "selected from eligible routes";
        routing = { context, selection, selectionMs, token };
      } else {
        decision = this.planner.plan(request);
      }
      const index = request.candidates.findIndex((c) => sameHandler(c, decision));
      const chosen = request.candidates[index];
      const { invoke } = this.#handlers[index];
      const begin = performance.now();
      const release = this.#reserve(chosen, decision.parallelism);
      const lane = async () => {
        try {
          while (!failed && next < items.length) {
            scope.signal.throwIfAborted();
            if (elapsed(start) >= duration) throw timeout();
            const i = next++;
            if (routing && !decision.local) sentBytes += sizes[i];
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
      finishedMs = elapsed(start);
      if (probe) {
        if (probe.verify(structuredClone(result[0])) !== true) throw new Error("Probe verification failed");
        scope.signal.throwIfAborted();
        if (elapsed(start) > duration) throw timeout();
      }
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
      status = "ok";
      return {
        value: result,
        decision,
        ...(routing && { selection: routing.selection }),
        ...(calibrationMs !== undefined && { calibrationMs }),
        elapsedMs: finishedMs,
        inputBytes: bytes,
        sentBytes: decision.local ? 0 : bytes,
      };
    } catch (error) {
      failure = error;
      if (error instanceof Error && error.name === "TimeoutError") status = "timeout";
      else if (scope.signal.aborted) status = "cancelled";
      throw error;
    } finally {
      if (!routing || generation !== this.#generation) scope.end();
      else {
        const { context, selection, selectionMs, token } = routing;
        let feedback = scope;
        if (status !== "ok") {
          // Cancel other lanes now. Give expired calls one turn for immediate failure reporting.
          const remaining = scope.signal.aborted ? 1 : Math.max(1, Math.ceil(duration - elapsed(start)));
          scope.end();
          feedback = deadline(remaining);
        }
        const observation = {
          status,
          elapsedMs: finishedMs ?? elapsed(start),
          selectionMs,
          sentBytes,
          ...(calibrationMs !== undefined && { calibrationMs }),
        };
        try {
          const { policy } = this.#routing!;
          if (policy.observe) {
            await cancellable(feedback.signal, async () =>
              policy.observe!(
                context,
                structuredClone(selection),
                { ...observation },
                token,
                feedback.signal,
              ),
            );
            if (status === "ok" && elapsed(start) > duration) throw timeout();
          }
        } catch (error) {
          throw new RoutingObservationError(
            observation,
            status === "ok" ? error : new AggregateError([failure, error], "Task and observer failed"),
          );
        } finally {
          feedback.end();
        }
      }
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
