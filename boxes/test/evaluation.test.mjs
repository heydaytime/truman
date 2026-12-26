import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { evaluateExploration, LearnedRouter, ProjectPredictor } from "@truman/box/node";

const capMs = 100;
const estimate = (rows, expectedJobs = rows.length) => evaluateExploration(rows, { expectedJobs, capMs });
const option = (i) => ({
  target: "local",
  implementation: "method" + i,
  parallelism: 1,
  local: true,
  estimatedCostMicros: 0,
  resources: {},
});
const context = {
  source: "desk",
  operation: "edit",
  version: "v1",
  bytes: 20,
  invocations: 1,
  options: [option(0), option(1)],
};
const run = (index, ms, p = [0.2, 0.8], status = "ok") => ({
  schema: 1,
  context: { ...context, options: p.map((_, i) => option(i)) },
  selection: {
    index,
    ranking: {
      recommended: 1,
      probabilities: p,
      comparable: true,
      reason: index === 1 ? "ranked" : "explored",
      // Deliberately wrong forecasts. These are not assignment probabilities.
      predictions: p.map((_, i) => ({
        ms: i === 0 ? 12 : 95,
        uncertainty: 15,
        probabilityFastest: i === 0 ? 1 : 0,
      })),
    },
  },
  outcome: { status, elapsedMs: ms + 11, selectionMs: 4, calibrationMs: 7, sentBytes: 0 },
});

test("known action probabilities correct biased timings with a third possible action", () => {
  const p = [0.1, 0.2, 0.7];
  const group = [run(0, 75, p), run(1, 25, p), run(1, 25, p), ...Array(7).fill(run(2, 89, p))];
  const result = estimate(Array(1000).fill(group).flat());
  assert.equal(result.jobs, 10000);
  assert.equal(result.disagreements, 10000);
  assert.equal(result.unsupported, 0);
  assert.deepEqual(result.draws, { planner: 1000, recommendation: 2000, other: 7000 });
  assert.ok(Math.abs(result.savedMsPerJob - 50) < 1e-8);
  assert.ok(result.interval95Ms[0] > 0 && result.interval95Ms[0] < 50 && result.interval95Ms[1] > 50);
  const short = estimate(group);
  assert.deepEqual(short.interval95Ms, [-100, 100]);
});

test("failures count at the fixed loss cap and agreement dilutes the per-job effect", () => {
  const agree = run(0, 3, [1, 0]);
  agree.selection.ranking.recommended = 0;
  const probe = { schema: 1, selection: { probe: true } };
  const fixed = {
    schema: 1,
    context: { options: [option(0)] },
    selection: { index: 0 },
    outcome: agree.outcome,
  };
  for (const status of ["failed", "timeout", "cancelled", "ok"]) {
    const rows = [
      run(0, 20, [0.5, 0.5]),
      run(1, status === "ok" ? 500 : 1, [0.5, 0.5], status),
      agree,
      fixed,
      probe,
    ];
    const result = estimate(rows, 4);
    assert.equal(result.disagreements, 2);
    assert.ok(Math.abs(result.savedMsPerJob + 40) < 1e-8);
    assert.deepEqual(result.interval95Ms, [-50, 50]);
  }
  assert.equal(estimate([agree]).savedMsPerJob, 0);
});

test("a deterministic disagreement or missing arm cannot establish a gain", () => {
  for (const row of [run(0, 10, [1, 0]), run(1, 3, [0, 1])]) {
    const result = estimate([row, run(0, 75), run(1, 25)]);
    assert.equal(result.unsupported, 1);
    assert.equal(result.savedMsPerJob, null);
    assert.deepEqual(result.interval95Ms, [-100, 100]);
  }
  const sparse = estimate([run(1, 3, [1e-10, 1 - 1e-10])]);
  assert.equal(sparse.savedMsPerJob, null);
  assert.deepEqual(sparse.interval95Ms, [-100, 100]);
});

test("an incomplete log, invalid assigned chance or corrupt latency is rejected", () => {
  assert.throws(() => estimate([run(0, 10)], 2), /complete log/);
  for (const p of [
    [0, 1],
    [Number.MIN_VALUE, 1],
    [0.1, 0.5],
    [2, -1],
    [NaN, NaN],
  ])
    assert.throws(() => estimate([run(0, 15, p)]), /probabilit/);
  const missing = run(1, 5);
  delete missing.selection.ranking;
  assert.throws(() => estimate([missing]), /Missing ranking/);
  assert.throws(() => estimate([run(0, -5)]), /latency/);
  for (const key of ["elapsedMs", "selectionMs", "calibrationMs"]) {
    for (const invalid of [null, true, "100", Infinity, NaN]) {
      const row = run(0, 10);
      row.outcome[key] = invalid;
      assert.throws(() => estimate([row]), /time/);
    }
  }
  const broken = run(0, 10);
  broken.selection.probe = "false";
  assert.throws(() => estimate([broken]), /record/);
  const invalid = run(0, 10);
  invalid.selection.ranking.recommended = 0;
  invalid.selection.ranking.predictions[1].ms = null;
  assert.throws(() => estimate([invalid]), /latency/);
  assert.throws(() => estimate([run(1, 10, undefined, "oops")]), /Unknown/);
  assert.throws(() => evaluateExploration([], { expectedJobs: 1, capMs: Infinity }), /cap/);
});

