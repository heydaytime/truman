import type { Measurement } from "./planner.js";

const byteRange = (bytes: number) => Math.ceil(Math.log2(Math.max(1024, bytes)));
const workRange = (workUnits: number) => Math.ceil(Math.log2(workUnits));

/**
 * The Rust planner reads the five newest matching samples. Limit each bucket
 * to that count before evicting information about a different implementation.
 */
export class Timings {
  readonly #entries: { workload?: string; sample: Measurement; size: number; work: number }[] = [];

  record(sample: Measurement, workload?: string) {
    const size = byteRange(sample.bytes),
      work = workRange(sample.workUnits);
    let matches = 0;
    for (let i = this.#entries.length - 1; i >= 0; i--) {
      const entry = this.#entries[i],
        m = entry.sample;
      if (
        entry.workload === workload &&
        entry.size === size &&
        entry.work === work &&
        m.invocations === sample.invocations &&
        m.parallelism === sample.parallelism &&
        m.target === sample.target &&
        m.implementation === sample.implementation &&
        m.warm === sample.warm &&
        ++matches === 5
      ) {
        this.#entries.splice(i, 1);
        break;
      }
    }
    if (this.#entries.length === 64) this.#entries.shift();
    this.#entries.push({ workload, sample, size, work });
  }
  matching(bytes: number, workUnits: number, invocations?: number, workload?: string) {
    const size = byteRange(bytes),
      work = workRange(workUnits);
    const result: Measurement[] = [];
    for (const e of this.#entries) {
      if (
        e.workload === workload &&
        e.size === size &&
        e.work === work &&
        e.sample.invocations === invocations
      )
        result.push(e.sample);
    }
    return result;
  }
  clear() {
    this.#entries.length = 0;
  }
  diagnostics() {
    return structuredClone(this.#entries.map((e) => e.sample));
  }
}
