import type { RoutingContext, RoutingOutcome, RoutingPolicy, Selection } from "./planner.js";
import {
  cancellable,
  deadline,
  elapsed,
  integer,
  nonnegative,
  observedMs,
  validateProbabilities,
  withinBudget,
} from "./common.js";

export interface Prediction {
  /** Estimate and one-sided error margin in milliseconds. */
  ms: number;
  uncertainty: number;
  /** Estimated chance of winning a paired all-success trial. Distinct from action probability. */
  probabilityFastest?: number;
  /** Local regression support. Pretrained predictors can generalize without local samples. */
  samples?: number;
  resets?: number;
}

export interface LatencyPredictor {
  predict(context: RoutingContext, signal: AbortSignal): Prediction[] | Promise<Prediction[]>;
  observe?(context: RoutingContext, index: number, outcome: RoutingOutcome): void | Promise<void>;
  flush?(): Promise<void>;
}

export interface Exploration {
  /** Caller must explicitly allow experimentation for each eligible job family. */
  allow(context: RoutingContext): boolean;
  probability: number;
  /** A predicted bound. Use Task deadlines for hard time limits. */
  maxPenaltyMs: number;
  /** Cumulative budgets for this router instance, charged before admission. */
  maxAttempts: number;
  maxRemoteBytes: number;
  maxCostMicros: number;
  /** Fresh independent uniform draws in [0, 1). A replay seed is for simulation only. */
  random?(): number;
}

export interface Reuse {
  /** Count missed savings only while the local worker could have stayed warm. */
  windowMs: number;
  /** Maximum predicted extra time to spend starting the local worker on this job. */
  maxPenaltyMs: number;
}

export interface Ranking {
  predictions: Prediction[];
  /** The planner's first choice and a healthy alternative both have enough timing evidence. */
  comparable: boolean;
  /** The model's recommendation before optional randomization. */
  recommended: number;
  /** Actual selection distribution, in context order, including the default. */
  probabilities: number[];
  modelMs: number;
  reason: "ranked" | "explored" | "shadow" | "cooldown" | "calibrating" | "reuse";
  /** Best immediate option and estimates if currently cold local workers were already warm. */
  reuse?: {
    immediate: number;
    alternatives: { index: number; warmMs: number; creditMs: number }[];
  };
}
export interface RoutingRecord {
  schema: 1;
  at: number;
  context: RoutingContext;
  selection: Selection;
  outcome: RoutingOutcome;
}

interface Settings {
  predictor: LatencyPredictor;
  /** Score = typical time + risk * error margin. */
  risk?: number;
  /** Opt into considering future reuse for local handlers that explicitly report their warmth. */
  reuse?: Reuse;
  /** Widen the predicted interval after recent misses on the executed path. In-memory, per router. */
  adaptiveIntervals?: boolean;
  cooldownMs?: number;
  onRecord?(record: RoutingRecord, signal?: AbortSignal): void | Promise<void>;
}

export type RouterOptions = Settings &
  (
    | { mode?: "shadow"; shadowTimeoutMs?: number }
    | { mode: "live" }
    | { mode: "explore"; exploration: Exploration }
  );

function validate(p: Prediction) {
  const ms = nonnegative("predicted latency", p.ms);
  const uncertainty = nonnegative("prediction uncertainty", p.uncertainty);
  nonnegative("prediction upper bound", ms + uncertainty);
  const { samples, resets, probabilityFastest } = p;
  if (samples !== undefined) integer("samples", samples, 0, Number.MAX_SAFE_INTEGER);
  if (resets !== undefined) integer("resets", resets, 0, Number.MAX_SAFE_INTEGER);
  return { ms, uncertainty, samples, resets, probabilityFastest };
}

// Timing intervals are symmetric around log(ms). A zero estimate has lower bound zero.
function lower({ ms, uncertainty }: Prediction) {
  return ms === 0 ? 0 : ms * (ms / (ms + uncertainty));
}

