import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, rm, stat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import {
  createTruman,
  Calibration,
  CompactPredictor,
  evaluateExploration,
  LearnedRouter,
  OnlineRegression,
  ProjectPredictor,
  RoutingDatabase,
  RoutingObservationError,
  summarizeRouting,
  writeRoutingSession,
} from "@truman/box/node";

const device = { target: "device", implementation: "cpu", local: true, memoryMiB: 256, baseMs: 1 };
const other = {
  target: "studio",
  implementation: "gpu",
  local: false,
  memoryMiB: 512,
  baseMs: 5,
  costMicros: 2,
};
const identity = { operation: "features", source: "edge", version: "v3" };
const signal = new AbortController().signal;
const scores = (a = 5, b = 1, uncertainty = 0) => ({
  predict: (c) => c.options.map((o) => ({ ms: o.local ? a : b, uncertainty })),
});
const ok = (elapsedMs) => ({ status: "ok", elapsedMs, selectionMs: 0, sentBytes: 0 });

test("Rust and JavaScript agree on every archived CPU and GPU decision", async () => {
  const base = new URL("../../eval/routing/", import.meta.url);
  const model = new CompactPredictor(JSON.parse(await readFile(new URL("distilled.json", base), "utf8")));
  const lines = gunzipSync(await readFile(new URL("native.jsonl.gz", base)))
    .toString()
    .trim()
    .split("\n");
  let checked = 0;
  for (const line of lines) {
    const { context, ranking, auto } = JSON.parse(line);
    if (!ranking) continue;
    const forecasts = model.predict(context);
    const chosen = ranking.index;
    assert.equal(forecasts[chosen].ms, Math.min(...forecasts.map((p) => p.ms)));
    assert.equal(context.options[chosen].implementation, auto.implementation);
    for (const [i, prediction] of forecasts.entries()) {
      for (const field of ["ms", "uncertainty", "probabilityFastest"]) {
        const expected = ranking.predictions[i][field];
        assert(Math.abs(prediction[field] - expected) <= 1e-10 * Math.max(1, expected), field);
      }
    }
    checked++;
  }
  assert.equal(checked, 960);
});

async function fixture(t, policy, opts = {}) {
  const host = await createTruman({ workers: 1 });
  t.after(() => host.close());
  const calls = [];
  const handlers = [device, other].map((profile) => ({
    profile,
    async invoke(v) {
      calls.push(profile.target);
      return v.id;
    },
  }));
  const task = (overrides = {}, h = handlers) =>
    host.task(h, {
      routing: { ...identity, policy, ...opts },
      workUnits: (v) => v.units ?? 1,
      ...overrides,
    });
  return { calls, handlers, task };
}

test("only eligible metadata goes to a selector, and mutations cannot change eligibility", async (t) => {
  let measured, selected;
  const policy = {
    choose(context) {
      selected = structuredClone(context);
      context.options[0].target = "studio";
      context.options[0].resources.local = false;
      return { index: 0 };
    },
    observe(context, selection, outcome) {
      measured = { context, selection, outcome };
    },
  };
  const { task, calls } = await fixture(t, policy, {
    machine: () => ({ freeMiB: 360, cpuBusy: 0.5, ageMs: 3, secret: "handler-secret" }),
  });
  const local = task({ policy: { localOnly: true } });
  const input = { id: "private-task-text", units: 9123, path: "/private" };
  assert.equal(local.preview(input).target, "device");
  assert.equal(local.choices(input).options.length, 1);
  assert.equal(selected, undefined);
  const { decision, value } = await local.run(input);
  assert.equal(value, input.id);
  assert.equal(decision.target, "device");
  assert.deepEqual(measured.context, selected);
  assert.equal(measured.context.workUnits, 9123);
  assert.equal(measured.context.options[0].machine.cpuBusy, 0.5);
  assert.doesNotMatch(JSON.stringify(measured), /private|secret|studio/);
  assert.deepEqual(calls, ["device"]);
});

test("latency ranking cannot override cost, locality, pins, deadlines, byte caps or availability", async (t) => {
  const router = new LearnedRouter({ mode: "live", predictor: scores() });
  const { task, calls } = await fixture(t, router);
  const v = { id: 3 };
  for (const selector of [
    { objective: "cost" },
    { objective: "preferLocal" },
    { target: "device" },
    { implementation: "cpu" },
  ])
    await task().run(v, selector);
  for (const policy of [
    { localOnly: true },
    { allowedTargets: ["device"] },
    { maxRemoteBytes: 0 },
    { maxCostMicros: 1 },
    { allowedImplementations: ["cpu"] },
  ])
    await task({ policy }).run(v);
  assert.ok(calls.every((t) => t === "device"));
  const result = await task().run(v);
  assert.equal(result.decision.target, "studio");
  assert.equal(result.selection.ranking.recommended, result.selection.index);
  assert.equal(result.sentBytes, Buffer.byteLength(JSON.stringify(v)));
  await assert.rejects(task({ policy: { deadlineMs: 0.001 } }).run(v));
  assert.equal(calls.length, 10);
});

test("fresh admission rejects a stale route, changed lane count or a changing cost ceiling before invocation", async (t) => {
  let free = true;
  const { task, handlers, calls } = await fixture(t, {
    choose(context) {
      free = false;
      return { index: context.options.findIndex((o) => !o.local) };
    },
  });
  handlers[1].resources = () => ({ available: free });
  await assert.rejects(task().run({ id: 1 }), /no longer eligible/);
  free = true;
  handlers[1].profile = { ...other, slots: 2, cpus: 2, maxParallelism: 2 };
  handlers[1].resources = () => ({ slots: free ? 2 : 1 });
  await assert.rejects(task().batch([{ id: 1 }, { id: 2 }], 2), /no longer eligible/);
  assert.deepEqual(calls, []);
});

