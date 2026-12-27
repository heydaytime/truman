import assert from "node:assert/strict";

// https://developers.cloudflare.com/dynamic-workers/pricing/
const creationMicros = 2_000;
export const modes = ["control", "standard", "wasm", "stable", "fresh-direct", "quickjs", "fresh", "auto"];

// Use one ledger across all batches, sizes and warmups for one modeled day.
// A program ID must identify immutable code and configuration.
export class WorkerUsage {
  #modes = new Map();
  #programs = new Set();

  record(mode, { picked, program, boot }) {
    assert(modes.includes(mode), "Unknown benchmark mode");
    if (mode === "auto") assert(["quickjs", "v8"].includes(picked), "Unknown automatic engine");
    else assert.equal(picked, mode === "fresh" ? "v8" : mode);

    const direct = mode === "stable" || mode === "fresh-direct";
    if (direct) {
      assert(typeof program === "string" && program.length, "Missing program ID");
      assert(typeof boot === "string" && boot.length, "Missing isolate nonce");
    }

    if (!this.#modes.has(mode))
      this.#modes.set(mode, { executions: 0, dynamicInvocations: 0, boots: direct ? new Set() : null });
    const row = this.#modes.get(mode);
    row.executions++;
    if (direct || picked === "v8") row.dynamicInvocations++;
    row.boots?.add(boot);
    if (mode === "stable") this.#programs.add(program);
  }

  report() {
    const byMode = {};
    const totals = { executions: 0, dynamicInvocations: 0, creations: 0, creationFeeMicros: 0 };
    for (const [mode, { executions, dynamicInvocations, boots }] of this.#modes) {
      // Eviction can change the boot count without changing the billable ID.
      const creations = mode === "stable" ? this.#programs.size : dynamicInvocations;
      const creationFeeMicros = creations * creationMicros;
      byMode[mode] = {
        executions,
        dynamicInvocations,
        creations,
        observedBoots: boots?.size ?? null,
        creationFeeMicros,
      };
      totals.executions += executions;
      totals.dynamicInvocations += dynamicInvocations;
      totals.creations += creations;
      totals.creationFeeMicros += creationFeeMicros;
    }
    return {
      model: {
        description:
          "Offline estimate of Dynamic Worker creation fees for one day with no allowance remaining. " +
          "Includes warmups and controls. Excludes requests, CPU and other charges.",
        creationMicros,
        remainingAllowance: 0,
        currency: "USD",
      },
      byMode,
      totals,
    };
  }
}