test("rare draws never display infeasible positive or negative savings", () => {
  for (const p of [
    [0.01, 0.99],
    [0.99, 0.01],
  ]) {
    const rows = [run(0, 100, p), run(1, 100, p)];
    for (const r of rows) for (const forecast of r.selection.ranking.predictions) forecast.ms = 10;
    const result = estimate(rows);
    assert.equal(result.unsupported, 0);
    assert.equal(result.savedMsPerJob, null);
    assert.deepEqual(result.interval95Ms, [-100, 100]);
  }
});

test("a high-weight surprise cannot reverse the sign of the reported interval", () => {
  for (const surprise of [0, 100]) {
    const rows = Array.from({ length: 999 }, (_, i) => run(i % 2, i % 2 ? 10 : 20, [0.5, 0.5]));
    rows.push(run(0, surprise, [0.001, 0.999]));
    for (const row of rows) {
      row.selection.ranking.predictions[0].ms = 20;
      row.selection.ranking.predictions[1].ms = 10;
    }
    const result = estimate(rows);
    assert.equal(result.savedMsPerJob, null);
    assert(result.interval95Ms[0] > 0 && result.interval95Ms[0] < 10 && result.interval95Ms[1] > 10);
  }
});

test("the policy logs probabilities before feedback and before exploration expires", async () => {
  const records = [];
  const chances = [0.1, 0.7, 0.2];
  const policy = new LearnedRouter({
    predictor: {
      predict: () => [
        { ms: 10, uncertainty: 3 },
        { ms: 9, uncertainty: 3 },
      ],
    },
    onRecord: (r) => records.push(r),
    mode: "explore",
    exploration: {
      probability: 0.5,
      allow: () => true,
      maxAttempts: 1,
      maxPenaltyMs: 5,
      maxRemoteBytes: 0,
      maxCostMicros: 0,
      random: () => chances.shift(),
    },
  });
  for (let i = 0; i < 3; i++) {
    const selection = await policy.choose(context, new AbortController().signal);
    await policy.observe(context, selection, run(selection.index, selection.index ? 9 : 10).outcome);
  }
  assert.deepEqual(
    records.map((r) => r.selection.ranking.probabilities),
    [
      [0.5, 0.5],
      [0, 1],
      [0, 1],
    ],
  );
  assert.equal(estimate(records).unsupported, 2);
  assert.equal(estimate(records).savedMsPerJob, null);
});

test("hiding unchosen timings on held-out lookups recovers the paired effect in expectation", async () => {
  const base = new URL("../../eval/routing/", import.meta.url);
  const model = new ProjectPredictor(JSON.parse(await readFile(new URL("lookup.json", base), "utf8")));
  const lines = gunzipSync(await readFile(new URL("observed-test.jsonl.gz", base)))
    .toString()
    .trim()
    .split("\n");
  const limit = 10;
  let paired = 0;
  const cases = lines.map((line) => {
    const { context, measurements } = JSON.parse(line);
    const predictions = model.predict(context);
    const recommended = Number(predictions[1].ms < predictions[0].ms);
    const costs = context.options.map((o) => {
      const m = measurements.find(
        (a) =>
          a.target === o.target && a.implementation === o.implementation && a.parallelism === o.parallelism,
      );
      assert.equal(m.status, "ok");
      return m.elapsedMs;
    });
    paired += Math.min(limit, costs[0]) - Math.min(limit, costs[recommended]);
    return (u, p) => {
      const index = recommended && u < p ? 1 : 0;
      return {
        schema: 1,
        context,
        selection: {
          index,
          ranking: { recommended, predictions, probabilities: recommended ? [1 - p, p] : [1, 0] },
        },
        outcome: { status: "ok", elapsedMs: costs[index], selectionMs: 0, sentBytes: 0 },
      };
    };
  });
  assert.equal(cases.length, 480);
  const evaluate = (rows) => evaluateExploration(rows, { expectedJobs: cases.length, capMs: limit });
  const fixed = evaluate(cases.map((pick) => pick(0, 0)));
  assert(fixed.unsupported > 0);
  assert.equal(fixed.savedMsPerJob, null);

  // Ten complementary, reproducible masks assign each disputed job once to the alternative.
  // Each call sees only one timing per job. Averaging enumerates the assignment expectation.
  let state = 113;
  const offsets = cases.map(() => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % 10);
  let total = 0;
  for (let pass = 0; pass < 10; pass++) {
    const result = evaluate(cases.map((pick, i) => pick((((offsets[i] + pass) % 10) + 0.5) / 10, 0.1)));
    assert.equal(result.unsupported, 0);
    assert.notEqual(result.savedMsPerJob, null);
    total += result.savedMsPerJob;
  }
  assert(Math.abs(total / 10 - paired / cases.length) < 1e-10);
});