test("losing eligibility after a randomized choice invalidates the one-attempt experiment", async (t) => {
  let free = true;
  const records = [];
  const router = new LearnedRouter({
    predictor: scores(1, 2, 2),
    mode: "explore",
    exploration: {
      probability: 0.5,
      allow: () => true,
      maxAttempts: 1,
      maxRemoteBytes: 1000,
      maxCostMicros: 10,
      maxPenaltyMs: 10,
      random() {
        free = false;
        return 0;
      },
    },
    onRecord: (row) => records.push(row),
  });
  const { task, handlers, calls } = await fixture(t, router);
  handlers[1].resources = () => ({ available: free });
  await assert.rejects(task().run({ id: 1 }), /no longer eligible/);
  assert.deepEqual(calls, []);
  assert.deepEqual(records, []);
  assert.throws(() => evaluateExploration(records, { expectedJobs: 1, capMs: 100 }), /complete log/);
});

test("an opt-in model can choose lane counts before there is any timing history", async (t) => {
  const reads = [];
  const predictor = {
    predict(c) {
      assert.equal(c.options.length, 4);
      assert.deepEqual(
        c.options.map((o) => o.parallelism),
        [1, 2, 3, 4],
      );
      return c.options.map((o) => ({ ms: 1 + Math.abs(3 - o.parallelism), uncertainty: 0 }));
    },
  };
  const router = new LearnedRouter({ mode: "live", predictor });
  const { task, handlers, calls } = await fixture(t, router, {
    rankWidths: true,
    machine(target) {
      reads.push(target);
      return { ageMs: 0, freeMiB: 120 };
    },
  });
  handlers[0].profile = { ...device, baseMs: 0, slots: 4, cpus: 4, maxParallelism: 4 };
  const batch = task({ policy: { localOnly: true } });
  const values = Array.from({ length: 9 }, (_, id) => ({ id }));
  const result = await batch.batch(values, 8);
  assert.deepEqual(reads, ["device"]);
  assert.equal(result.decision.parallelism, 3);
  assert.equal(result.selection.index, 2);
  assert.deepEqual(
    result.value,
    values.map((v) => v.id),
  );
  assert.deepEqual(
    calls,
    values.map(() => "device"),
  );
  assert.equal(batch.batchChoices(values, 2, { objective: "cost" }).options.length, 1);
});

test("128 eligible widths with maximum capability lists fit a single worker message", async (t) => {
  const { handlers, task } = await fixture(t, { choose: () => ({ index: 0 }) }, { rankWidths: true });
  const capabilities = Array.from({ length: 128 }, (_, i) => "a".repeat(125) + i);
  handlers[0].profile = { ...device, slots: 128, cpus: 128, maxParallelism: 128, capabilities };
  const context = task({ policy: { localOnly: true } }).batchChoices(Array(128).fill({}), 128, {
    requiredCapabilities: capabilities,
  });
  assert.equal(context.options.length, 128);
  assert.ok(context.options.every((o) => !("capabilities" in o.resources)));
  assert.ok(Buffer.byteLength(JSON.stringify({ id: 1, context })) < 1024 * 1024);
});

test("even a narrower feasible choice cannot replace a selected lane count without consent", async (t) => {
  let slots = 3;
  const policy = {
    choose(context) {
      slots = 2;
      return { index: context.options.findIndex((o) => o.parallelism === 3) };
    },
  };
  const { task, handlers, calls } = await fixture(t, policy, { rankWidths: true });
  handlers[0].profile = { ...device, baseMs: 0, slots, cpus: 3, maxParallelism: 3 };
  handlers[0].resources = () => ({ slots });
  await assert.rejects(task().batch([{}, {}, {}], 3), /no longer eligible/);
  assert.equal(calls.length, 0);
});

test("cancellation, expired inferences, bad outputs and changed capability lists never dispatch", async (t) => {
  const stuck = { choose: () => new Promise(() => {}) };
  const { task, calls, handlers } = await fixture(t, stuck);
  const cancel = new AbortController();
  const run = task().run({ id: 123 }, { signal: cancel.signal });
  cancel.abort();
  await assert.rejects(run, { name: "AbortError" });
  await assert.rejects(task({ timeoutMs: 10 }).run({ id: 5 }), { name: "TimeoutError" });
  for (const choice of [-1, 2, NaN, 0.5]) {
    await assert.rejects(
      task({ routing: { ...identity, policy: { choose: () => ({ index: choice }) } } }).run({}),
      /selection index/,
    );
  }
  const capabilities = ["local-cap"];
  handlers[0].profile = { ...device, capabilities };
  const policy = {
    choose() {
      capabilities[0] = "changed";
      return { index: 0 };
    },
  };
  await task({ routing: { ...identity, policy } }).run({ id: 1 }, { requiredCapabilities: capabilities });
  assert.deepEqual(calls, ["device"]);
});

test("an observer failure has a distinct post-execution error and retains both original causes", async (t) => {
  const logError = new Error("disk full");
  const { task, calls, handlers } = await fixture(t, {
    choose: () => ({ index: 0 }),
    observe() {
      throw logError;
    },
  });
  await assert.rejects(
    task().run({ id: 7 }),
    (e) => e instanceof RoutingObservationError && e.outcome.status === "ok" && e.cause === logError,
  );
  assert.deepEqual(calls, ["device"]);
  const fail = new Error("handler unavailable");
  handlers[0].invoke = async () => {
    throw fail;
  };
  await assert.rejects(
    task().run({ id: 7 }),
    (e) =>
      e instanceof RoutingObservationError &&
      e.outcome.status === "failed" &&
      e.cause.errors[0] === fail &&
      e.cause.errors[1] === logError,
  );
});