/** Summarize real observations without inferring the time of an option that never ran. */
export function summarizeRouting(records: Iterable<RoutingRecord>) {
  const jobs = { ok: 0, failed: 0, timeout: 0, cancelled: 0, sentBytes: 0 };
  const probes = { attempts: 0, verified: 0, sentBytes: 0 };
  const shadow = { agreed: 0, disagreed: 0, unavailable: 0 };
  const live = { compared: 0, overrides: 0 };
  let ranked = 0,
    modelMs = 0,
    explored = 0,
    scored = 0,
    error = 0,
    hits = 0;
  for (const { selection, outcome } of records) {
    if (selection.probe) {
      probes.attempts++;
      if (outcome.status === "ok") probes.verified++;
      probes.sentBytes += outcome.sentBytes;
      continue;
    }
    jobs[outcome.status]++;
    jobs.sentBytes += outcome.sentBytes;
    const { ranking: r, index } = selection;
    if (!r) continue;
    ranked++;
    modelMs += r.modelMs;
    if (r.reason === "shadow") {
      if (!r.comparable) shadow.unavailable++;
      else if (r.recommended === index) shadow.agreed++;
      else shadow.disagreed++;
    } else if (r.comparable) {
      live.compared++;
      if (index !== 0 && index === r.recommended) live.overrides++;
    }
    if (r.reason === "explored") explored++;
    const p = r.predictions[index];
    if (outcome.status !== "ok" || (p.samples !== undefined && p.samples < 3)) continue;
    const measured = observedMs(outcome);
    scored++;
    error += Math.abs(measured - p.ms);
    if (lower(p) <= measured && measured <= p.ms + p.uncertainty) hits++;
  }
  return {
    jobs,
    probes,
    shadow,
    live,
    ranked,
    explored,
    meanModelMs: ranked ? modelMs / ranked : null,
    executedForecasts: {
      count: scored,
      meanAbsoluteErrorMs: scored ? error / scored : null,
      intervalCoverage: scored ? hits / scored : null,
    },
  };
}

// One-sided bounds for E[loss(first) + (1 - loss(second)) - 1] in units of the cap.
// Both terms are nonnegative. Clip their pre-draw forecasts so 1 + lambda * residual
// is at least 0.1 for every possible outcome, even when assignment is very rare.
class SavingsBound {
  readonly #sums = new Float64Array(32);

  add(first: number, second: number, p: number, q: number, left: boolean, right: boolean, loss: number) {
    for (let i = 0, lambda = 1; i < this.#sums.length; i++, lambda /= 2) {
      const a = Math.min(first, (0.9 * p) / lambda);
      const b = Math.min(1 - second, (0.9 * q) / lambda);
      const residual = left ? (loss - a) / p : right ? (1 - loss - b) / q : 0;
      this.#sums[i] += a + b - 1 + Math.log1p(lambda * residual) / lambda;
    }
  }

