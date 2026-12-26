import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Calibration, Planner, Task } from "@truman/box/node";

const wasm = await WebAssembly.compile(await readFile(new URL("../dist/router.wasm", import.meta.url)));
const cpu = { target: "studio", implementation: "cpu", local: true, memoryMiB: 64 };
const remote = { ...cpu, target: "linux", local: false, baseMs: 1 };
const fixture = () => ({ input: 3, verify: (x) => x === 3 });
const echo = async (v) => v;
const forbidden = () => assert.fail("Unexpected execution or routing request");

function named(handlers, { policy = {}, choose = forbidden, observe } = {}) {
  return new Task(new Planner(wasm), handlers, {
    policy,
    routing: { source: "studio", operation: "echo", version: "v1", policy: { choose, observe } },
  });
}

test("calibration pins only synthetic copies and learns after verifying each result", async () => {
  const seen = [],
    observations = [];
  const input = { marker: "synthetic" };
  let verified = 0,
    predictions = 0;
  const task = named(
    [cpu, remote].map((profile) => ({
      profile,
      async invoke(value) {
        seen.push([profile.target, value.marker]);
        return value.marker;
      },
    })),
    {
      choose() {
        predictions++;
        return { index: 0 };
      },
      observe(context, selection, outcome) {
        if (selection.probe) {
          assert.equal(outcome.status, "ok");
          assert.equal(verified, observations.length + 1);
          observations.push(context.options[selection.index].target);
        }
      },
    },
  );
  await task.run({ marker: "private-job" });
  const calibration = new Calibration({
    maxRemoteBytes: 1024,
    fixtures: (...args) => {
      assert.deepEqual(args, []);
      return [
        {
          input,
          verify(v) {
            verified++;
            input.marker = "mutated";
            return v === "synthetic";
          },
        },
      ];
    },
  });
  const result = await calibration.ensure(task);
  assert.deepEqual(seen, [
    ["studio", "private-job"],
    ["studio", "synthetic"],
    ["linux", "synthetic"],
  ]);
  assert.equal(predictions, 1);
  assert.deepEqual(observations, ["studio", "linux"]);
  assert.equal(result.calls, 2);
  assert.equal(result.sentBytes, Buffer.byteLength(JSON.stringify({ marker: "synthetic" })));
  assert.deepEqual(
    result.samples.map((s) => [s.fixture, s.target, s.implementation]),
    [
      [0, "studio", "cpu"],
      [0, "linux", "cpu"],
    ],
  );
  assert.ok(result.elapsedMs >= result.samples.reduce((sum, row) => sum + row.elapsedMs, 0));
  assert.doesNotMatch(JSON.stringify(result), /synthetic|private-job|mutated/);
  assert.throws(() => {
    result.samples[0].target = "changed";
  }, TypeError);
});

test("two verified samples per implementation can change the next route without timing the verifier", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const task = named(
    [
      {
        profile: { ...cpu, baseMs: 1 },
        async invoke(v) {
          now += 12;
          return v;
        },
      },
      {
        profile: { ...cpu, implementation: "vector", baseMs: 20 },
        async invoke(v) {
          now += 3;
          return v;
        },
      },
    ],
    { choose: () => ({ index: 0 }) },
  );
  assert.equal(task.preview(5).implementation, "cpu");
  const calibration = new Calibration({
    fixtures: () =>
      [3, 4].map((input) => ({
        input,
        verify(v) {
          now += 50;
          return v === input;
        },
      })),
  });
  const report = await calibration.ensure(task);
  assert.equal(report.elapsedMs, 230);
  assert.deepEqual(
    report.samples.map((s) => s.elapsedMs),
    [12, 3, 12, 3],
  );
  const next = await task.run(5);
  assert.equal(next.decision.implementation, "vector");
  assert.equal(next.decision.estimatedMs, 3);
  assert.equal(next.decision.measured, true);
});

