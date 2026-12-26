import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Timings } from "../../boxes/src/history.ts";
import { load, verify, score, feasible, route, freshQueue, summary } from "./score.mjs";
import { observe, planner } from "./plan.mjs";
import { schedule, expected } from "./fixtures.mjs";

const wasm = readFileSync(
  process.env.PLACEMENT_WASM ?? new URL("../../dist/triage/router.wasm", import.meta.url),
);
const plan = planner(wasm);
const traces = ["first", "repeat"].map((name) => load(new URL(name + ".json.gz", import.meta.url)));

test("both full sessions replay in order from selected observations alone", () => {
  for (const trace of traces) {
    verify(trace, plan);
    assert.equal(trace.split, "baseline");
    assert.equal(trace.calibration.device.samples.length + trace.calibration.home.samples.length, 24);
    assert.deepEqual(
      [0, 1, 2].map((n) => trace.rows.filter((r) => feasible(r).length === n).length),
      [16, 64, 288],
    );
    const local = score(trace.rows, "localOnly");
    assert.equal(local.failed, 64);
    assert.equal(local.localFailuresAvoidable, 48);
    assert.equal(local.late, 16);
    assert.equal(score(trace.rows, "remoteOnly").failed, 32);
    for (const p of ["shortQueue", "localFirst", "remoteFirst", "random", "hindsight"]) {
      const result = score(trace.rows, p);
      assert.equal(result.failed, 0);
      assert.equal(result.correctRejects, 16);
      assert.equal(result.completed, 352);
    }
  }
});

test("stale queue replay isolates the missing signal and stays separate", () => {
  const trace = load(new URL("stale.json.gz", import.meta.url));
  verify(trace, plan);
  assert.throws(() => summary(traces[0], trace));
  assert.equal(new Set(trace.rows.map((row) => row.pair.home.sent)).size, 1);
  const revealed = freshQueue(trace, plan);
  assert.equal(revealed.length, 64);
  for (const [i, decision] of revealed.entries()) {
    assert.equal(decision.target, trace.rows[i].job.hidden ? "home" : "device");
    assert.equal(decision.ms, trace.rows[i].pair[decision.target].ms);
  }
  const { all, choice } = summary(...traces);
  assert.equal(all.find((s) => s.policy === "truman").completed, 704);
  assert.equal(choice.find((s) => s.policy === "truman").jobs, 576);
});

test("unexpected worker failure, missing job, changed choice and invalid Wasm request surface", () => {
  const trace = structuredClone(traces[0]);
  const row = trace.rows.find((r) => r.job.name === "memory");
  row.pair.device.error = "timeout";
  assert.throws(() => verify(trace), /memory/);
  row.pair.device.error = "memory";
  row.selected.target = "device";
  assert.throws(() => verify(trace, plan));
  trace.rows.pop();
  assert.throws(() => verify(trace), /367/);
  assert.throws(() => plan({ candidates: [] }), /request|candidate/);
});

test("late, failed, rejected and slower routes count separately", () => {
  const row = {
    job: { deadline: 5, name: "test" },
    overhead: 2,
    choices: ["device", "home"],
    selected: { target: "home" },
    pair: { device: { ms: 2 }, home: { ms: 4, sent: 12, received: 9 } },
  };
  const result = score([row], "truman");
  assert.equal(result.avoidableMisses, 1);
  assert.equal(result.late, 1);
  assert.equal(result.slowerOffloads, 1);
  assert.equal(result.worst.loss, 2);
  assert.equal(result.upload, 12);
  assert.equal(result.totalMs, 6);
  row.selected.target = null;
  assert.equal(score([row], "truman").falseRejects, 1);
  row.pair.home.error = "memory";
  assert.equal(score([row], "remoteOnly").failed, 1);
  row.pair.device.error = "memory";
  assert.equal(score([row], "truman").correctRejects, 1);
  assert.equal(route(row, "hindsight"), null);
});

test("history retains round trip, excludes modeled queue and upload, skips expired work", () => {
  const history = new Timings();
  const c = { target: "home", implementation: "cpu", queueMs: 10, uploadMbps: 8 };
  const req = { policy: { deadlineMs: 20 }, candidates: [c], workUnits: 1, bytes: 1000 };
  for (const ms of [10, 15, 20]) observe(history, req, c, ms, 0, 1);
  assert.deepEqual(
    history.matching(1000, 1, 1).map((m) => m.elapsedMs),
    [4],
  );
});

test("reserved mix adds new conditions and sizes, reference handles wrapped CUDA arithmetic", () => {
  const jobs = [...schedule("reserved")];
  assert(jobs.some((j) => j.name === "combined"));
  assert(![...schedule("baseline")].some((j) => j.name === "combined"));
  assert(jobs.filter((j) => j.name === "parallel").every((j) => j.units === 19));
  assert.equal(expected({ op: "cuda", input: 65535 })[1], 0);
});

test(
  "Linux worker enforces memory and data isolation on real requests",
  {
    skip: process.platform !== "linux",
  },
  async () => {
    const { execFileSync } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    const cases = [
      ["heap", 0, 96],
      ["device-db", 7, 1],
      ["home-db", 7, 1],
      ["chain", 16512, 2],
    ];
    const input = cases.map((c) => JSON.stringify([...c, "", 0]) + "\n").join("");
    const text = execFileSync(
      "python3",
      [fileURLToPath(new URL("./worker.py", import.meta.url)), "device"],
      {
        input,
        encoding: "utf8",
        timeout: 20000,
      },
    );
    const [profile, memory, local, remote, chain] = text.trim().split("\n").map(JSON.parse);
    assert.equal(profile.cpus, 1);
    assert.equal(memory.error, "memory");
    assert.equal(local.value, 49);
    assert.equal(remote.error, "missing-db");
    assert.equal(chain.value, expected({ op: "chain", input: 16512, units: 2 }));
  },
);
