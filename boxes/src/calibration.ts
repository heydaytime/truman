import { deadline, decode, elapsed, encode, integer, MiB, withinBudget } from "./common.js";
import type { Decision, Selector, Task } from "./planner.js";

export interface CalibrationFixture extends Pick<Selector, "target" | "implementation"> {
  /** Synthetic JSON for a side-effect-free operation. The factory receives no production input. */
  input: unknown;
  /** Compare the decoded output to a known answer. Only literal true permits learning. */
  verify(output: unknown): boolean;
}

export interface CalibrationOptions {
  /** Up to 16 synthetic fixtures. Each eligible pair is sampled once per fixture. */
  fixtures(): readonly CalibrationFixture[];
  /** Per pass. Defaults to 8 calls, zero remote bytes and zero estimated cost. */
  maxCalls?: number;
  maxRemoteBytes?: number;
  maxCostMicros?: number;
  /** Total wall time including fixture creation and verification. Defaults to 5 seconds. */
  timeoutMs?: number;
  /** Reuse the last pass for this task. Defaults to 5 minutes. */
  ttlMs?: number;
}

type Limit = "maxCalls" | "maxRemoteBytes" | "maxCostMicros" | "timeoutMs";
type Sample = Pick<Decision, "target" | "implementation" | "estimatedCostMicros"> & {
  /** Zero-based index in the fixture list. */
  fixture: number;
  elapsedMs: number;
  sentBytes: number;
};
export interface CalibrationReport {
  readonly calls: number;
  readonly sentBytes: number;
  readonly estimatedCostMicros: number;
  readonly elapsedMs: number;
  readonly limitedBy: readonly Limit[];
  readonly samples: readonly Readonly<Sample>[];
}

interface Pass {
  result: Promise<CalibrationReport>;
  controller: AbortController;
  waiting: number;
  explicit: boolean;
  finished?: number;
}

/** Startup calibration for a named Task.
 * Concurrent callers share a pass. Both success and failure are remembered
 * until expiry or clear(), so a bad fixture cannot trigger a probe loop. */
export class Calibration {
  readonly #runs = new WeakMap<Task, Pass>();
  readonly #fixtures: CalibrationOptions["fixtures"];
  readonly #calls: number;
  readonly #bytes: number;
  readonly #cost: number;
  readonly #timeout: number;
  readonly #ttl: number;

  constructor({
    fixtures,
    maxCalls = 8,
    maxRemoteBytes = 0,
    maxCostMicros = 0,
    timeoutMs = 5_000,
    ttlMs = 300_000,
  }: CalibrationOptions) {
    if (typeof fixtures !== "function") throw new TypeError("Expected a synthetic fixture factory");
    this.#fixtures = fixtures;
    this.#calls = integer("maxCalls", maxCalls, 1, 128);
    this.#bytes = integer("maxRemoteBytes", maxRemoteBytes, 0, Number.MAX_SAFE_INTEGER);
    if (!Number.isFinite(maxCostMicros) || maxCostMicros < 0 || maxCostMicros > Number.MAX_SAFE_INTEGER)
      throw new RangeError("Invalid maxCostMicros");
    this.#cost = maxCostMicros;
    this.#timeout = integer("timeoutMs", timeoutMs, 1, 2_147_483_647);
    this.#ttl = integer("ttlMs", ttlMs, 1, Number.MAX_SAFE_INTEGER);
  }

  running(task: Task): boolean {
    const pass = this.#runs.get(task);
    return !!pass && pass.finished === undefined;
  }