test("failed attempts record actual bytes, cool down and never run elsewhere", async (t) => {
  const records = [];
  const router = new LearnedRouter({ predictor: scores(), mode: "live", onRecord: (r) => records.push(r) });
  const { task, calls, handlers } = await fixture(t, router);
  handlers[1].invoke = async (v) => {
    calls.push(v.id);
    if (v.id === "b") throw Error("remote failure");
    return v.id;
  };
  const input = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const runner = task();
  await assert.rejects(runner.batch(input, 1), /remote failure/);
  assert.deepEqual(calls, ["a", "b"]);
  assert.equal(records[0].outcome.sentBytes, 20);
  assert.equal(records[0].outcome.status, "failed");
  const next = await runner.run({ id: "next" });
  assert.equal(next.decision.target, "device");
  assert.equal(next.selection.ranking.reason, "cooldown");
  assert.equal((await runner.run({ id: "pin" }, { target: "studio" })).decision.target, "studio");
  assert.equal((await runner.run({ id: "test" })).decision.target, "studio");
});

test("a failed path becomes eligible again after the cooldown without retrying the old job", async (t) => {
  const { task } = await fixture(t, { choose: () => ({ index: 0 }) });
  const context = task().choices({ id: 1 });
  const router = new LearnedRouter({ predictor: scores(), mode: "live" });
  let time = 100;
  t.mock.method(performance, "now", () => time);
  const selection = await router.choose(context, signal);
  assert.equal(selection.index, 1);
  await router.observe(context, selection, { ...ok(1), status: "timeout" });
  time += 29999;
  assert.equal((await router.choose(context, signal)).index, 0);
  time++;
  assert.equal((await router.choose(context, signal)).index, 1);
});

test("shadow never waits for model readiness or runs a proposed job, feedback follows the executed choice", async (t) => {
  const gate = Promise.withResolvers();
  const seen = [],
    records = [];
  const router = new LearnedRouter({
    predictor: {
      async predict(c) {
        await gate.promise;
        seen.push("score");
        return scores().predict(c);
      },
      observe(c, i) {
        seen.push(c.options[i].target);
      },
    },
    onRecord: (r) => records.push(r),
  });
  const { task, calls } = await fixture(t, router);
  await task({ timeoutMs: 300 }).run({ id: 1 });
  await task().run({ id: 2 });
  assert.deepEqual(calls, ["device", "device"]);
  assert.deepEqual(records, []);
  gate.resolve();
  await router.flush();
  assert.deepEqual(seen, ["score", "device", "score", "device"]);
  assert.equal(records.length, 2);
  assert.equal(records[0].selection.index, 0);
  assert.equal(records[0].selection.ranking.recommended, 1);
  assert.deepEqual(records[0].selection.ranking.probabilities, [1, 0]);
  const bad = new LearnedRouter({ predictor: { predict: () => [] } });
  await task({ routing: { ...identity, policy: bad } }).run({ id: 3 });
  await assert.rejects(bad.flush(), /Shadow observation failed/);
});

test("adaptive intervals use chosen successes only, respect overhead, expire and return to their floor", async (t) => {
  const policy = new LearnedRouter({ mode: "live", predictor: scores(10, 12, 1), adaptiveIntervals: true });
  const { task } = await fixture(t, policy);
  const c = task().choices({ id: 2 });
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const measure = async (outcome) => {
    const selection = await policy.choose(c, signal);
    await policy.observe(c, selection, outcome);
    return selection.ranking.predictions.map((p) => p.uncertainty);
  };
  assert.deepEqual(await measure({ ...ok(110), calibrationMs: 30, selectionMs: 70 }), [1, 1]);
  assert.deepEqual(await measure({ ...ok(200), status: "cancelled" }), [1, 1]);
  assert.deepEqual(await measure(ok(40)), [1, 1]);
  const [margin, other] = await measure(ok(10));
  assert.ok(Math.abs(10 + margin - 11 * Math.exp(0.08)) < 1e-10);
  assert.equal(other, 1);
  for (let n = 0; n < 4; n++) await measure(ok(10));
  assert.deepEqual(await measure(ok(75)), [1, 1]);
  time += 86_400_001;
  assert.deepEqual(await measure(ok(10)), [1, 1]);
  for (let n = 0; n < 60; n++) await measure(ok(500));
  assert.ok(Math.abs((await measure(ok(10)))[0] - 100) < 1e-10);
});

test("bounded exploration accounts for probability, cost, bytes, overlap and explicit permission", async (t) => {
  const { task } = await fixture(t, { choose: () => ({ index: 0 }) });
  const c = task().choices({ id: 2 });
  const config = {
    probability: 0.25,
    maxAttempts: 1,
    maxCostMicros: 2,
    maxRemoteBytes: c.bytes,
    maxPenaltyMs: 3,
    random: () => 0.1,
    allow: () => true,
  };
  const create = (options = {}, predictor = scores(2, 3, 1)) =>
    new LearnedRouter({ mode: "explore", predictor, exploration: { ...config, ...options } });
  const router = create();
  const metered = structuredClone(c);
  metered.options[1].estimatedCostMicros = 0;
  metered.options[1].resources.microsPerMs = 1;
  assert.equal((await create().choose(metered, signal)).index, 0);
  metered.options[1].estimatedCostMicros = metered.options[1].resources.costMicros;
  assert.equal((await create().choose(metered, signal)).index, 0);
  const [yes, no] = await Promise.all([router.choose(c, signal), router.choose(c, signal)]);
  assert.equal(yes.index, 1);
  assert.equal(yes.ranking.reason, "explored");
  assert.deepEqual(yes.ranking.probabilities, [0.75, 0.25]);
  assert.equal(no.index, 0);
  assert.deepEqual(no.ranking.probabilities, [1, 0]);
  for (const overrides of [
    { maxCostMicros: 1 },
    { maxRemoteBytes: c.bytes - 1 },
    { maxPenaltyMs: 1 },
    { maxAttempts: 0 },
    { probability: 0 },
    { allow: () => false },
  ]) {
    const pick = await create(overrides).choose(c, signal);
    assert.equal(pick.index, 0);
    assert.deepEqual(pick.ranking.probabilities, [1, 0]);
  }
  assert.equal((await create({}, scores(2, 3, 0.1)).choose(c, signal)).index, 0);
  for (const predictions of [
    [
      { ms: 1, uncertainty: 0.1 },
      { ms: 5, uncertainty: 5 },
    ],
    [
      { ms: 5, uncertainty: 5 },
      { ms: 1, uncertainty: 0.1, samples: 0 },
    ],
    [
      { ms: 0, uncertainty: 0 },
      { ms: 1, uncertainty: 2 },
    ],
  ]) {
    const pick = await create({ maxPenaltyMs: 10 }, { predict: () => predictions }).choose(c, signal);
    assert.deepEqual(pick.ranking.probabilities, [1, 0]);
  }
  assert.equal((await create({}, scores(0, 0, 0)).choose(c, signal)).index, 1);
  const seven = {
    ...c,
    options: Array.from({ length: 7 }, (_, i) => ({ ...c.options[0], target: String(i) })),
  };
  const always = create({ probability: 1, random: () => 1 - Number.EPSILON / 2 }, scores(1, 1));
  const final = await always.choose(seven, signal);
  assert.equal(final.index, 6);
  assert.equal(final.ranking.probabilities[final.index], 1 / 6);
  assert.equal((await always.choose(seven, signal)).index, 0);
  assert.equal((await create({ random: () => 0.3 }).choose(c, signal)).index, 0);
  assert.throws(() => create({ probability: 2 }), /probability/);
  await assert.rejects(create({ random: () => -1 }).choose(c, signal), /random sample/);
  await assert.rejects(create({ random: () => null }).choose(c, signal), /random sample/);
});

