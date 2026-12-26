import type { RoutingContext } from "./planner.js";
import type { LatencyPredictor, Prediction } from "./learning.js";

const sensors = [
  "cpuBusy",
  "gpuBusy",
  "gpuFreeMiB",
  "freeMiB",
  "cpus",
  "cpuUnitsPerMs",
  "memoryMiBPerMs",
  "ageMs",
] as const;
const fields = 27 + 2 * sensors.length;
const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));

// Same order and units as learning.neural.encode. No session or identity features.
function numeric(c: RoutingContext, option: RoutingContext["options"][number]) {
  const { bytes, workUnits, invocations, largestInputBytes } = c;
  const { resources: r, parallelism: lanes, local, machine } = option;
  const perLane = Math.ceil(workUnits / lanes);
  const waves = Math.ceil(invocations / lanes);
  const base = (r.baseMs ?? 0) * waves;
  const startup = r.warm ? 0 : (r.startupMs ?? 0);
  const compute = perLane * (r.msPerUnit ?? 0);
  const copy = ((r.msPerKiB ?? 0) * bytes) / 1024 / lanes;
  const shard = (r.shardMs ?? 0) * (lanes - 1);
  const queue = r.queueMs ?? 0;
  const upload = local ? 0 : (bytes * 0.008) / (r.uploadMbps ?? 20);
  const executor = base + startup + compute + copy + shard;
  const prior = Math.log(clamp(queue + upload + (executor || 1), 0.001, 86_400_000));
  const row = [
    +local,
    +(r.warm ?? false),
    +(executor > 0),
    prior,
    ...[
      bytes,
      workUnits,
      invocations,
      largestInputBytes,
      bytes / invocations,
      workUnits / invocations,
      lanes,
      perLane,
      waves,
      r.slots ?? 1,
      r.cpus ?? 1,
      r.gpus ?? 0,
      r.memoryMiB,
      r.requiredCpus ?? 1,
      r.requiredGpus ?? 0,
      r.requiredMemoryMiB ?? 1,
    ].map(Math.log1p),
    ...[base, startup, queue, compute, copy, shard, upload].map((value) => Math.log1p(100 * value)),
  ];
  for (const key of sensors) {
    const v = machine?.[key];
    row.push(Number(v !== undefined), key.endsWith("Busy") ? (v ?? 0) : Math.log1p(v ?? 0));
  }
  return row;
}

interface Dense {
  weights: number[];
  bias: number[];
}
interface DenseModel {
  center: number[];
  spread: number[];
  layers: Dense[];
  radiusScale: number;
}
type Model = DenseModel &
  (
    | { format: "truman.compact/1"; temperature: number }
    | { format: "truman.project/1"; embeddings: Record<string, number[]>; temperature: number | null }
  );

function vector(a: unknown, n: number) {
  if (
    !Array.isArray(a) ||
    a.length !== n ||
    !Array.from(a).every((v) => Number.isFinite(v) && Math.abs(v) <= 1e6)
  )
    throw new Error("Invalid compact model weights");
  return Float64Array.from(a);
}

function layer(params: Dense, width: number, size: number) {
  const bias = vector(params.bias, size);
  const weights = vector(params.weights, width * size);
  return (input: ArrayLike<number>, offsets?: (Float64Array | undefined)[]) => {
    const out = new Float64Array(size);
    for (let i = 0; i < size; i++) {
      let y = bias[i];
      for (let j = 0; j < width; j++) y += weights[i * width + j] * input[j];
      if (offsets) for (const embedding of offsets) if (embedding) y += embedding[i];
      out[i] = size === 2 ? y : y / (1 + Math.exp(-y));
    }
    return out;
  };
}

/** Shared inference for the two dense network formats exported by learning.compact. */
export abstract class DensePredictor implements LatencyPredictor {
  readonly #center: Float64Array;
  readonly #spread: Float64Array;
  readonly #layers: ReturnType<typeof layer>[];
  readonly #temperature: number | null;
  readonly #radiusScale: number;
  readonly #lookup?: (key: string) => Float64Array | undefined;

  protected constructor(data: unknown, digest?: (id: string) => string) {
    const model = data as Model;
    const expected = digest ? "project" : "compact";
    if (
      model?.format !== "truman." + expected + "/1" ||
      !Array.isArray(model.layers) ||
      model.layers.length !== 3
    )
      throw new Error("Expected a Truman " + expected + " model v1");
    if (model.format === "truman.project/1" && digest) {
      const table = model.embeddings;
      if (!table || typeof table !== "object" || Array.isArray(table))
        throw new Error("Missing project embeddings");
      const entries = Object.entries(table);
      if (!entries.length || entries.length > 16_384) throw new Error("Invalid project vocabulary size");
      const vectors = new Map<string, Float64Array>();
      for (const [key, value] of entries) {
        if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("Invalid project identifier");
        vectors.set(key, vector(value, 64));
      }
      const cache = new Map<string, Float64Array | undefined>();
      this.#lookup = (key) => {
        if (!cache.has(key)) {
          if (cache.size === 512) cache.clear();
          cache.set(key, vectors.get(digest(key)));
        }
        return cache.get(key);
      };
    }
    this.#center = vector(model.center, fields);
    this.#spread = vector(model.spread, fields);
    if (
      this.#spread.some((s) => s < 0.25) ||
      !Number.isFinite(model.radiusScale) ||
      model.radiusScale < 0.009 ||
      model.radiusScale > 10 ||
      (!(model.format === "truman.project/1" && model.temperature === null) &&
        !(typeof model.temperature === "number" && model.temperature >= 0.009 && model.temperature <= 10))
    )
      throw new Error("Invalid compact model normalization or calibration");
    this.#layers = [
      layer(model.layers[0], fields, 64),
      layer(model.layers[1], 64, 64),
      layer(model.layers[2], 64, 2),
    ];
    this.#temperature = model.temperature;
    this.#radiusScale = model.radiusScale;
  }

  predict(context: RoutingContext): Prediction[] {
    const lookup = this.#lookup;
    const common = lookup && [
      lookup("0/" + context.operation),
      lookup("1/" + context.version),
      lookup("2/" + context.source),
    ];
    const values = context.options.map((option) => {
      const row = numeric(context, option);
      const x = row.map((v, i) => clamp((v - this.#center[i]) / this.#spread[i], -6, 6));
      const offsets = common && [
        ...common,
        lookup!("3/" + option.target),
        lookup!("4/" + option.implementation),
      ];
      const [adjustment, raw] = this.#layers[2](this.#layers[1](this.#layers[0](x, offsets)));
      const mu = row[3] + clamp(adjustment, -16, 16);
      const ms = clamp(Math.exp(mu), 0.001, 86_400_000);
      const radius = clamp(Math.log1p(Math.exp(raw)), 0.025, 3) * this.#radiusScale;
      return { ms, uncertainty: ms * Math.expm1(radius), score: -mu / (this.#temperature ?? 1) };
    });
    if (this.#temperature === null) return values.map(({ ms, uncertainty }) => ({ ms, uncertainty }));
    const best = Math.max(...values.map((v) => v.score));
    const total = values.reduce((s, v) => s + Math.exp(v.score - best), 0);
    return values.map(({ ms, uncertainty, score }) => ({
      ms,
      uncertainty,
      probabilityFastest: Math.exp(score - best) / total,
    }));
  }
}

/** Portable numeric inference, also available in Rust. */
export class CompactPredictor extends DensePredictor {
  constructor(data: unknown) {
    super(data);
  }
}
