import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { compare } from "../bench/compare.mjs";

const cli = fileURLToPath(new URL("../bench/compare.mjs", import.meta.url));

function run(n, ...args) {
  const env = {
    ...process.env,
    BENCH_N: String(n),
    BENCH_SOURCE: "studio",
    BENCH_SESSION: "holdout",
    BENCH_SEED: "103",
  };
  delete env.TRUMAN_BENCH_RELAY;
  delete env.TRUMAN_BENCH_KEY;
  return promisify(execFile)(process.execPath, [cli, ...args], { env, timeout: 60000 });
}

test("live CLI matches blocks, charges setup, and skips probes for fixed pins", async () => {
  const { stdout } = await run(1, "--suite", "lab", "--blocks", "2");
  const rows = stdout.trim().split("\n").map(JSON.parse);
  assert.equal(rows.length, 16);
  assert.equal(new Set(rows.map((r) => r.session)).size, rows.length);
  const groups = Object.values(Object.groupBy(rows, (r) => r.block));
  assert.equal(groups.length, 2);
  assert.notEqual(groups[0][0].workload, groups[1][0].workload);
  for (const group of groups) {
    assert.deepEqual(group.map((r) => r.policy).sort(), [
      "auto",
      "cold",
      "local",
      "primed",
      "quick",
      "regression",
      "remote",
      "static",
    ]);
    assert.equal(new Set(group.map((r) => r.workload)).size, 1);
    for (const row of group) {
      assert.equal(row.source, "studio");
      assert.equal(row.suite, "lab");
      assert.equal(row.trialMs.length, 12);
      const fixed = ["local", "remote"].includes(row.policy);
      const zeroProbes = fixed || row.policy === "cold";
      const local = row.policy === "primed";
      assert.equal(row.calibrationCalls, zeroProbes ? 0 : local ? 4 : 32);
      assert.equal(row.configuration.kind, row.policy);
      assert.equal(row.configuration.calibration, zeroProbes ? "none" : local ? "local" : "fit");
      assert.equal(row.rankedCalls, row.policy === "regression" ? 12 : 0);
      assert.equal(row.modelMs > 0, row.policy === "regression");
      assert.deepEqual(row.conditions, { warm: { verified: 12, failures: 0, timeouts: 0 } });
      assert.equal(row.calibrationMs === 0, zeroProbes);
      assert.equal(row.calibrationSentBytes === 0, zeroProbes || local);
      assert.equal(row.verified, row.trialMs.length + row.calibrationCalls);
      assert(row.setupMs > 0);
      if (row.policy === "regression")
        assert(row.machineCalibrationMs > 0 && row.machineCalibrationMs <= row.setupMs);
      else assert.equal(row.machineCalibrationMs, undefined);
      assert(row.trialMs.every((v) => v > 0));
      assert(row.totalMs >= row.trialMs.reduce((a, b) => a + b) + row.setupMs + row.calibrationMs);
      assert.equal(row.failures + row.timeouts + row.wrong + row.violations, 0);
      if (row.policy !== "cold" && !local) assert.equal(row.sentBytes === 0, row.policy === "local");
      if (fixed) assert.deepEqual(row.lanes, { [row.policy === "local" ? "device-1" : "loopback-1"]: 12 });
    }
  }
});

test("stress keeps rejected, failed and timed-out requests in the denominator", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "compare-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const out = join(root, "reports", "result.jsonl");
  const args = ["--suite=stress", "--policies=remote", "--out", out];
  assert.equal((await run(8, ...args)).stdout, "");
  const result = JSON.parse(await readFile(out, "utf8"));
  assert.equal(result.calibrationCalls, 0);
  assert.equal(result.trialMs.length, 96);
  assert.equal(result.failures, 24);
  assert.equal(result.timeouts, 12);
  assert.equal(result.verified, 60);
  assert.equal(result.conditions.outage.failures, 12);
  assert.equal(result.conditions["timeout-remote"].timeouts, 12);
  assert.equal(result.conditions["failed-remote"].failures, 12);
  assert.equal(result.conditions.recovery.verified, 12);
  assert.equal(result.conditions.outage.remoteAttempts, 0);
  assert.equal(result.conditions.recovery.remoteAttempts, 12);
  assert.deepEqual(result.lanes, { "loopback-1": 60 });
  assert.equal(result.wrong + result.violations, 0);
  await assert.rejects(run(8, ...args), /EEXIST/);
});