test("corrupt predictions are rejected before selection", async (t) => {
  const { task } = await fixture(t, { choose: () => ({ index: 0 }) });
  const c = task().choices({ id: 2 });
  const valid = { ms: 10, uncertainty: 0.1 };
  for (const raw of [
    [],
    [valid],
    new Array(2),
    [valid, { ms: 0, uncertainty: -1 }],
    [valid, { ...valid, ms: Infinity }],
    [valid, { ms: Number.MAX_VALUE, uncertainty: Number.MAX_VALUE }],
    [valid, { ...valid, ms: NaN }],
  ]) {
    const router = new LearnedRouter({ mode: "live", predictor: { predict: () => raw } });
    await assert.rejects(router.choose(c, signal));
  }
});

test("discounted fits learn a size crossover, isolate versions, ignore failed labels and react to drift", async (t) => {
  const model = new OnlineRegression({ halfLife: 20 });
  const { task } = await fixture(t, { choose: () => ({ index: 0 }) });
  const runner = task();
  const shape = (units) => runner.choices({ units });
  const fastest = (c) => model.predict(c).sort((a, b) => a.ms - b.ms)[0];
  for (let i = 0; i < 40; i++) {
    const units = 2 ** (1 + (i % 15));
    const c = shape(units);
    model.observe(c, 0, ok(0.25 * units));
    model.observe(c, 1, ok(5 + 0.002 * units));
  }
  const small = shape(3),
    large = shape(9000);
  assert.deepEqual(fastest(small), model.predict(small)[0]);
  assert.deepEqual(fastest(large), model.predict(large)[1]);
  const p = model.predict(large);
  model.observe(large, 1, { ...ok(10), status: "timeout" });
  assert.deepEqual(model.predict(large), p);
  assert.equal(model.predict({ ...large, version: "other" })[1].samples, 0);
  for (let i = 0; i < 15; i++) model.observe(large, 1, ok(10000));
  const next = model.predict(large)[1];
  assert.ok(next.resets >= 1 && next.ms > 9000, JSON.stringify(next));
});

