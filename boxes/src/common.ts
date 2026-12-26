import type { RoutingContext, RoutingOutcome } from "./planner.js";

export const utf8 = new TextEncoder();
export const MiB = 1 << 20;
export const elapsed = (start: number) => Math.max(0, performance.now() - start);

export function integer(name: string, value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new RangeError(`${name} must be an integer from ${min} through ${max}`);
  return value;
}

export function nonnegative(name: string, n: number) {
  if (!Number.isFinite(n) || n < 0) throw new RangeError("Invalid " + name);
  return n;
}

/** Route training and evaluation exclude the same non-overlapping decision and practice costs. */
export function observedMs({ elapsedMs, selectionMs, calibrationMs = 0 }: RoutingOutcome) {
  const total = nonnegative("elapsed time", elapsedMs);
  const choice = nonnegative("selection time", selectionMs);
  return nonnegative("observed latency", total - choice - nonnegative("calibration time", calibrationMs));
}

export function encode(value: unknown, maxBytes: number, label: string): Uint8Array<ArrayBuffer> {
  const json = JSON.stringify(value, (_, v) => {
    if (typeof v === "number" && !Number.isFinite(v)) throw new TypeError(`Invalid number in ${label}`);
    return v;
  });
  if (typeof json !== "string") throw new TypeError(`Expected JSON for ${label}`);
  if (json.length > maxBytes) throw new RangeError(`${label} exceeds ${maxBytes} bytes`);
  const bytes = utf8.encode(json);
  if (bytes.length > maxBytes) throw new RangeError(`${label} exceeds ${maxBytes} bytes`);
  return bytes;
}

const decoder = new TextDecoder("utf-8", { fatal: true });
export function decode(bytes: Uint8Array): unknown {
  return JSON.parse(decoder.decode(bytes));
}

export function unpack(bytes: Uint8Array): unknown {
  const result = decode(bytes) as Record<string, unknown>;
  if (!result || typeof result !== "object" || Object.keys(result).length !== 1)
    throw new Error("Invalid Truman task response");
  if (typeof result.error === "string") throw new Error(result.error);
  if (!Object.hasOwn(result, "ok")) throw new Error("Expected a Truman result");
  return result.ok;
}

/** Stop waiting for an uncooperative callback. Consumers must check signal before side effects. */
export function cancellable<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return work();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", cancel));
  });
}

export function deadline(ms: number, ...parents: (AbortSignal | undefined)[]) {
  integer("timeoutMs", ms, 1, 2_147_483_647);
  const clock = new AbortController();
  const signal = AbortSignal.any([clock.signal, ...parents.filter((p) => p !== undefined)]);
  const timer = setTimeout(
    () => clock.abort(new DOMException("Truman deadline exceeded", "TimeoutError")),
    ms,
  );
  return {
    signal,
    end() {
      clearTimeout(timer);
      clock.abort();
    },
  };
}

export async function verifiedBytes(bytes: Uint8Array<ArrayBuffer>, expected: string) {
  const actual = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
  if (actual !== expected) throw new Error("Truman artifact digest mismatch");
  return bytes;
}

export async function verifiedModule(bytes: Uint8Array<ArrayBuffer>, expected: string) {
  return WebAssembly.compile(await verifiedBytes(bytes, expected));
}

/** Match the planner's admission check before reserving a synthetic or exploratory call. */
export function withinBudget(c: RoutingContext, option: RoutingContext["options"][number], cap: number) {
  const { costMicros = 0, microsPerUnit = 0, microsPerMs = 0 } = option.resources;
  const fixed = costMicros * c.invocations + microsPerUnit * c.workUnits;
  return option.estimatedCostMicros <= cap && (microsPerMs === 0 || option.estimatedCostMicros > fixed);
}

export function validateProbabilities(predictions: { probabilityFastest?: number }[]) {
  if (!predictions.some((p) => p.probabilityFastest !== undefined)) return;
  let sum = 0;
  for (const { probabilityFastest: p } of predictions) {
    if (p === undefined) throw new Error("Expected probabilities for the whole set summing to one");
    if (!Number.isFinite(p) || p < 0 || p > 1) throw new RangeError("Invalid probabilityFastest");
    sum += p;
  }
  if (Math.abs(sum - 1) >= 1e-6) throw new Error("Expected probabilities for the whole set summing to one");
}