test("default budgets exclude both remote and paid calls, including on a pinned fixture", async () => {
  const task = named([
    { profile: cpu, invoke: echo },
    { profile: { ...cpu, implementation: "paid", costMicros: 0.01 }, invoke: forbidden },
    { profile: { ...cpu, implementation: "metered", microsPerMs: 10, warm: true }, invoke: forbidden },
    { profile: remote, invoke: forbidden },
  ]);
  const result = await new Calibration({
    fixtures: () => [fixture(), { ...fixture(), target: "linux" }],
  }).ensure(task);
  assert.equal(result.calls, 1);
  assert.equal(result.estimatedCostMicros, 0);
  assert.equal(result.sentBytes, 0);
  assert.deepEqual([...result.limitedBy].sort(), ["maxCostMicros", "maxRemoteBytes"]);
});

test("a fixed fee never covers missing time pricing under a practice budget", async () => {
  const profile = { ...cpu, costMicros: 2, microsPerUnit: 3, microsPerMs: 10 };
  const task = named([{ profile, invoke: forbidden }]);
  const report = await new Calibration({ fixtures: () => [fixture()], maxCostMicros: 10 }).ensure(task);
  assert.equal(report.calls, 0);
  assert.deepEqual(report.limitedBy, ["maxCostMicros"]);
  assert.throws(
    () => named([{ profile, invoke: forbidden }], { policy: { maxCostMicros: 10 } }).choices(3),
    /no eligible implementation/,
  );
});

test("shared budgets count actual UTF-8 bytes, price and calls across fixtures and pins", async () => {
  for (const [limit, cap, count] of [
    ["maxRemoteBytes", 8, 2],
    ["maxCostMicros", 1.5, 1],
    ["maxCalls", 2, 2],
  ]) {
    let calls = 0;
    const task = named([
      { profile: cpu, invoke: forbidden },
      {
        profile: { ...remote, costMicros: 1.5 },
        async invoke(v) {
          calls++;
          return v;
        },
      },
    ]);
    const calibration = new Calibration({
      fixtures: () =>
        Array.from({ length: 3 }, () => ({
          target: "linux",
          implementation: "cpu",
          input: "π",
          verify: (x) => x === "π",
        })),
      maxRemoteBytes: 16,
      maxCostMicros: 10,
      [limit]: cap,
    });
    const result = await calibration.ensure(task);
    assert.equal(calls, count);
    assert.equal(result.calls, count);
    assert.equal(result.sentBytes, 4 * count);
    assert.equal(result.estimatedCostMicros, 1.5 * count);
    assert.deepEqual(result.limitedBy, [limit]);
  }
});

test("task limits and changing price are checked before dispatch, without substitution", async () => {
  const calibration = new Calibration({
    fixtures: () => [{ ...fixture(), target: "linux" }],
    maxRemoteBytes: 100,
    maxCostMicros: 1,
  });
  for (const policy of [
    { localOnly: true },
    { allowedTargets: ["studio"] },
    { allowedImplementations: [] },
    { maxRemoteBytes: 0 },
    { maxCostMicros: 0 },
  ]) {
    const task = named([{ profile: { ...remote, costMicros: 1 }, invoke: forbidden }], { policy });
    await assert.rejects(calibration.ensure(task), /no eligible/);
  }
  let checks = 0;
  const task = named([
    { profile: cpu, invoke: forbidden },
    {
      profile: { ...remote, baseMs: 0.5, startupMs: 5, microsPerMs: 1 },
      invoke: forbidden,
      resources: () => ({ warm: ++checks < 3 }),
    },
  ]);
  await assert.rejects(calibration.ensure(task), /no longer eligible/);
  assert.equal(checks, 3);
  assert.deepEqual(task.diagnostics(), []);
});