  #pass(task: Task): Pass {
    const previous = this.#runs.get(task);
    if (previous && (previous.finished === undefined || elapsed(previous.finished) < this.#ttl))
      return previous;
    const controller = new AbortController();
    const pass: Pass = {
      controller,
      waiting: 0,
      explicit: false,
      result: Promise.resolve()
        .then(() => this.#run(task, controller.signal))
        .finally(() => {
          pass.finished = performance.now();
        }),
    };
    this.#runs.set(task, pass);
    return pass;
  }

  /** Explicitly warm the task even if all concurrent production calls cancel. */
  ensure(task: Task): Promise<CalibrationReport> {
    const pass = this.#pass(task);
    pass.explicit = true;
    return pass.result;
  }

  /** On-demand calibration stops when the last interested caller goes away. */
  async join(task: Task, signal: AbortSignal): Promise<CalibrationReport> {
    signal.throwIfAborted();
    const pass = this.#pass(task);
    pass.waiting++;
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([pass.result, cancelled.promise]);
    } finally {
      signal.removeEventListener("abort", abort);
      pass.waiting--;
      if (pass.finished === undefined && !pass.explicit && !pass.waiting) {
        this.#runs.delete(task);
        pass.controller.abort();
      }
    }
  }

  /** Forget this pass. The task's timings and the predictor have separate lifetimes. */
  clear(task: Task): void {
    const pass = this.#runs.get(task);
    if (pass && pass.finished === undefined) throw new Error("Calibration still in progress");
    this.#runs.delete(task);
  }

  async #run(task: Task, signal: AbortSignal): Promise<CalibrationReport> {
    signal.throwIfAborted();
    const start = performance.now();
    const scope = deadline(this.#timeout, signal);
    const remaining = () => {
      scope.signal.throwIfAborted();
      const left = this.#timeout - elapsed(start);
      if (left <= 0) throw new DOMException("Calibration deadline exceeded", "TimeoutError");
      return left;
    };
    const samples: Readonly<Sample>[] = [];
    const limits = new Set<Limit>();
    let sentBytes = 0;
    let estimatedCostMicros = 0;
    try {
      const inputs = this.#fixtures();
      if (!Array.isArray(inputs) || !inputs.length || inputs.length > 16)
        throw new RangeError("Expected 1 to 16 synthetic fixtures");
      // Snapshot every input before dispatch. Later mutations cannot change
      // what a second target receives or invalidate the byte accounting.
      const fixtures = Array.from(inputs, ({ input, verify, target, implementation }) => {
        if (typeof verify !== "function") throw new TypeError("Each calibration fixture needs a verifier");
        return { data: encode(input, MiB, "calibration input"), verify, target, implementation };
      });
      for (const [fixture, { data, verify, target, implementation }] of fixtures.entries()) {
        remaining();
        if (samples.length === this.#calls) {
          limits.add("maxCalls");
          break;
        }
        const input = decode(data);
        const context = task.choices(input, { target, implementation });
        const { options, bytes } = context;
        for (const option of options) {
          if (samples.length === this.#calls) {
            limits.add("maxCalls");
            break;
          }
          const maxRemoteBytes = this.#bytes - sentBytes;
          const maxCostMicros = this.#cost - estimatedCostMicros;
          const left = remaining();
          if (!option.local && bytes > maxRemoteBytes) {
            limits.add("maxRemoteBytes");
            continue;
          }
          if (!withinBudget(context, option, maxCostMicros)) {
            limits.add("maxCostMicros");
            continue;
          }
          if (option.estimatedMs > left) {
            limits.add("timeoutMs");
            continue;
          }
          const result = await task.probe(input, {
            target: option.target,
            implementation: option.implementation,
            signal: scope.signal,
            timeoutMs: left,
            maxRemoteBytes,
            maxCostMicros,
            verify,
          });
          const { decision } = result;
          sentBytes += result.sentBytes;
          estimatedCostMicros += decision.estimatedCostMicros;
          samples.push(
            Object.freeze({
              fixture,
              target: decision.target,
              implementation: decision.implementation,
              elapsedMs: result.elapsedMs,
              sentBytes: result.sentBytes,
              estimatedCostMicros: decision.estimatedCostMicros,
            }),
          );
        }
      }
      remaining();
      return Object.freeze({
        calls: samples.length,
        sentBytes,
        estimatedCostMicros,
        elapsedMs: elapsed(start),
        limitedBy: Object.freeze([...limits]),
        samples: Object.freeze(samples),
      });
    } finally {
      scope.end();
    }
  }
}