test("catalog compares two algorithms on one device with bounded local practice and exploration", async () => {
  const result = await run(2, "--suite=catalog", "--policies=scan,index,cold,quick,online,explore");
  const rows = result.stdout.trim().split("\n").map(JSON.parse);
  assert.equal(new Set(rows.map((r) => r.workload)).size, 1);
  assert.equal(rows.length, 6);
  for (const row of rows) {
    const practice = { quick: 8, online: 6, explore: 6 }[row.policy] ?? 0;
    assert.equal(row.calibrationCalls, practice);
    assert.equal(row.verified, 12 + practice);
    assert.equal(row.sentBytes, 0);
    assert.equal(row.failures + row.timeouts, 0);
    assert.ok(row.explored <= (row.policy === "explore" ? 10 : 0));
    assert.equal(Object.keys(row.lookups).length, 6);
    for (const { scan, index } of Object.values(row.lookups)) assert.equal(scan + index, 2);
    if (["scan", "index"].includes(row.policy)) assert.deepEqual(row.lanes, { [row.policy + "-1"]: 12 });
  }
});

test("invalid policy sets fail before opening a service", async () => {
  const opts = { suite: "lab", session: "test", source: "local", seed: 1, n: 1 };
  await assert.rejects(compare({ ...opts, policies: "auto,auto" }), /Duplicate policy/);
  await assert.rejects(compare({ ...opts, policies: "missing" }), /Unknown policy/);
  await assert.rejects(compare({ ...opts, model: ["local=x"] }), /Duplicate policy/);
  await assert.rejects(compare({ ...opts, model: ["unnamed"] }), /Expected --model/);
  await assert.rejects(compare({ ...opts, stream: ["fresh=unknown,48,192,25,19"] }), /Expected --stream/);
  await assert.rejects(compare({ ...opts, stream: ["fresh=tiny,48,16,25,19"] }), /Invalid stream/);
  await assert.rejects(
    compare({ ...opts, stream: ["fresh=tiny,48,192,25,19"], model: ["fresh=a"] }),
    /Duplicate/,
  );
  await assert.rejects(compare({ ...opts, blocks: 0 }), /--blocks/);
  await assert.rejects(compare({ ...opts, "rank-widths": ["auto"] }), /--rank-widths/);
  await assert.rejects(compare({ ...opts, reuse: ["local"] }), /--reuse/);
  await assert.rejects(compare({ ...opts, background: ["cold"] }), /--background/);
  await assert.rejects(compare({ ...opts, "no-cooldown": ["cold"] }), /--no-cooldown/);
  await assert.rejects(
    compare({ ...opts, model: ["x=unused.json"], "prime-local": ["x"], unprimed: ["x"] }),
    /--prime-local/,
  );
});

test("one checked local fixture per operation never sends calibration data", async () => {
  const model = fileURLToPath(new URL("../../eval/routing/width.json", import.meta.url));
  const { stdout } = await run(
    1,
    "--suite=lab",
    "--unseen",
    "--policies=localSample,primed",
    "--model=localSample=" + model,
    "--prime-local=localSample",
    "--personalize=localSample",
  );
  for (const row of stdout.trim().split("\n").map(JSON.parse)) {
    assert.equal(row.configuration.calibration, "local");
    assert.equal(row.calibrationCalls, 5);
    assert.equal(row.verified, 20);
    assert.equal(row.calibrationSentBytes, 0);
    assert.equal(row.rankedCalls, row.policy === "primed" ? 0 : 15);
    assert(row.calibrationMs > 0);
  }
});