  lower(n: number) {
    // E[1 + lambda * residual | past] <= exp(lambda * E[residual | past]).
    // Union over both signs and the fixed grid of slopes.
    const penalty = Math.log((2 * this.#sums.length) / 0.05);
    return Math.max(-n, ...this.#sums.map((sum, i) => sum - penalty * 2 ** i));
  }
}

/** Compare pre-draw recommendations to Rust's first option on the states actually visited.
 * Requires a complete, serial experiment with honest draw probabilities and a predetermined loss cap.
 * The interval covers average conditional saving on this stream, excluding selection and calibration.
 * This cannot estimate the behavior of a different history or the end-to-end cost of switching policies.
 */
export function evaluateExploration(
  records: Iterable<RoutingRecord>,
  { expectedJobs, capMs }: { expectedJobs: number; capMs: number },
) {
  integer("expectedJobs", expectedJobs, 1, Number.MAX_SAFE_INTEGER);
  if (!Number.isFinite(capMs) || capMs <= 0 || capMs > Number.MAX_SAFE_INTEGER)
    throw new RangeError("Supply a positive loss cap in milliseconds before the experiment");
  let jobs = 0,
    disagreements = 0,
    unsupported = 0,
    sum = 0;
  const savings = new SavingsBound();
  const slowdown = new SavingsBound();
  const draws = { planner: 0, recommendation: 0, other: 0 };
  for (const { schema, selection, context, outcome } of records) {
    if (schema !== 1 || (selection.probe !== undefined && selection.probe !== true))
      throw new Error("Invalid experiment record");
    if (selection.probe) continue;
    jobs++;
    if (!["ok", "timeout", "failed", "cancelled"].includes(outcome.status))
      throw new Error("Unknown experiment outcome");
    const elapsed = observedMs(outcome);
    const count = context.options.length;
    const chosen = integer("chosen option", selection.index, 0, count - 1);
    const ranking = selection.ranking;
    if (!ranking && count === 1) continue;
    if (!ranking) throw new Error("Missing ranking for a multi-option job");
    const { probabilities: p, predictions } = ranking;
    const alternative = integer("recommendation", ranking.recommended, 0, count - 1);
    if (
      !Array.isArray(predictions) ||
      predictions.length !== count ||
      !Array.isArray(p) ||
      p.length !== count ||
      !Array.from(p).every(
        (x) => x === 0 || (Number.isFinite(x) && x > 0 && x <= 1 && Number.isFinite(1 / x)),
      ) ||
      Math.abs(p.reduce((a, b) => a + b, 0) - 1) > 1e-12 ||
      p[chosen] === 0
    )
      throw new Error("Invalid logged action probabilities or missing predictions");
    for (const forecast of predictions) validate(forecast);
    validateProbabilities(predictions);
    if (alternative === 0) continue;
    disagreements++;
    if (!p[0] || !p[alternative]) {
      unsupported++;
      continue;
    }

    // Doubly robust difference in capped loss. The forecasts are made before the random draw.
    // With correct probabilities, the expected residual corrects even a poor forecast.
    const unit = (ms: number) => Math.min(1, nonnegative("latency", ms) / capMs);
    const a = unit(predictions[0].ms),
      b = unit(predictions[alternative].ms);
    const y = outcome.status === "ok" ? unit(elapsed) : 1;
    sum += a - b;
    if (chosen === 0) {
      draws.planner++;
      sum += (y - a) / p[0];
    } else if (chosen === alternative) {
      draws.recommendation++;
      sum -= (y - b) / p[alternative];
    } else draws.other++;
    savings.add(a, b, p[0], p[alternative], chosen === 0, chosen === alternative, y);
    slowdown.add(b, a, p[alternative], p[0], chosen === alternative, chosen === 0, y);
  }
  if (jobs !== expectedJobs) throw new Error("Expected a complete log including every non-probe job");
  nonnegative("importance-weighted score", Math.abs(sum));

  const supported = disagreements - unsupported;
  const low = savings.lower(supported) - unsupported;
  const high = -slowdown.lower(supported) + unsupported;
  if (!Number.isFinite(low) || !Number.isFinite(high) || low > high)
    throw new Error("Inconsistent bounds after a rare draw or invalid log. Check the probabilities and data");
  const scale = (x: number) => (x / jobs) * capMs;
  // A rare draw can send the unbounded point estimate far outside the interval.
  const identified = !unsupported && (!disagreements || (draws.planner > 0 && draws.recommendation > 0));
  return {
    jobs,
    disagreements,
    unsupported,
    draws,
    savedMsPerJob: identified && sum >= low && sum <= high ? scale(sum) : null,
    interval95Ms: [scale(low), scale(high)] as const,
  };
}

function path(c: RoutingContext, i: number) {
  const o = c.options[i];
  return JSON.stringify([c.source, c.operation, c.version, o.target, o.implementation, o.local]);
}

function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key);
  if (map.size === 512) map.delete(map.keys().next().value!);
  map.set(key, value);
}

// Pay for a reusable worker after enough observed, successful calls would have benefited.
// Credit belongs to one implementation, even if a batch offered many widths for it.
class Startup {
  readonly #credits = new Map<string, { since: number; ms: number }>();
  readonly #window: number;
  readonly #penalty: number;

  constructor(options: Reuse) {
    this.#window = integer("reuse windowMs", options.windowMs, 1, 86_400_000);
    this.#penalty = nonnegative("reuse maxPenaltyMs", options.maxPenaltyMs);
  }

  #read(key: string, now: number) {
    const value = this.#credits.get(key);
    if (value && now - value.since < this.#window) return value;
    return { since: now, ms: 0 };
  }

  hypothetical(c: RoutingContext) {
    if (!c.options.some((o) => o.local && o.resources.warm === false)) return;
    const warmed = structuredClone(c);
    for (const o of warmed.options) if (o.local && o.resources.warm === false) o.resources.warm = true;
    return warmed;
  }