test(
  "an existing public file cannot collect private routing history",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = await mkdtemp(join(process.cwd(), "routing-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "shared.sqlite");
    await writeFile(path, "");
    await chmod(path, 0o644);
    assert.throws(() => new RoutingDatabase(path), /mode 0600/);
    assert.equal((await stat(path)).size, 0);
  },
);

test("export labels the executed choice even when shadow proposes a different route", async (t) => {
  const dir = await mkdtemp("target/observed-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, "jobs.jsonl");
  const seen = [];
  const policy = new LearnedRouter({ predictor: scores(), onRecord: (record) => seen.push(record) });
  const { task } = await fixture(t, policy);
  const run = task();
  const { decision } = await run.run({ id: "private value" });
  await policy.flush();
  const [job] = seen;
  assert.equal(decision.target, device.target);
  assert.notEqual(job.selection.index, job.selection.ranking.recommended);
  job.outcome = { ...ok(13), selectionMs: 3, calibrationMs: 2 };
  const probe = { ...job, selection: { ...job.selection, probe: true } };
  const second = { ...job, outcome: { ...ok(23), status: "timeout" } };
  const invalid = { ...job, outcome: { ...job.outcome, elapsedMs: "13" } };
  assert.throws(() => new OnlineRegression().observe(job.context, 0, invalid.outcome), /elapsed time/);
  const many = Array.from({ length: 267 }, (_, i) => (i % 2 ? job : second));
  await assert.rejects(writeRoutingSession(out, "bad", [...many, invalid]), /elapsed time/);
  assert.deepEqual(await readdir(dir), []);
  const big = join(dir, "large.jsonl");
  await writeRoutingSession(big, "large", many);
  const exported = (await readFile(big, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(exported.length, many.length);
  for (const [seq, row] of exported.entries()) {
    assert.equal(row.seq, seq);
    assert.equal(row.sessionRows, many.length);
    assert.equal(row.auto.status, many[seq].outcome.status);
  }
  await assert.rejects(writeRoutingSession(out, "../secret", seen), /session name/);
  await assert.rejects(writeRoutingSession(out, "empty", [probe]), /No ordinary/);
  const foreign = { ...job, context: { ...job.context, source: "other" } };
  await assert.rejects(writeRoutingSession(out, "mixed", [job, foreign]), /single source/);
  await writeRoutingSession(out, "device-holdout", [probe, job, second]);
  await assert.rejects(writeRoutingSession(out, "another", seen), /EEXIST/);
  if (process.platform !== "win32") assert.equal((await stat(out)).mode & 0o077, 0);
  const file = await readFile(out, "utf8");
  assert.doesNotMatch(file, /private value|ranking|predictions|recommended/);
  const rows = file.trim().split("\n").map(JSON.parse);
  assert.deepEqual(
    rows.map((r) => [r.seq, r.sessionRows, r.auto.status, r.auto.elapsedMs]),
    [
      [0, 2, "ok", 8],
      [1, 2, "timeout", 23],
    ],
  );
  for (const r of rows) {
    assert.equal(r.auto.target, decision.target);
    assert.equal(r.auto.implementation, decision.implementation);
    assert.deepEqual(r.measurements, []);
    assert.equal(r.context.options.length, 2);
  }
});

test("a private database preserves learned profiles and bounded metadata over restarts", async (t) => {
  const dir = await mkdtemp("target/learn-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "route.db");
  const db = new RoutingDatabase(path, { maxRecords: 2 });
  assert.throws(() => new OnlineRegression({ profiles: db }), /scope/);
  const model = new OnlineRegression({ profiles: db, scope: "personal" });
  const router = new LearnedRouter({ mode: "live", predictor: model, onRecord: db.record });
  const { task } = await fixture(t, router);
  const runner = task();
  const value = { id: "unlogged private text" };
  const context = runner.choices(value);
  for (let i = 0; i < 4; i++) await runner.run(value);
  const before = model.predict(context);
  assert.equal(before[0].samples, 4);
  db.close();
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o077, 0);
  assert.doesNotMatch((await readFile(path)).toString(), /unlogged private text/);
  const replay = new RoutingDatabase(path);
  t.after(() => replay.close());
  assert.deepEqual(new OnlineRegression({ profiles: replay, scope: "personal" }).predict(context), before);
  assert.equal(new OnlineRegression({ profiles: replay, scope: "different" }).predict(context)[0].samples, 0);
  const events = replay.recent();
  assert.equal(events.length, 2);
  assert.equal(events[0].selection.index, 0);
  assert.doesNotMatch(JSON.stringify(events), /unlogged private text/);
  replay.clear();
  assert.deepEqual(replay.recent(), []);
});

test("an opt-in first-use calibration observes only verified synthetic probes and caches the pass", async (t) => {
  const seen = [];
  let passes = 0;
  const calibration = new Calibration({
    fixtures() {
      passes++;
      return [{ input: { id: "synthetic" }, verify: (v) => v === "synthetic" }];
    },
    maxCalls: 2,
    maxRemoteBytes: 100,
    maxCostMicros: 2,
  });
  const router = new LearnedRouter({ mode: "live", predictor: scores(), onRecord: (r) => seen.push(r) });
  const { task, calls } = await fixture(t, router, { calibration });
  const runner = task();
  runner.preview({ id: 99 });
  assert.equal(passes, 0);
  const live = await runner.run({ id: 1234 });
  assert.equal(live.value, 1234);
  assert.ok(live.calibrationMs >= 0);
  assert.equal((await runner.run({ id: 4567 })).value, 4567);
  assert.equal(passes, 1);
  assert.equal(calls.length, 4);
  assert.equal((await calibration.ensure(runner)).calls, 2);
  assert.deepEqual(
    seen.map((r) => !!r.selection.probe),
    [true, true, false, false],
  );
  assert.equal(seen[2].outcome.calibrationMs, live.calibrationMs);
  assert.ok(seen[2].outcome.elapsedMs >= live.calibrationMs + seen[2].outcome.selectionMs);
  assert.doesNotMatch(JSON.stringify(seen.map((r) => r.context)), /synthetic/);
  calibration.clear(runner);
  await runner.run({ id: 123 });
  assert.equal(passes, 2);
});

test("the project network uses stable method IDs and declines to invent calibrated probabilities", async () => {
  const base = new URL("../../eval/routing/", import.meta.url);
  const weights = JSON.parse(await readFile(new URL("lookup.json", base), "utf8"));
  assert.throws(() => new CompactPredictor(weights), /compact model/);
  assert.throws(() => new ProjectPredictor({ ...weights, format: "truman.compact/1" }), /project model/);
  for (const embeddings of [{}, null, [], { bad: [4] }, { ["a".repeat(64)]: [0] }])
    assert.throws(() => new ProjectPredictor({ ...weights, embeddings }), /project|weights/);
  const predictor = new ProjectPredictor(weights);
  const lines = gunzipSync(await readFile(new URL("observed-test.jsonl.gz", base)))
    .toString()
    .trim()
    .split("\n");
  const predictions = (context) => predictor.predict(context);
  const choices = new Set();
  for (const line of lines) {
    const { context } = JSON.parse(line);
    const scores = predictions(context);
    assert(scores.every((p) => p.ms > 0 && p.uncertainty > 0 && !("probabilityFastest" in p)));
    const chosen = scores[0].ms < scores[1].ms ? 0 : 1;
    choices.add(context.options[chosen].implementation);
    assert.deepEqual(predictions({ ...context, options: context.options.toReversed() }), scores.toReversed());
    for (const [i, o] of context.options.entries())
      o.implementation = o.resources.implementation = "unknown-" + i;
    const unknown = predictions(context);
    assert.deepEqual(unknown[0], unknown[1]);
  }
  assert.deepEqual(choices, new Set(["index", "scan"]));
});

test("compact models are data only and malformed dimensions, weights, and probabilities fail", async (t) => {
  const vector = (n) => Array(n).fill(0);
  const dense = (n, m) => ({ weights: vector(n * m), bias: vector(m) });
  const data = {
    format: "truman.compact/1",
    center: vector(43),
    spread: vector(43).fill(1),
    temperature: 1,
    radiusScale: 1,
    layers: [dense(43, 64), dense(64, 64), dense(64, 2)],
  };
  const model = new CompactPredictor(data);
  const { task } = await fixture(t, { choose: () => ({ index: 0 }) });
  const c = task().choices({ id: 2 });
  const predictions = model.predict(c);
  assert.ok(predictions[0].probabilityFastest > 0.8);
  assert.ok(Math.abs(predictions[0].probabilityFastest + predictions[1].probabilityFastest - 1) < 1e-10);
  assert.throws(() => new CompactPredictor({ ...data, temperature: NaN }), /calibration/);
  assert.throws(() => new CompactPredictor({ ...data, layers: [] }), /model/);
  data.layers[0].weights[0] = Infinity;
  assert.throws(() => new CompactPredictor(data), /weights/);
  assert.deepEqual(model.predict(c), predictions);
  const invalid = new LearnedRouter({
    mode: "live",
    predictor: {
      predict: () => predictions.map((p) => ({ ...p, probabilityFastest: 0.7 })),
    },
  });
  await assert.rejects(invalid.choose(c, signal), /probabilities/);
});

test("concurrent automatic calibration shares the occupied slot, and the last cancellation stops probes", async (t) => {
  for (const keep of [false, true]) {
    const gate = Promise.withResolvers(),
      started = Promise.withResolvers(),
      cancelled = Promise.withResolvers();
    const seen = [];
    const calibration = new Calibration({
      fixtures: () => ["one", "two"].map((id) => ({ input: { id }, verify: (v) => v === id })),
    });
    const { task } = await fixture(t, { choose: () => ({ index: 0 }) }, { calibration });
    const runner = task({}, [
      {
        profile: device,
        async invoke({ id }, signal) {
          seen.push(id);
          if (id === "one") {
            signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
            started.resolve();
            await Promise.race([gate.promise, cancelled.promise]);
            signal.throwIfAborted();
          }
          return id;
        },
      },
    ]);
    const controller = new AbortController();
    const first = runner.run({ id: "discard" }, { signal: controller.signal });
    await started.promise;
    assert.equal(calibration.running(runner), true);
    const second = keep && runner.run({ id: "real" });
    controller.abort();
    await assert.rejects(first, { name: "AbortError" });
    if (second) {
      gate.resolve();
      assert.equal((await second).value, "real");
      assert.deepEqual(seen, ["one", "two", "real"]);
    } else {
      await cancelled.promise;
      assert.deepEqual(seen, ["one"]);
    }
    assert.equal(calibration.running(runner), false);
  }
});

test("an async policy observer rejection reports a completed task exactly once", async (t) => {
  const { calls, task } = await fixture(t, {
    choose: () => ({ index: 0 }),
    async observe() {
      throw new Error("no log");
    },
  });
  await assert.rejects(
    task().run({ id: 50 }),
    (e) => e instanceof RoutingObservationError && e.cause.message === "no log" && e.outcome.status === "ok",
  );
  assert.deepEqual(calls, ["device"]);
});

test("a predictor's tighter cost cap is rechecked on the chosen handler", async (t) => {
  const { task, calls } = await fixture(t, { choose: () => ({ index: 1, maxCostMicros: 1 }) });
  await assert.rejects(task().run({ id: 3 }), /no longer eligible/);
  assert.deepEqual(calls, []);
});

test("a portable prior can learn from only the chosen route without borrowing a stale correction", async (t) => {
  const path = new URL("../../eval/routing/distilled.json", import.meta.url);
  const compact = new CompactPredictor(JSON.parse(await readFile(path, "utf8")));
  const database = new RoutingDatabase(":memory:");
  t.after(() => database.close());
  const create = (version) =>
    new OnlineRegression({
      prior: { model: compact, version },
      profiles: database,
      scope: "owner",
    });
  const model = create("current");
  const { task } = await fixture(t, { choose: () => ({ index: 0 }) });
  const c = task().choices({ id: 10 });
  const before = model.predict(c);
  assert.equal(before[0].ms, compact.predict(c)[0].ms);
  for (let i = 0; i < 20; i++) {
    const ms = before[0].ms * 4;
    model.observe(c, 0, { ...ok(ms + 60), calibrationMs: 55, selectionMs: 5 });
  }
  const after = model.predict(c);
  assert.ok(after[0].ms > before[0].ms * 2);
  assert.equal(after[0].probabilityFastest, undefined);
  assert.deepEqual(after[1], before[1]);
  assert.deepEqual(create("other").predict(c), before);
  assert.deepEqual(create("current").predict(c), after);
});

test("the clip example learns on verified fixtures, observes in shadow and reopens for live jobs", async () => {
  const { demonstrate } = await import("../examples/learned-routing.mjs");
  const { summary, decisions } = await demonstrate();
  assert.equal(summary.probes.verified, 8);
  assert.equal(summary.jobs.ok, 8);
  assert.equal(summary.executedForecasts.count, 8);
  assert.equal(summary.shadow.agreed + summary.shadow.disagreed, 4);
  assert.equal(decisions.length, 8);
  assert.ok(decisions[0].practiceMs > 0);
  for (const d of decisions) {
    assert.ok(d.estimates.every((p) => p.samples >= 4 && Number.isFinite(p.ms)));
    if (d.mode === "live") {
      assert.equal(d.recommended, d.executed);
      assert.equal(d.practiceMs, 0);
    }
  }
});

test("invalid constraints cannot disappear when combining task and synthetic limits", async (t) => {
  const { task, calls } = await fixture(t, { choose: () => ({ index: 0 }) });
  for (const policy of [
    null,
    [],
    { maxRemoteBytes: null },
    { maxCostMicros: null },
    { maxRemoteBytes: "128" },
    { maxCostMicros: Infinity },
  ])
    assert.throws(() => task({ policy }));
  await assert.rejects(task().run({ id: 3 }, { requiredCapabilities: null }));
  assert.equal(calls.length, 0);
});

test(
  "observers cannot strand a completed task or synthetic pass past its deadline",
  { timeout: 3000 },
  async (t) => {
    const pending = Promise.withResolvers();
    const signals = [];
    let updates = 0;
    const policy = new LearnedRouter({
      mode: "live",
      predictor: {
        ...scores(),
        observe() {
          updates++;
        },
      },
      onRecord(_record, signal) {
        signals.push(signal);
        return pending.promise;
      },
    });
    const { task, calls } = await fixture(t, policy);
    const timeout = (e) =>
      e instanceof RoutingObservationError && e.outcome.status === "ok" && e.cause.name === "TimeoutError";
    await assert.rejects(task({ timeoutMs: 80 }).run({ id: 7 }), timeout);
    const calibration = new Calibration({
      fixtures: () => [{ input: { id: 9 }, verify: (v) => v === 9 }],
      timeoutMs: 80,
    });
    await assert.rejects(calibration.ensure(task()), timeout);
    assert.deepEqual(calls, ["studio", "device"]);
    assert.equal(signals.length, 2);
    assert(signals.every((s) => s.aborted));
    pending.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(updates, 0);
  },
);

test("local startup is worth paying only after enough successful repeated work", async (t) => {
  let warm = false,
    now = 0;
  t.mock.method(performance, "now", () => now);
  const seen = [];
  const reuse = { windowMs: 100, maxPenaltyMs: 8 };
  const predictor = {
    predict(c) {
      seen.push(c.options.find((o) => o.local)?.resources.warm);
      return c.options.map((o) => ({ ms: o.local ? (o.resources.warm ? 1 : 13) : 5, uncertainty: 0 }));
    },
  };
  const router = new LearnedRouter({ mode: "live", predictor, reuse });
  const { handlers, task, calls } = await fixture(t, router);
  handlers[0].resources = () => ({ warm });
  handlers[0].invoke = async (v) => {
    calls.push("device");
    warm = true;
    now += 13;
    return v.id;
  };
  handlers[1].invoke = async (v) => {
    calls.push("studio");
    now += 5;
    return v.id;
  };
  const work = task();
  const one = await work.run({ id: 0 });
  const two = await work.run({ id: 1 });
  assert.deepEqual(calls, ["studio", "studio"]);
  assert.equal(one.selection.ranking.reuse.alternatives[0].creditMs, 0);
  assert.equal(two.selection.ranking.reuse.alternatives[0].creditMs, 4);
  const third = await work.run({ id: 2 });
  assert.deepEqual(calls, ["studio", "studio", "device"]);
  assert.equal(third.selection.ranking.reason, "reuse");
  assert.equal(third.selection.ranking.predictions[third.selection.index].ms, 13);
  assert.equal(third.selection.ranking.reuse.alternatives[0].creditMs, 8);
  assert.equal(third.selection.ranking.probabilities[third.selection.index], 1);
  assert.deepEqual(seen, [false, true, false, true, false, true]);
  const fourth = await work.run({ id: 3 });
  assert.equal(fourth.decision.local, true);
  assert.equal(fourth.selection.ranking.reuse, undefined);
  assert.equal(seen.length, 7);
  assert.equal(calls.length, 4);
  assert.equal((await work.run({ id: 4 }, { target: "studio" })).decision.local, false);
  assert.equal(seen.length, 7);
});

test("startup credit expires, counts one saving per path, excludes overhead and cannot be spent twice", async (t) => {
  const { task, handlers } = await fixture(t, { choose: () => ({ index: 0 }) }, { rankWidths: true });
  handlers[0].profile = { ...device, warm: false, slots: 2, cpus: 2, maxParallelism: 2 };
  const c = task().batchChoices([{ id: 1 }, { id: 2 }], 2);
  const predict = (c) =>
    c.options.map((o) => ({ ms: o.local ? (o.resources.warm ? 3 - o.parallelism : 13) : 5, uncertainty: 0 }));
  const cfg = { mode: "live", predictor: { predict }, reuse: { windowMs: 100, maxPenaltyMs: 9 } };
  const router = new LearnedRouter(cfg);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const remote = c.options.findIndex((o) => !o.local);
  const next = async (r = router, outcome = ok(5)) => {
    const selection = await r.choose(c, signal);
    await r.observe(c, selection, outcome);
    return selection;
  };
  assert.equal((await next()).index, remote);
  assert.equal((await next(router, { ...ok(80), selectionMs: 30, calibrationMs: 48 })).index, remote);
  const peek = () => router.choose(c, signal);
  assert.deepEqual(
    (await peek()).ranking.reuse.alternatives.map((v) => v.creditMs),
    [5, 5],
  );
  now = 100;
  assert.deepEqual(
    (await peek()).ranking.reuse.alternatives.map((v) => v.creditMs),
    [0, 0],
  );
  await next(router, { ...ok(50), status: "cancelled" });
  assert.equal((await next()).index, remote);
  assert.equal((await next()).index, remote);
  assert.equal((await router.choose({ ...c, version: "v4" }, signal)).index, remote);
  const [a, b] = await Promise.all([peek(), peek()]);
  assert.equal(a.ranking.reason, "reuse");
  assert.equal(c.options[a.index].parallelism, 2);
  assert.equal(b.index, remote);
  assert.ok(c.options.filter((o) => o.local).every((o) => !o.resources.warm));
  const limited = new LearnedRouter({ ...cfg, reuse: { ...cfg.reuse, maxPenaltyMs: 7 } });
  for (let i = 0; i < 5; i++) assert.equal((await next(limited)).index, remote);
  assert.throws(() => new LearnedRouter({ ...cfg, reuse: { ...cfg.reuse, windowMs: 0 } }), /windowMs/);
});

test("reuse cannot revive a cooling path, invent warmth for remote handlers or execute a shadow proposal", async (t) => {
  const records = [];
  const cfg = {
    mode: "shadow",
    reuse: { windowMs: 1000, maxPenaltyMs: 5 },
    onRecord: (r) => records.push(r),
    predictor: {
      predict: (c) =>
        c.options.map((o) => {
          assert.ok(o.local || o.resources.warm === false);
          return { ms: o.local ? (o.resources.warm ? 1 : 6) : 5, uncertainty: 0 };
        }),
    },
  };
  const router = new LearnedRouter(cfg);
  const { task, handlers } = await fixture(t, router);
  handlers[0].profile = { ...device, baseMs: 10, warm: false };
  handlers[1].profile = { ...other, baseMs: 1, warm: false };
  const c = task().choices({ id: 1 });
  assert.ok(!c.options[0].local);
  for (let i = 0; i < 2; i++) {
    const selection = router.choose(c, signal);
    assert.equal(selection.index, 0);
    router.observe(c, selection, ok(5));
  }
  await router.flush();
  assert.equal(records[1].selection.ranking.recommended, 1);
  assert.deepEqual(records[1].selection.ranking.probabilities, [1, 0]);
  const live = new LearnedRouter({ ...cfg, mode: "live" });
  await live.observe(c, { index: 1 }, { ...ok(1), status: "timeout" });
  for (let i = 0; i < 5; i++) {
    const s = await live.choose(c, signal);
    assert.equal(s.index, 0);
    await live.observe(c, s, ok(8));
  }
});

test("a shadow summary measures the path that ran and separates probes, failures and unknowns", () => {
  const r = {
    reason: "shadow",
    comparable: true,
    modelMs: 0.5,
    recommended: 1,
    predictions: [
      { ms: 10, uncertainty: 2 },
      { ms: 2, uncertainty: 0.2 },
    ],
  };
  const selected = { index: 0, ranking: r };
  const records = [
    { selection: selected, outcome: { ...ok(22), selectionMs: 1, calibrationMs: 10 } },
    { selection: selected, outcome: { ...ok(4), status: "timeout", sentBytes: 5 } },
    { selection: { index: 0, probe: true }, outcome: { ...ok(200), sentBytes: 500 } },
    { selection: { index: 0 }, outcome: ok(300) },
    { selection: { index: 1, ranking: r }, outcome: ok(5) },
  ];
  const summary = summarizeRouting(records);
  assert.deepEqual(summary, {
    jobs: { ok: 3, failed: 0, cancelled: 0, timeout: 1, sentBytes: 5 },
    probes: { attempts: 1, verified: 1, sentBytes: 500 },
    shadow: { agreed: 1, disagreed: 2, unavailable: 0 },
    live: { compared: 0, overrides: 0 },
    ranked: 3,
    explored: 0,
    meanModelMs: 0.5,
    executedForecasts: { count: 2, meanAbsoluteErrorMs: 2, intervalCoverage: 0.5 },
  });
  assert.equal(summarizeRouting([]).meanModelMs, null);
  const cold = structuredClone(records[0]);
  cold.selection.ranking.predictions[0].samples = 1;
  assert.equal(summarizeRouting([cold]).executedForecasts.intervalCoverage, null);
});

test("shadow agreement and live overrides require an actual comparison", async (t) => {
  const records = [];
  let support = [0, 0];
  const predictor = {
    predict: () => support.map((samples, i) => ({ ms: i ? 1 : 9, uncertainty: 1, samples })),
  };
  for (const mode of ["shadow", "live"]) {
    const router = new LearnedRouter({ mode, predictor, onRecord: (record) => records.push(record) });
    const { task } = await fixture(t, router);
    const op = task({ ttlMs: 0 });
    for (support of [
      [0, 0],
      [5, 0],
      [0, 5],
      [3, 3],
    ]) {
      await op.run({ id: 1 });
      await router.flush();
    }
  }
  const report = summarizeRouting(records);
  assert.deepEqual(report.shadow, { agreed: 0, disagreed: 1, unavailable: 3 });
  assert.deepEqual(report.live, { compared: 1, overrides: 1 });
  const exploration = structuredClone(records.at(-1));
  exploration.selection.ranking.recommended = 0;
  exploration.selection.ranking.reason = "explored";
  assert.deepEqual(summarizeRouting([exploration]).live, { compared: 1, overrides: 0 });
});

test("startup credit cannot buy more lanes on a worker the immediate route already starts", async (t) => {
  const { task, handlers } = await fixture(t, { choose: () => ({ index: 0 }) }, { rankWidths: true });
  handlers[0].profile = { ...device, warm: false, slots: 2, cpus: 2, maxParallelism: 2 };
  const c = task().batchChoices([{ id: 1 }, { id: 2 }], 2);
  let server = 5;
  const predict = (c) =>
    c.options.map((o) => ({
      ms: !o.local ? server : o.resources.warm ? 3 - o.parallelism : 4 + 2 * o.parallelism,
      uncertainty: 0,
    }));
  const router = new LearnedRouter({
    mode: "live",
    predictor: { predict },
    reuse: { windowMs: 1000, maxPenaltyMs: 10 },
  });
  const first = await router.choose(c, signal);
  assert.equal(c.options[first.index].local, false);
  await router.observe(c, first, ok(5));
  server = 20;
  const next = await router.choose(c, signal);
  assert.equal(next.ranking.reuse.alternatives[0].creditMs, 4);
  assert.equal(c.options[next.index].parallelism, 1);
  assert.equal(next.ranking.reason, "ranked");
});

test("late feedback cannot promote a cooling worker when every eligible path has failed", async (t) => {
  const { task, handlers } = await fixture(t, { choose: () => ({ index: 0 }) });
  handlers[0].profile = { ...device, warm: false };
  const c = task().choices({ id: 1 });
  const changed = structuredClone(c);
  changed.options[1].target = changed.options[1].resources.target = "new";
  const predict = (c) =>
    c.options.map((o) => ({ ms: !o.local ? 5 : o.resources.warm ? 1 : 6, uncertainty: 0 }));
  const router = new LearnedRouter({
    mode: "live",
    predictor: { predict },
    reuse: { windowMs: 1000, maxPenaltyMs: 10 },
  });
  const first = await router.choose(c, signal);
  for (const index of [0, 1]) await router.observe(changed, { index }, { ...ok(1), status: "timeout" });
  await router.observe(c, first, ok(5));
  const next = await router.choose(changed, signal);
  assert.equal(next.index, 1);
  assert.equal(next.ranking.reason, "cooldown");
});
