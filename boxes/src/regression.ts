import type { RoutingContext, RoutingOutcome } from "./planner.js";
import type { LatencyPredictor, Prediction } from "./learning.js";
import type { DensePredictor } from "./compact.js";
import { integer, observedMs } from "./common.js";

type Option = RoutingContext["options"][number];

/** Sufficient statistics of the discounted log-latency model for one route. */
interface Profile {
  at: number;
  count: number;
  weight: number;
  square: number;
  gram: number[];
  rhs: number[];
  streak: number;
  resets: number;
}

export interface ProfileStore {
  read(key: string): Profile | undefined;
  /** Read, modify and replace as a single operation. */
  update(key: string, change: (old?: Profile) => Profile): void;
  clear(): void;
}

class MemoryProfiles implements ProfileStore {
  readonly #profiles = new Map<string, Profile>();
  read(key: string) {
    return this.#profiles.get(key);
  }
  update(key: string, change: (old?: Profile) => Profile) {
    const next = change(this.read(key));
    this.#profiles.delete(key);
    if (this.#profiles.size === 512) this.#profiles.delete(this.#profiles.keys().next().value!);
    this.#profiles.set(key, next);
  }
  clear() {
    this.#profiles.clear();
  }
}

export interface RegressionOptions {
  /** Learn local log-time corrections to an immutable model. Change version with the weights. */
  prior?: { model: DensePredictor; version: string };
  profiles?: ProfileStore;
  /** Only reuse a scope across projects whose operation names, versions and units agree. */
  scope?: string;
  ttlMs?: number;
  /** Number of newer samples after which one observation has half its original weight. */
  halfLife?: number;
}

const log = (value: number) => Math.log2(1 + value);
function features(context: RoutingContext, option: Option) {
  const { bytes, workUnits, invocations } = context;
  const { parallelism: lanes, resources: r, machine: m } = option;
  const units = log(workUnits / lanes);
  const size = log(bytes / lanes);
  const waves = Math.ceil(invocations / lanes);
  const transfer = option.local ? 0 : (bytes * 0.008) / (r.uploadMbps ?? 20);
  // Hinges capture both fixed overhead and the work-dominated region.
  return [
    1,
    units / 8,
    size / 8,
    Math.max(0, units - 12) / 4,
    Math.max(0, size - 12) / 4,
    log(waves) / 4,
    log(lanes) / 4,
    Number(r.warm ?? false),
    log(r.queueMs ?? 0) / 4,
    log(transfer) / 4,
    m?.cpuBusy ?? 0,
    m?.gpuBusy ?? 0,
    log(m?.freeMiB ?? 0) / 16,
    log(m?.gpuFreeMiB ?? 0) / 16,
  ];
}

function empty(n: number, now: number, resets = 0): Profile {
  return {
    at: now,
    count: 0,
    weight: 0,
    square: 0,
    gram: Array(n * n).fill(0),
    rhs: Array(n).fill(0),
    streak: 0,
    resets,
  };
}

function current(old: Profile | undefined, n: number, now: number, ttl: number) {
  if (!old) return empty(n, now);
  if (
    ![old.at, old.count, old.resets].every((v) => Number.isSafeInteger(v) && v >= 0) ||
    !Number.isInteger(old.streak) ||
    Math.abs(old.streak) > 2 ||
    !Number.isFinite(old.weight) ||
    old.weight <= 0 ||
    old.weight > old.count ||
    !Number.isFinite(old.square) ||
    old.square < 0 ||
    !Array.isArray(old.gram) ||
    old.gram.length !== n * n ||
    !old.gram.every(Number.isFinite) ||
    !Array.isArray(old.rhs) ||
    old.rhs.length !== n ||
    !old.rhs.every(Number.isFinite)
  )
    throw new Error("Invalid Truman regression profile");
  return now < old.at || now - old.at >= ttl ? empty(n, now) : old;
}

/** Factor the regularized Gram matrix and forward-solve for both x and X'y.
 * Their dot product is x'(X'X + lambda I)^-1 X'y. Their norms give leverage and residuals. */
function fit(p: Profile, x: number[]) {
  const n = x.length;
  const lower = p.gram.slice(),
    a = x.slice(),
    b = p.rhs.slice();
  let mean = 0,
    leverage = 0,
    explained = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let v = lower[i * n + j];
      for (let k = 0; k < j; k++) v -= lower[i * n + k] * lower[j * n + k];
      if (i === j) {
        const d = Math.sqrt(v + (i === 0 ? 0.001 : 0.25));
        if (!(d > 0)) throw new Error("Invalid regression matrix");
        lower[i * n + i] = d;
        a[i] /= d;
        b[i] /= d;
      } else {
        const l = v / lower[j * n + j];
        lower[i * n + j] = l;
        a[i] -= l * a[j];
        b[i] -= l * b[j];
      }
    }
    mean += a[i] * b[i];
    leverage += a[i] * a[i];
    explained += b[i] * b[i];
  }
  const variance = Math.max(0.01, (p.square - explained + 0.25) / p.weight);
  return { mean, spread: Math.sqrt(variance * (1 + leverage)) };
}