  rank(
    c: RoutingContext,
    ranking: Ranking,
    available: boolean[],
    warm: Prediction[],
    risk: number,
    now: number,
  ) {
    const immediate = ranking.recommended;
    const best = ranking.predictions[immediate];
    const starting = path(c, immediate);
    let lowest = best.ms + risk * best.uncertainty;
    const alternatives: NonNullable<Ranking["reuse"]>["alternatives"] = [];
    for (const [i, o] of c.options.entries()) {
      if (!o.local || o.resources.warm !== false || !available[i]) continue;
      const p = warm[i];
      if (p.samples !== undefined && p.samples < 3) continue;
      const score = nonnegative("warm score", p.ms + risk * p.uncertainty);
      const key = path(c, i);
      const creditMs = this.#read(key, now).ms;
      alternatives.push({ index: i, warmMs: p.ms, creditMs });
      // The immediate winner already starts this worker, regardless of lane count.
      if (key === starting) continue;
      const cold = ranking.predictions[i];
      const penalty = Math.max(
        cold.ms - best.ms,
        cold.ms + risk * cold.uncertainty - best.ms - risk * best.uncertainty,
      );
      if (score < lowest && p.ms < best.ms && creditMs > 0 && penalty <= Math.min(this.#penalty, creditMs)) {
        lowest = score;
        ranking.recommended = i;
      }
    }
    ranking.reuse = { immediate, alternatives };
    if (ranking.recommended !== immediate) {
      // Spend before yielding so simultaneous requests cannot both claim the same credit.
      this.#credits.delete(path(c, ranking.recommended));
      if (ranking.reason !== "shadow") {
        ranking.reason = "reuse";
        ranking.probabilities = fixed(c, ranking.recommended);
      }
    }
  }

  observe({ context, selection, outcome }: RoutingRecord, now: number) {
    const key = path(context, selection.index);
    this.#credits.delete(key);
    const r = selection.ranking;
    if (!r?.reuse || outcome.status !== "ok" || r.reason === "explored") return;
    const elapsed = observedMs(outcome);
    const baseline = Math.min(elapsed, r.predictions[r.reuse.immediate].ms);
    const savings = new Map<string, number>();
    for (const { index, warmMs } of r.reuse.alternatives) {
      const other = path(context, index);
      if (other !== key && warmMs < baseline)
        savings.set(other, Math.max(savings.get(other) ?? 0, baseline - warmMs));
    }
    for (const [other, ms] of savings) {
      const prior = this.#read(other, now);
      remember(this.#credits, other, { since: prior.since, ms: Math.min(this.#penalty, prior.ms + ms) });
    }
  }
}

// Online quantile feedback targets 80% observed coverage. The model's own radius is a floor.
class Intervals {
  readonly #recent = new Map<string, { at: number; extra: number }>();

  #extra(key: string, now: number) {
    const value = this.#recent.get(key);
    return value && now - value.at < 86_400_000 ? value.extra : 0;
  }

  apply(key: string, p: Prediction, now: number) {
    const extra = this.#extra(key, now);
    if (extra > 0)
      p.uncertainty = nonnegative("adapted upper bound", (p.ms + p.uncertainty) * Math.exp(extra)) - p.ms;
  }

  observe(key: string, p: Prediction, outcome: RoutingOutcome, at: number) {
    const ms = observedMs(outcome);
    const hit = lower(p) <= ms && ms <= p.ms + p.uncertainty;
    const extra = Math.min(Math.log(10), Math.max(0, this.#extra(key, at) + (hit ? -0.02 : 0.08)));
    remember(this.#recent, key, { at, extra });
  }
}

function fixed(context: RoutingContext, chosen: number) {
  return context.options.map((_, i) => Number(i === chosen));
}

/** Re-rank eligible latency options. Observations are always for the one path actually invoked. */
export class LearnedRouter implements RoutingPolicy {
  readonly #predictor: LatencyPredictor;
  readonly #record?: Settings["onRecord"];
  readonly #risk: number;
  readonly #cooldown: number;
  readonly #intervals?: Intervals;
  readonly #startup?: Startup;
  readonly #failed = new Map<string, number>();
  readonly #shadow: number;
  // A discarded selection never receives feedback. Retain its scores only while the caller owns the token.
  readonly #proposals = new WeakMap<object, { ranking?: Ranking }>();
  readonly #explore?: Exploration;
  #pending = 0;
  #drain = Promise.resolve();
  #error?: Error;

  constructor(options: RouterOptions) {
    this.#predictor = options.predictor;
    this.#risk = nonnegative("risk", options.risk ?? 0);
    if (options.reuse) this.#startup = new Startup(options.reuse);
    if (options.adaptiveIntervals) this.#intervals = new Intervals();
    this.#cooldown = integer("cooldownMs", options.cooldownMs ?? 30_000, 0, 86_400_000);
    this.#record = options.onRecord;
    this.#shadow = 0;
    if (options.mode === "explore") {
      const x = { ...options.exploration };
      if (typeof x.allow !== "function" || nonnegative("exploration probability", x.probability) > 1)
        throw new RangeError("Exploration requires permission and a probability from 0 through 1");
      integer("maxAttempts", x.maxAttempts, 0, Number.MAX_SAFE_INTEGER);
      integer("maxRemoteBytes", x.maxRemoteBytes, 0, Number.MAX_SAFE_INTEGER);
      nonnegative("maxCostMicros", x.maxCostMicros);
      nonnegative("maxPenaltyMs", x.maxPenaltyMs);
      this.#explore = x;
    } else if (options.mode !== "live") {
      if (options.mode !== "shadow" && options.mode !== undefined)
        throw new TypeError("Invalid routing mode");
      this.#shadow = integer("shadowTimeoutMs", options.shadowTimeoutMs ?? 5_000, 1, 2_147_483_647);
    }
  }

  choose(context: RoutingContext, signal: AbortSignal, token?: object): Selection | Promise<Selection> {
    signal.throwIfAborted();
    if (context.options.length === 1) return { index: 0 };
    if (!this.#shadow) return this.#rank(context, signal);
    const selection = { index: 0 };
    const proposal: { ranking?: Ranking } = {};
    this.#proposals.set(token ?? selection, proposal);
    const submitted = performance.now();
    const snapshot = structuredClone(context);
    this.#enqueue(async (signal) => {
      proposal.ranking = (await this.#rank(snapshot, signal, submitted)).ranking;
    });
    return selection;
  }

  async #predict(context: RoutingContext, signal: AbortSignal) {
    const count = context.options.length;
    const raw = await this.#predictor.predict(context, signal);
    signal.throwIfAborted();
    if (!Array.isArray(raw) || raw.length !== count)
      throw new TypeError("Expected exactly one prediction per eligible route");
    const predictions = Array.from(raw, validate);
    validateProbabilities(predictions);
    return predictions;
  }

  async #rank(context: RoutingContext, signal: AbortSignal, submitted?: number): Promise<Selection> {
    const start = performance.now();
    const hypothetical = this.#startup?.hypothetical(context);
    const real = this.#predict(structuredClone(context), signal);
    const [predictions, warm] = hypothetical
      ? await Promise.all([real, this.#predict(hypothetical, signal)])
      : [await real];
    signal.throwIfAborted();
    const now = submitted ?? performance.now();
    if (this.#intervals) predictions.forEach((p, i) => this.#intervals!.apply(path(context, i), p, now));
    const scores = predictions.map((p) => nonnegative("score", p.ms + this.#risk * p.uncertainty));
    const healthy = context.options.map((_, i) => (this.#failed.get(path(context, i)) ?? 0) <= now);
    const usable = healthy.some(Boolean) ? healthy : healthy.map(() => true);
    // Compare with Rust's first healthy choice only after learning its cost. Otherwise
    // three early successes on one path can prevent the other paths ever being observed.
    const supported = predictions.map((p, i) => usable[i] && (p.samples === undefined || p.samples >= 3));
    let recommended = usable.indexOf(true);
    const cold = !supported[recommended];
    if (!cold) {
      for (let i = 0; i < scores.length; i++)
        if (supported[i] && scores[i] < scores[recommended]) recommended = i;
    }
    const ranking: Ranking = {
      predictions,
      comparable: healthy[0] && supported[0] && supported.some((ok, i) => ok && i > 0),
      recommended,
      modelMs: elapsed(start),
      probabilities: fixed(context, this.#shadow ? 0 : recommended),
      reason: this.#shadow
        ? "shadow"
        : healthy.includes(false)
          ? "cooldown"
          : cold
            ? "calibrating"
            : "ranked",
    };
    if (warm && !cold && healthy[recommended]) {
      if (this.#intervals) warm.forEach((p, i) => this.#intervals!.apply(path(context, i), p, now));
      this.#startup!.rank(context, ranking, supported, warm, this.#risk, now);
      ranking.modelMs = elapsed(start);
    }
    if (this.#shadow) return { index: 0, ranking };
    if (ranking.reason === "reuse") return { index: ranking.recommended, ranking };
    if (this.#explore && scores.length > 1 && healthy[recommended])
      return this.#sample(context, ranking, healthy);
    return { index: recommended, ranking };
  }

  #sample(context: RoutingContext, ranking: Ranking, healthy: boolean[]): Selection {
    const x = this.#explore!;
    const { recommended, predictions, probabilities } = ranking;
    const greedy = { index: recommended, ranking };
    if (!x.maxAttempts || !x.probability || x.allow(structuredClone(context)) !== true) return greedy;
    const best = predictions[recommended];
    // Sample plausible competitors more often when the predicted gap is small.
    // This is an inverse-gap heuristic. The confidence bounds are empirical.
    const weights = context.options.map((o, i) => {
      const p = predictions[i];
      if (
        i === recommended ||
        !healthy[i] ||
        (!o.local && context.bytes > x.maxRemoteBytes) ||
        !withinBudget(context, o, x.maxCostMicros) ||
        p.ms + p.uncertainty - best.ms > x.maxPenaltyMs ||
        lower(p) > best.ms + best.uncertainty ||
        lower(best) > p.ms + p.uncertainty
      )
        return 0;
      return 1 / (1 + Math.max(0, p.ms - best.ms) / Math.max(0.001, best.ms));
    });
    const total = weights.reduce((a, b) => a + b, 0);
    if (!total) return greedy;
    const draw = nonnegative("random sample", x.random === undefined ? Math.random() : x.random());
    if (draw >= 1) throw new RangeError("A random sample must be less than one");
    probabilities[recommended] = 1 - x.probability;
    let last = -1;
    for (let i = 0; i < weights.length; i++) {
      if (!weights[i]) continue;
      probabilities[i] = (x.probability * weights[i]) / total;
      if (probabilities[i] === 0) throw new RangeError("Exploration probability underflow");
      last = i;
    }
    if (draw >= x.probability) return greedy;
    // Reserve the final positive interval for any rounding remainder.
    let position = (draw / x.probability) * total;
    let pick = 0;
    while (pick < last && position >= weights[pick]) position -= weights[pick++];
    const route = context.options[pick];
    x.maxAttempts--;
    if (!route.local) x.maxRemoteBytes -= context.bytes;
    x.maxCostMicros -= route.estimatedCostMicros;
    ranking.reason = "explored";
    return { index: pick, ranking, maxCostMicros: route.estimatedCostMicros };
  }

  observe(
    context: RoutingContext,
    selection: Selection,
    outcome: RoutingOutcome,
    token?: object,
    signal?: AbortSignal,
  ) {
    const at = Date.now();
    const completed = performance.now();
    const record: RoutingRecord = { schema: 1, at, context, selection, outcome };
    if (!this.#shadow) return this.#feedback(record, completed, signal);
    const proposal = this.#proposals.get(token ?? selection);
    this.#proposals.delete(token ?? selection);
    const snapshot = structuredClone(record);
    this.#enqueue(async (signal) => {
      if (!snapshot.selection.probe && snapshot.context.options.length > 1) {
        if (!proposal?.ranking) throw new Error("Missing shadow selection token");
        snapshot.selection.ranking = proposal.ranking;
      }
      await this.#feedback(snapshot, completed, signal);
    });
  }

  async #feedback(record: RoutingRecord, completed: number, signal?: AbortSignal) {
    const {
      context,
      selection: { index },
      outcome,
    } = record;
    const key = path(context, index);
    this.#startup?.observe(record, completed);
    if (outcome.status === "ok") this.#failed.delete(key);
    if (outcome.status === "failed" || outcome.status === "timeout") {
      remember(this.#failed, key, completed + this.#cooldown);
    }
    if (this.#record) await this.#record(structuredClone(record), signal);
    signal?.throwIfAborted();
    const prediction = record.selection.ranking?.predictions[index];
    if (outcome.status === "ok" && prediction) this.#intervals?.observe(key, prediction, outcome, completed);
    await this.#predictor.observe?.(context, index, outcome);
  }

  // Serialize both submissions and completions. Later feedback cannot affect an earlier prediction.
  #enqueue(work: (signal: AbortSignal) => Promise<void>) {
    if (this.#error) return;
    if (this.#pending >= 1024) {
      this.#error = new Error("Shadow queue full");
      return;
    }
    this.#pending++;
    this.#drain = this.#drain.then(async () => {
      const timer = deadline(this.#shadow);
      try {
        if (this.#error) return;
        await cancellable(timer.signal, () => work(timer.signal));
      } catch (cause) {
        this.#error = new Error("Shadow observation failed", { cause });
      } finally {
        this.#pending--;
        timer.end();
      }
    });
  }

  /** Call before evaluating a shadow run, closing a worker or releasing the backing store. */
  async flush() {
    await this.#drain;
    if (this.#error) throw this.#error;
    await this.#predictor.flush?.();
  }
}
