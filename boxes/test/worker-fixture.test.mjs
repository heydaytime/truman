import assert from "node:assert/strict";
import test from "node:test";
import { openWorkerFixture } from "../bench/worker-fixture.mjs";
import { modes, WorkerUsage } from "../bench/worker-usage.mjs";

test("local Worker baselines agree and only the direct loader paths share fixture IDs", async (t) => {
  const mf = await openWorkerFixture();
  t.after(() => mf.dispose());
  const probe = await mf.getWorker();
  const usage = new WorkerUsage();
  const ids = new Map();
  for (const name of ["tiny", "sum", "16384", "100000"]) {
    let reference;
    for (const mode of modes) {
      const batch = await probe.sample(1, mode, name, 2);
      assert.equal(batch.length, 2);
      for (const item of batch) {
        usage.record(mode, item);
        if (mode === "stable" || mode === "fresh-direct") {
          const key = Number(name) ? "loop" : name;
          if (!ids.has(key)) ids.set(key, item.program);
          assert.equal(item.program, ids.get(key));
        }
      }
      if (mode === "control") continue;
      const values = batch.map((item) => item.output);
      reference ??= values;
      assert.deepEqual(values, reference);
    }
  }
  const { byMode } = usage.report();
  assert.equal(byMode.auto.creations, 0);
  assert.equal(byMode.stable.creations, 3);
  assert.equal(byMode["fresh-direct"].observedBoots, 8);
  assert.equal(byMode["fresh-direct"].creations, 8);
  assert.equal(byMode.fresh.creations, 8);
  await assert.rejects(async () => probe.sample(1, "stable", "arbitrary code", 1), /Bad sample/);
});