export class OnlineRegression implements LatencyPredictor {
  readonly #profiles: ProfileStore;
  readonly #ttl: number;
  readonly #decay: number;
  readonly #scope: string;
  readonly #prior?: RegressionOptions["prior"];

  constructor(options: RegressionOptions = {}) {
    this.#profiles = options.profiles ?? new MemoryProfiles();
    this.#ttl = integer("ttlMs", options.ttlMs ?? 86_400_000, 1, Number.MAX_SAFE_INTEGER);
    this.#decay = 0.5 ** (1 / integer("halfLife", options.halfLife ?? 32, 1, 1_000_000));
    if (options.profiles && !options.scope) throw new Error("Choose a project scope for stored profiles");
    this.#scope = options.scope ?? "private";
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(this.#scope)) throw new Error("Invalid profile scope");
    if (options.prior) {
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(options.prior.version)) throw new Error("Invalid model version");
      this.#prior = { ...options.prior };
    }
  }

  #key(c: RoutingContext, o: Option) {
    return JSON.stringify([
      "ridge/1",
      this.#scope,
      c.operation,
      c.version,
      c.source,
      o.target,
      o.implementation,
      o.local,
      this.#decay,
      this.#prior?.version,
    ]);
  }

  predict(context: RoutingContext): Prediction[] {
    const now = Date.now();
    const priors = this.#prior?.model.predict(context);
    return context.options.map((option, i) => {
      const x = features(context, option);
      const p = current(this.#profiles.read(this.#key(context, option)), x.length, now, this.#ttl);
      if (priors) {
        const base = priors[i];
        // The original choice probabilities need recalibration once a local correction is applied.
        if (p.count < 3) return { ms: base.ms, uncertainty: base.uncertainty, resets: p.resets };
        const { mean, spread } = fit(p, x);
        const weight = p.weight / (p.weight + 6) / (1 + spread * spread);
        const ms = base.ms * Math.exp(weight * Math.min(3, Math.max(-3, mean)));
        const radius = (1 - weight) * Math.log1p(base.uncertainty / base.ms) + weight * spread;
        return { ms, uncertainty: ms * Math.expm1(radius), resets: p.resets };
      }
      const support = { samples: p.count, resets: p.resets };
      if (p.count < 3)
        return { ...support, ms: option.estimatedMs, uncertainty: Math.max(1, option.estimatedMs) };
      const { mean, spread } = fit(p, x);
      const ms = Math.exp(Math.max(-7, Math.min(18, mean)));
      return { ...support, ms, uncertainty: ms * Math.expm1(Math.min(4, spread)) };
    });
  }

  observe(context: RoutingContext, index: number, outcome: RoutingOutcome) {
    if (outcome.status !== "ok") return;
    const elapsed = observedMs(outcome);
    const option = context.options[integer("selected option", index, 0, context.options.length - 1)];
    const prior = this.#prior?.model.predict(context)[index].ms ?? 1;
    const y = Math.log(Math.max(0.001, elapsed) / prior);
    const x = features(context, option),
      n = x.length;
    this.#profiles.update(this.#key(context, option), (old) => {
      const at = Date.now();
      let p = current(old, n, at, this.#ttl);
      let streak = 0;
      if (p.count >= 8) {
        const { mean, spread } = fit(p, x);
        const error = y - mean;
        if (Math.abs(error) > Math.max(0.8, Math.min(1.5, 2.5 * spread))) {
          const direction = Math.sign(error);
          streak = Math.sign(p.streak) === direction ? p.streak + direction : direction;
        }
        if (Math.abs(streak) === 3) {
          p = empty(n, at, p.resets + 1);
          streak = 0;
        }
      }
      const decay = this.#decay;
      const gram = p.gram.slice();
      for (let i = 0; i < n; i++)
        for (let j = 0; j <= i; j++) gram[i * n + j] = decay * gram[i * n + j] + x[i] * x[j];
      return {
        at,
        count: p.count + 1,
        weight: p.weight * decay + 1,
        square: p.square * decay + y * y,
        gram,
        rhs: p.rhs.map((v, i) => decay * v + x[i] * y),
        streak,
        resets: p.resets,
      };
    });
  }
}
