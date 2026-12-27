import assert from "node:assert/strict";
import test from "node:test";
import { WorkerUsage } from "../bench/worker-usage.mjs";

test("stable creations count distinct immutable programs even across warmups and evictions", () => {
  const usage = new WorkerUsage();
  const sample = (program, boot) => usage.record("stable", { picked: "stable", program, boot });
  sample("sum-v1", "first");
  const warmup = usage.report();
  sample("sum-v1", "first");
  sample("sum-v1", "restarted");
  sample("sum-v2", "updated");
  assert.equal(warmup.byMode.stable.executions, 1);
  assert.deepEqual(usage.report().byMode.stable, {
    executions: 4,
    dynamicInvocations: 4,
    creations: 2,
    observedBoots: 3,
    creationFeeMicros: 4000,
  });
  const tomorrow = new WorkerUsage();
  tomorrow.record("stable", { picked: "stable", program: "sum-v1", boot: "restarted" });
  assert.equal(tomorrow.report().totals.creations, 1);
});

test("each fresh load and each automatic V8 selection contributes separately", () => {
  const usage = new WorkerUsage();
  for (const boot of ["warmup", "one", "two"])
    usage.record("fresh-direct", { picked: "fresh-direct", program: "sum-v1", boot });
  usage.record("fresh", { picked: "v8" });
  for (const picked of ["v8", "quickjs", "v8"]) usage.record("auto", { picked });
  for (const mode of ["control", "standard", "wasm", "quickjs"]) usage.record(mode, { picked: mode });

  const { byMode, totals } = JSON.parse(JSON.stringify(usage.report()));
  assert.equal(byMode["fresh-direct"].observedBoots, 3);
  assert.equal(byMode["fresh-direct"].creations, 3);
  assert.equal(byMode.fresh.observedBoots, null);
  assert.equal(byMode.auto.creations, 2);
  for (const mode of ["control", "standard", "wasm", "quickjs"]) assert.equal(byMode[mode].creations, 0);
  assert.deepEqual(totals, { executions: 11, dynamicInvocations: 6, creations: 6, creationFeeMicros: 12000 });
});

test("missing identity or unknown engine cannot silently undercount creations", () => {
  const usage = new WorkerUsage();
  assert.throws(() => usage.record("stable", { picked: "stable", boot: "a" }), /program ID/);
  assert.throws(() => usage.record("fresh-direct", { picked: "fresh-direct", program: "x" }), /nonce/);
  assert.throws(() => usage.record("auto", { picked: "other" }), /automatic engine/);
  assert.throws(() => usage.record("other", { picked: "other" }), /benchmark mode/);
  assert.equal(usage.report().totals.executions, 0);
});