test("unseen jobs and a model with local corrections run with zero task probes", async () => {
  const model = fileURLToPath(new URL("../../eval/routing/distilled.json", import.meta.url));
  const result = await run(
    1,
    "--suite=lab",
    "--unseen",
    "--policies=adaptive",
    "--model=adaptive=" + model,
    "--unprimed=adaptive",
    "--personalize=adaptive",
    "--reuse=adaptive",
  );
  const row = JSON.parse(result.stdout);
  assert.equal(row.trialMs.length, 15);
  assert.deepEqual(row.configuration, {
    kind: "compact",
    calibration: "none",
    personalized: true,
    rankWidths: false,
    reuse: { windowMs: 120_000, maxPenaltyMs: 150 },
    device: "js",
    checkpointSha256: createHash("sha256")
      .update(await readFile(model))
      .digest("hex"),
    unseen: true,
  });
  assert.equal(row.verified, 15);
  assert.ok(row.coldRankings > 0 && row.startedForReuse <= row.coldRankings);
  assert.equal(row.calibrationCalls, 0);
  assert.equal(row.failures + row.timeouts, 0);
  assert.ok(row.machineCalibrationMs > 0);
});

test("a short calibration pass counts each verified fixture and its transfer", async () => {
  const model = fileURLToPath(new URL("../../eval/routing/distilled.json", import.meta.url));
  const args = [
    "--suite=lab",
    "--policies=short",
    "--model=short=" + model,
    "--fixtures=short",
    "--rank-widths=short",
    "--personalize=short",
  ];
  const result = await run(1, ...args);
  const row = JSON.parse(result.stdout);
  assert.equal(row.trialMs.length, 12);
  assert.equal(row.calibrationCalls, 24);
  assert.equal(row.verified, 36);
  assert.ok(row.calibrationSentBytes > 0);
  assert.ok(row.calibrationMs > 0);
  assert.ok(row.sentBytes >= row.calibrationSentBytes);
  await assert.rejects(run(1, ...args, "--unprimed=short"), /--fixtures/);
});

test("decision timing uses only eligible metadata, with no handler invocations", async () => {
  const { score } = await import("../bench/score.mjs");
  const model = fileURLToPath(new URL("../../eval/routing/distilled.json", import.meta.url));
  const input = fileURLToPath(new URL("../../eval/routing/cloud.jsonl.gz", import.meta.url));
  const result = await score({ model, input });
  assert.equal(result.n, 48);
  assert.equal(result.device, "js");
  assert(result.firstMs > 0 && result.setupMs > 0 && result.meanMs > 0);
  assert(result.p99Ms >= result.p95Ms && result.p95Ms >= result.p50Ms);
  const grouped = await score({ model, input, rounds: "2", concurrency: "7" });
  assert.equal(grouped.n, 96);
  assert.equal(grouped.concurrency, 7);
  assert.equal(grouped.requestsPerSecond, 96000 / grouped.totalMs);
  await assert.rejects(score({ model, input, concurrency: "65" }), /concurrent requests/);
});

test("prequential interval diagnostics account for the full held-out cloud sample", async () => {
  const { intervals } = await import("../bench/intervals.mjs");
  const model = fileURLToPath(new URL("../../eval/routing/distilled.json", import.meta.url));
  const input = fileURLToPath(new URL("../../eval/routing/cloud.jsonl.gz", import.meta.url));
  const result = await intervals({ model, input });
  assert.equal(result.successes, 48);
  assert.equal(result.failures + result.single, 0);
  assert.ok(result.adjusted.coverage >= result.fixed.coverage);
  assert.ok(result.adjusted.meanLogRadius > result.fixed.meanLogRadius);
  assert.ok(result.adjusted.meanIntervalScore > 0);
});