test("invalid answers or exceptions abort the pass with no successful training or implicit retry", async () => {
  for (const verify of [
    () => false,
    () => "truthy",
    () => {
      throw new Error("bad fixture");
    },
  ]) {
    let calls = 0;
    const outcomes = [];
    const task = named(
      [
        {
          profile: cpu,
          async invoke() {
            calls++;
            return "incorrect";
          },
        },
      ],
      {
        observe: (_, selection, outcome) => outcomes.push([selection.probe, outcome.status]),
      },
    );
    const calibration = new Calibration({ fixtures: () => [{ input: 1, verify }, fixture()] });
    for (let i = 0; i < 2; i++)
      await assert.rejects(calibration.ensure(task), /verification failed|bad fixture/);
    assert.equal(calls, 1);
    assert.deepEqual(outcomes, [[true, "failed"]]);
    assert.deepEqual(task.diagnostics(), []);
    calibration.clear(task);
    await assert.rejects(calibration.ensure(task));
    assert.equal(calls, 2);
  }
});

test("concurrent starts share one pass per task, with expiry measured from completion", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const gate = Promise.withResolvers();
  let starts = 0;
  const calibration = new Calibration({
    ttlMs: 10,
    fixtures: () => {
      starts++;
      return [fixture()];
    },
  });
  const task = named([
    {
      profile: cpu,
      async invoke(v) {
        await gate.promise;
        return v;
      },
    },
  ]);
  const first = calibration.ensure(task);
  assert.equal(first, calibration.ensure(task));
  assert.throws(() => calibration.clear(task), /in progress/);
  await Promise.resolve();
  now = 100;
  assert.equal(first, calibration.ensure(task));
  gate.resolve();
  await first;
  now += 9;
  assert.equal(first, calibration.ensure(task));
  const second = named([{ profile: cpu, invoke: echo }]);
  await calibration.ensure(second);
  assert.equal(starts, 2);
  now++;
  await calibration.ensure(task);
  assert.equal(starts, 3);
  calibration.clear(task);
  await calibration.ensure(task);
  assert.equal(starts, 4);
});

test("a time budget excludes expensive estimates and stops late verification before training", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const expensive = named([{ profile: { ...cpu, baseMs: 200 }, invoke: forbidden }]);
  const calibration = new Calibration({
    timeoutMs: 100,
    fixtures: () => [
      {
        input: 1,
        verify: () => {
          now += 101;
          return true;
        },
      },
      fixture(),
    ],
  });
  const skipped = await calibration.ensure(expensive);
  assert.equal(skipped.calls, 0);
  assert.deepEqual(skipped.limitedBy, ["timeoutMs"]);
  const statuses = [];
  const local = named([{ profile: cpu, invoke: echo }], {
    observe: (_, __, outcome) => statuses.push(outcome.status),
  });
  await assert.rejects(calibration.ensure(local), { name: "TimeoutError" });
  assert.deepEqual(statuses, ["timeout"]);
  assert.deepEqual(local.diagnostics(), []);
});

test("invalid budgets, unnamed tasks and malformed fixtures fail before any call", async () => {
  for (const options of [
    { fixtures: null },
    { maxCalls: 129 },
    { maxCalls: 0 },
    { maxRemoteBytes: -1 },
    { maxRemoteBytes: 1.5 },
    { maxCostMicros: NaN },
    { maxCostMicros: -1 },
    { timeoutMs: 0 },
    { ttlMs: 0 },
  ])
    assert.throws(() => new Calibration({ fixtures: () => [fixture()], ...options }));
  const handlers = [{ profile: cpu, invoke: forbidden }];
  const task = named(handlers);
  for (const inputs of [
    [],
    Array(17).fill(fixture()),
    [fixture(), { input: 2 }],
    [fixture(), { ...fixture(), input: NaN }],
  ])
    await assert.rejects(new Calibration({ fixtures: () => inputs }).ensure(task), /fixture|input/);
  const unconfigured = new Task(new Planner(wasm), handlers);
  await assert.rejects(new Calibration({ fixtures: () => [fixture()] }).ensure(unconfigured), /routing/);
});
