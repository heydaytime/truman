import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTruman } from "@truman/box/node";
import { conditions, runLab } from "../bench/lab.mjs";
import { calibrateMachine, executorMs, measure, schedule, settings } from "../bench/measure.mjs";
import { collect } from "../bench/observed.mjs";
import { itinerary } from "../bench/placement.mjs";
import { collectWidths } from "../bench/widths.mjs";

const defaults = { n: 1, seed: 155, source: "local", session: "test" };

test("saved decisions have one checked outcome and separate test sizes have both methods", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "routing-session-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const train = new Set();
  for (const mode of ["shadow", "explore", "practice", "balanced", "test"]) {
    const out = join(root, mode + ".jsonl");
    const summary = await collect({ ...defaults, n: 2, mode, out });
    assert.equal(summary.sessionRows, 20);
    const lines = (await readFile(out, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(lines.length, 20);
    if (mode === "balanced") assert.deepEqual(summary.counts, { scan: 10, index: 10 });
    for (const row of lines) {
      assert.equal(row.context.options.length, 2);
      assert.equal(row.sessionRows, 20);
      assert.equal(row.phase, "trial");
      if (mode === "test") {
        assert.equal(row.auto, undefined);
        assert.equal(train.has(row.context.workUnits), false);
        assert.deepEqual(row.measurements.map((m) => m.implementation).sort(), ["index", "scan"]);
      } else {
        train.add(row.context.workUnits);
        assert.equal(row.auto.status, "ok");
        assert.deepEqual(row.measurements, []);
      }
    }
  }
});

test("paired width sweeps cover every admitted slot count once without sharing history", async (t) => {
  const host = await createTruman({ workers: 1 });
  t.after(() => host.close());
  const handlers = [2, 3].map((slots) => ({
    profile: {
      target: "t" + slots,
      implementation: "copy",
      local: true,
      memoryMiB: 32,
      cpus: slots,
      slots,
      maxParallelism: slots,
    },
    async invoke(v) {
      return v;
    },
  }));
  const op = {
    handlers,
    name: "widths",
    version: "v1",
    maxRemoteBytes: 0,
    warmup: { count: 5, stops: 11 },
    fixture({ count, stops }) {
      const items = Array.from({ length: count }, (_, i) => stops + i);
      return { items, verify: (values) => assert.deepEqual(values, items) };
    },
  };
  const { rows, summary } = await collectWidths(host, [op], { ...defaults, unseen: true, n: 5 });
  assert.equal(summary.trialCalls, 150);
  assert.equal(rows.length, 31);
  const starts = new Map();
  for (const row of rows.slice(1)) {
    assert.equal(row.sessionRows, 31);
    const lane = (o) => o.target + ":" + o.parallelism;
    assert.deepEqual(row.measurements.map(lane).sort(), ["t2:1", "t2:2", "t3:1", "t3:2", "t3:3"]);
    assert(row.context.options.every((o) => !o.measured));
    const k = row.context.invocations;
    const byLane = starts.get(k) ?? {};
    const first = lane(row.measurements[0]);
    byLane[first] = (byLane[first] ?? 0) + 1;
    starts.set(k, byLane);
  }
  for (const lanes of starts.values()) assert.deepEqual(Object.values(lanes), [2, 2, 2, 2, 2]);
});

test("a source's benchmark sensors are never attributed to other machines", () => {
  const { machine, machineCalibrationMs } = calibrateMachine();
  assert(machineCalibrationMs > 0);
  assert(machine("device").cpuUnitsPerMs > 0);
  assert(machine("loopback").memoryMiBPerMs > 0);
  assert.equal(machine("home"), undefined);
  assert.equal(machine("cloudflare"), undefined);
});

test("each case balances its own order, even with six cases and three modes", () => {
  for (const [n, k] of [
    [2, 2],
    [6, 3],
    [6, 4],
    [4, 3],
    [12, 3],
  ]) {
    const cases = Array.from({ length: n }, (_, i) => i);
    const modes = Array.from({ length: k }, (_, i) => i);
    const plan = (seed, list = modes) => [...schedule(cases, list, 101, seed)];
    const expected = plan(13);
    assert.deepEqual(expected, plan(13));
    assert.notDeepEqual(expected, plan(14));
    assert.deepEqual(
      expected.map((x) => x.item),
      plan(13, ["auto"]).map((x) => x.item),
    );
    for (const item of cases) {
      const orders = expected.filter((x) => x.item === item).map((x) => x.sequence);
      assert.equal(orders.length, 101);
      for (const mode of modes) {
        const counts = modes.map((pos) => orders.filter((order) => order[pos] === mode).length);
        assert.equal(
          counts.reduce((a, b) => a + b),
          101,
        );
        assert(Math.max(...counts) - Math.min(...counts) <= 1);
      }
    }
  }
});

test("calibration removes planner queue and transfer terms once", () => {
  const resources = { queueMs: 2, uploadMbps: 100 };
  assert.equal(executorMs({ local: false, resources }, 100000, 15), 5);
  assert.equal(executorMs({ local: true, resources }, 100000, 15), 13);
  assert.equal(executorMs({ local: false, resources: {} }, 100000, 50), 10);
  assert.equal(executorMs({ local: false, resources }, 100000, 4), 0);
});

test("an itinerary must be optimal even in a chosen-only trial", () => {
  const {
    items: [{ points }],
    verify,
  } = itinerary({ stops: 4 }, 2, 10);
  const route = (order) => ({
    order,
    distance: order.slice(1).reduce((total, j, i) => {
      const a = points[order[i]],
        b = points[j];
      return total + Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
    }, 0),
  });
  verify([route([0, 1, 3, 2, 0])]);
  assert.throws(() => verify([route([0, 2, 1, 3, 0])]));
  assert.throws(() => verify([route([0, 1, 1, 2, 0])]));
});

function localOnly(t) {
  const relay = process.env.TRUMAN_BENCH_RELAY;
  delete process.env.TRUMAN_BENCH_RELAY;
  if (relay !== undefined)
    t.after(() => {
      process.env.TRUMAN_BENCH_RELAY = relay;
    });
}

function checkMeasurement(ctx, m) {
  assert(
    ctx.options.some(
      (o) =>
        o.target === m.target && o.implementation === m.implementation && o.parallelism === m.parallelism,
    ),
  );
  assert(Number.isFinite(m.elapsedMs) && m.elapsedMs > 0);
  assert.equal(m.sentBytes, m.target === "device" ? 0 : ctx.bytes);
}

test("paired scripts cover changing conditions, preserve failures, and never expose payloads", async (t) => {
  localOnly(t);
  const directory = await mkdtemp(join(tmpdir(), "measure-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const out = join(directory, "subdir", "stress.jsonl");
  const n = conditions.length;
  const machine = (target) => (target === "device" ? { ageMs: 4, cpuBusy: 0.4 } : undefined);
  const { summary, rows } = await runLab({ ...defaults, n, stress: true, out, machine });
  const data = await readFile(out, "utf8");
  assert.deepEqual(data.trimEnd().split("\n").map(JSON.parse), JSON.parse(JSON.stringify(rows)));
  await assert.rejects(runLab({ ...defaults, out }), { code: "EEXIST" });
  assert.equal(summary.mode, "paired");
  assert.equal(summary.unexpectedFailures, 0);
  assert.equal(rows.length, 4 * 2 * (n + 1) + 12 * n);
  assert.equal(summary.results.length, 12);
  assert.deepEqual([...new Set(rows.filter((r) => r.phase === "trial").map((r) => r.condition))], conditions);
  const versions = new Map();
  const sizes = new Map();
  let failures = 0;
  for (const [
    seq,
    { schema, session, seq: actual, condition, phase, context, measurements, auto },
  ] of rows.entries()) {
    assert.equal(actual, seq);
    assert.equal(schema, 1);
    assert.equal(session, defaults.session);
    assert.equal(context.source, defaults.source);
    for (const option of context.options) assert.deepEqual(option.machine, machine(option.target));
    const key = context.operation + "." + context.workUnits;
    if (sizes.has(key)) assert.equal(sizes.get(key), context.bytes);
    sizes.set(key, context.bytes);
    assert.match(context.version, /^[0-9a-f]{64}$/);
    const old = versions.get(context.operation);
    if (old) assert.equal(old, context.version);
    versions.set(context.operation, context.version);
    assert.doesNotMatch(
      JSON.stringify(context),
      /"(?:condition|status|elapsedMs|input|output|code|token|session|phase|seq|auto|measurements)":/,
    );
    assert(context.options.every((o) => !o.measured && !o.rejected.length));
    const expected = condition === "outage" ? ["device"] : ["device", "loopback"];
    assert.deepEqual(measurements.map((m) => m.target).sort(), expected);
    assert.deepEqual(context.options.map((o) => o.target).sort(), expected);
    assert.equal(Boolean(auto), phase === "trial");
    for (const m of [...measurements, ...(auto ? [auto] : [])]) {
      checkMeasurement(context, m);
      let status = "ok";
      if (m.target === "loopback" && condition === "timeout-remote") status = "timeout";
      if (m.target === "loopback" && condition === "failed-remote") status = "failed";
      assert.equal(m.status, status);
      if (status !== "ok") failures++;
    }
  }
  assert.equal(summary.injectedFailures, failures);
  assert.deepEqual([...versions.keys()].sort(), ["cpu", "frames", "memory", "transfer"]);
});

test("live policies see their own chosen trials and never a calibration or counterfactual outcome", async (t) => {
  localOnly(t);
  const observed = [];
  let choices = 0,
    seen = 0;
  const policy = {
    async choose(context, signal) {
      assert(!signal.aborted);
      assert.equal(choices++, observed.length);
      return { index: context.options.findIndex((o) => o.target === "loopback") };
    },
    observe(context, selection, outcome) {
      assert.equal(outcome.status, "ok");
      assert.equal(context.options[selection.index].target, "loopback");
      observed.push(context);
    },
  };
  const { summary } = await runLab({
    ...defaults,
    policy,
    onRow({ context, phase, measurements, auto }) {
      if (phase === "calibration") {
        assert.equal(choices, 0);
        assert.equal(measurements.length, 2);
        return;
      }
      assert.deepEqual(context, observed[seen++]);
      assert.equal(measurements.length, 0);
      checkMeasurement(context, auto);
      assert.equal(auto.target, "loopback");
    },
  });
  assert.equal(summary.mode, "live");
  assert.equal(choices, 12);
  assert.equal(seen, 12);
  assert.equal(observed.length, 12);
});

test("batch pins use their planned lane counts and live history describes the chosen route", async (t) => {
  localOnly(t);
  const host = await createTruman({ workers: 1 });
  t.after(() => host.close());
  const handlers = [2, 4].map((slots, i) => ({
    profile: {
      target: i ? "loopback" : "device",
      implementation: "echo",
      local: !i,
      slots,
      cpus: slots,
      maxParallelism: slots,
      memoryMiB: 64,
    },
    async invoke(size) {
      return size;
    },
  }));
  const op = {
    name: "batch",
    version: "1",
    handlers,
    maxRemoteBytes: 512,
    workUnits: (size) => size,
    endpoints: [1, 3],
    cases: [2],
    fixture(size) {
      const items = Array(size === 2 ? 8 : 1).fill(size);
      return { items, verify: (outputs) => assert.deepEqual(outputs, items) };
    },
  };
  const config = settings({ ...defaults, n: 8 });
  const policy = { choose: (ctx) => ({ index: ctx.options.findIndex((o) => o.local) }) };
  const paired = await measure(host, [op], config);
  const live = await measure(host, [op], { ...config, policy });
  for (const { context, measurements } of paired.rows) {
    assert(context.options.every((option) => !option.measured));
    for (const m of measurements) checkMeasurement(context, m);
  }
  for (const { context, auto } of live.rows) {
    if (!auto) continue;
    assert.equal(context.invocations, 8);
    assert.equal(auto.target, "device");
    assert(auto.parallelism <= 2);
    checkMeasurement(context, auto);
  }
  assert(live.rows.some((r) => r.context.options.some((o) => o.local && o.measured)));
});

test("a corrupt answer or selector error aborts instead of becoming timing data", async (t) => {
  localOnly(t);
  const host = await createTruman({ workers: 1 });
  t.after(() => host.close());
  const op = {
    name: "test",
    version: "1",
    maxRemoteBytes: 512,
    workUnits: (size) => size,
    endpoints: [1, 3],
    cases: [2],
    handlers: [
      {
        profile: { target: "device", implementation: "echo", local: true, memoryMiB: 64 },
        async invoke(size) {
          return size === 2 ? -1 : size;
        },
      },
    ],
    fixture(size) {
      return { items: [size], verify: ([v]) => assert.equal(v, size, "Wrong value") };
    },
  };
  await assert.rejects(measure(host, [op], settings(defaults)), /Wrong value/);
  const policy = {
    choose() {
      throw Error("Invalid selector");
    },
  };
  await assert.rejects(measure(host, [op], settings({ ...defaults, policy })), /Invalid selector/);
});
