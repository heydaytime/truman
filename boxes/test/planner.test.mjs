import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createTruman,
  verifiedModule,
  remoteHandler,
  wasmHandler,
  workerHandler,
  taskTool,
  memoryWorkspace,
} from "@truman/box/node";

const root = fileURLToPath(new URL("../../", import.meta.url));
const load = (path) => readFile(root + path);
const { digest } = JSON.parse(await load("dist/invoices/manifest.json"));
const payload = JSON.parse(await load("examples/invoices/sample.json"));
const wasm = await verifiedModule(await load("dist/invoices/invoices.wasm"), digest);
const expected = { duplicates: [{ original: "a", duplicate: "b" }], totalDuplicateCents: 100 };
const device = { target: "device", implementation: "wasm", local: true, memoryMiB: 128 };
const cloud = { target: "home", implementation: "wasm", local: false, memoryMiB: 128 };
const echo = {
  profile: device,
  async invoke(v) {
    return v;
  },
};
async function runtime(t) {
  const host = await createTruman({ workers: 1 });
  t.after(() => host.close());
  return host;
}

test("Wasm router chooses an implementation, adapts and forgets with no input in diagnostics", async (t) => {
  const host = await runtime(t);
  let available = true;
  const task = host.task(
    [
      { ...echo, profile: { ...device, msPerUnit: 2, capabilities: ["offline"] } },
      {
        ...echo,
        profile: { ...cloud, baseMs: 15, costMicros: 8, msPerUnit: 0.25 },
        resources: () => ({ available }),
      },
    ],
    { workUnits: (v) => v.count },
  );
  const secret = { count: 55, token: "never-in-diagnostics" };
  assert.equal(task.preview(secret).target, "home");
  assert.equal(task.preview(secret, { objective: "cost" }).target, "device");
  assert.equal(task.preview(secret, { objective: "preferLocal" }).target, "device");
  assert.equal(task.preview(secret, { requiredCapabilities: ["offline"] }).target, "device");
  assert.equal(task.preview({ count: 1 }).target, "device");
  for (let i = 0; i < 2; i++) assert.deepEqual((await task.run(secret, { target: "device" })).value, secret);
  assert.equal(task.preview(secret, { target: "device" }).measured, true);
  assert.equal(task.preview({ count: 1 }).measured, false);
  const history = task.diagnostics();
  assert.doesNotMatch(JSON.stringify(history), /never-in-diagnostics/);
  history[0].elapsedMs = NaN;
  assert.equal(task.preview(secret, { target: "device" }).measured, true);
  task.resetHistory();
  assert.equal(task.preview(secret).target, "home");
  available = false;
  assert.equal(task.preview(secret).target, "device");
  await assert.rejects(task.run(secret, { target: "home" }), /unavailable/);
  const slow = host.task([{ ...echo, profile: { ...device, queueMs: 15000 } }]);
  await slow.run(1);
  assert.deepEqual(slow.diagnostics(), []);
  assert.throws(() => host.planner.plan({ bytes: 5, candidates: [{ ...device, maxInputBytes: null }] }));
  assert.throws(() => host.planner.plan({ bytes: NaN, candidates: [device] }));
  assert.throws(() => host.planner.plan({ bytes: 5, candidates: [device], policy: { localOn1y: true } }));
  assert.throws(() => host.task([{ ...echo, profile: { ...device, slots: -1 } }]).preview(1));
  assert.throws(() => host.task([{ ...echo, profile: { ...device, maxInputBytes: 0.1 } }]).preview(1));
});

test("shared target reservations bind all implementations until actual termination", async (t) => {
  const host = await runtime(t);
  for (const [key, value] of [
    ["memoryMiB", 32],
    ["cpus", 1],
    ["gpus", 1],
    ["slots", 1],
  ]) {
    const deferred = Promise.withResolvers();
    const active = {
      ...device,
      cpus: 4,
      gpus: 4,
      requiredGpus: 1,
      requiredMemoryMiB: 32,
      slots: 4,
      [key]: value,
    };
    const task = host.task([
      { profile: active, invoke: () => deferred.promise },
      { ...echo, profile: { ...active, implementation: "second" } },
      { ...echo, profile: { ...cloud, baseMs: 20 } },
    ]);
    const abort = new AbortController();
    const first = task.run(1, { implementation: "wasm", target: "device", signal: abort.signal });
    assert.equal(task.preview(1).target, "home", key);
    await assert.rejects(task.run(2, { implementation: "second" }), /insufficient|free slots/);
    abort.abort();
    await assert.rejects(first, { name: "AbortError" });
    assert.equal(task.preview(1).target, "home", "cancellation cannot free a running callback's lane");
    deferred.resolve(1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(task.preview(1).target, "device");
  }
});

test("batch uses ordered real Wasm workers with fresh memory and bounded inputs", async (t) => {
  const host = await runtime(t);
  const local = workerHandler({ ...device, msPerUnit: 1, slots: 3, cpus: 3 }, wasm);
  const task = host.task([local]);
  const inputs = Array.from({ length: 9 }, (_, i) => ({
    invoices: payload.invoices.map((v) => ({ ...v, cents: i + 1 })),
  }));
  const result = await task.batch(inputs, 8);
  assert.equal(result.decision.parallelism, 3);
  assert.deepEqual(
    result.value.map((r) => r.totalDuplicateCents),
    [1, 2, 3, 4, 5, 6, 7, 8, 9],
  );
  assert.equal(result.sentBytes, 0);
  await assert.rejects(task.batch([payload, { invoices: [{}, {}] }], 2));
  assert.deepEqual((await task.run(payload)).value, expected);
  assert.equal(
    (await host.task([wasmHandler({ ...device, msPerUnit: 1, maxParallelism: 8 }, wasm)]).batch(inputs, 8))
      .decision.parallelism,
    1,
  );
  await assert.rejects(task.run("x".repeat(1048576)), /exceeds/);
  assert.throws(() => workerHandler({ ...device, requiredMemoryMiB: 1 }, wasm));
  await host.close();
  await assert.rejects(task.run(payload), /closed/);
});

test("admission bounds total bytes and price across a batch before asking for secrets", async (t) => {
  const host = await runtime(t);
  let auth = 0;
  const remote = remoteHandler(
    { ...cloud, maxInputBytes: 3, costMicros: 3 },
    {
      origin: "https://invalid.example",
      digest,
      token() {
        auth++;
        throw Error("must not invoke");
      },
    },
  );
  for (const policy of [
    { localOnly: true },
    { allowedTargets: [] },
    { allowedImplementations: [] },
    { maxRemoteBytes: 5 },
    { maxCostMicros: 5 },
  ]) {
    const task = host.task([remote], { policy });
    await assert.rejects(task.batch([111, 222], 1, { target: "home" }));
  }
  await assert.rejects(host.task([remote]).batch([1, 2222], 2), /maxInputBytes/);
  assert.equal(auth, 0);
  for (const origin of [
    "http://a.invalid",
    "https://user:pass@a.invalid",
    "https://a.invalid/path",
    "file:///tmp",
  ]) {
    assert.throws(() => remoteHandler(cloud, { digest, origin, token() {} }));
  }
});

test("deadlines and aborts stop remaining items and failed work never trains the planner", async (t) => {
  const host = await runtime(t);
  let called = 0;
  const control = new AbortController();
  const task = host.task([
    {
      profile: device,
      async invoke() {
        called++;
        control.abort();
        return 42;
      },
    },
  ]);
  await assert.rejects(task.batch([1, 2, 3], 1, { signal: control.signal }), { name: "AbortError" });
  assert.equal(called, 1);
  assert.deepEqual(task.diagnostics(), []);
  const timeout = host.task(
    [
      {
        profile: device,
        async invoke(_, signal) {
          await once(signal, "abort");
          return 0;
        },
      },
    ],
    { timeoutMs: 100 },
  );
  await assert.rejects(timeout.run(null), { name: "TimeoutError" });
  assert.deepEqual(timeout.diagnostics(), []);
  let started = 0;
  const bad = host.task([
    {
      profile: device,
      async invoke() {
        started++;
        throw Error("stop");
      },
    },
  ]);
  await assert.rejects(bad.batch([1, 2, 3], 1), /stop/);
  assert.equal(started, 1);
});

test("Rust host, local worker, and approved agent task agree and expose only projected fields", async (t) => {
  const host = await runtime(t);
  const token = randomBytes(32).toString("hex");
  const processHost = spawn(
    process.env.TRUMAN_HOST_BIN ?? root + "target/debug/truman-host",
    ["dist", "127.0.0.1:0"],
    { cwd: root, env: { ...process.env, TRUMAN_TOKEN: token }, stdio: ["ignore", "ignore", "pipe"] },
  );
  const exited = once(processHost, "exit");
  t.after(async () => {
    if (processHost.exitCode === null) processHost.kill();
    await exited;
  });
  const endpoint = await new Promise((resolve, reject) => {
    let log = "";
    const timer = setTimeout(() => reject(Error("Host did not start")), 30000);
    processHost.on("error", reject);
    processHost.on("exit", () => {
      clearTimeout(timer);
      reject(Error(log));
    });
    processHost.stderr.on("data", (chunk) => {
      log += chunk;
      const url = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (url) {
        clearTimeout(timer);
        resolve(url);
      }
    });
  });
  let auth = 0;
  const handler = remoteHandler(
    { ...cloud, baseMs: 25 },
    {
      origin: endpoint,
      digest,
      token: () => {
        auth++;
        return token;
      },
    },
  );
  const local = workerHandler(device, wasm);
  const task = host.task([local, handler]);
  const onDevice = await task.run(payload);
  assert.equal(onDevice.sentBytes, 0);
  assert.deepEqual(onDevice.value, expected);
  assert.equal(auth, 0);
  const onServer = await task.run(payload, { target: "home" });
  assert.deepEqual(onServer.value, expected);
  assert.equal(onServer.sentBytes, Buffer.byteLength(JSON.stringify(payload)));
  const tools = {
    dedupe: taskTool(host.task([handler]), "Check invoice duplicates", (data) => ({
      invoices: data.invoices,
    })),
  };
  assert.throws(() => host.sandbox({ tools, policy: { localOnly: true } }), /nonlocal/);
  const box = host.box({ workspace: memoryWorkspace(), tools });
  t.after(() => box.close());
  await box.workspace.write("invoices", JSON.stringify(payload));
  await box.workspace.write("private", "private-not-projected");
  const report = await box.run(
    'console.log(await call("dedupe",{...JSON.parse(read("invoices")),private:read("private")}))',
  );
  assert.deepEqual(JSON.parse(report.output), expected);
  assert.equal(auth, 2);
  assert.doesNotMatch(JSON.stringify(box.history()), /private-not-projected/);
  const no = remoteHandler(cloud, { origin: endpoint, digest, token: () => "bad-key" });
  await assert.rejects(host.task([no]).run(payload), /401/);
  const unknown = remoteHandler(cloud, { origin: endpoint, digest: "a".repeat(64), token: () => token });
  await assert.rejects(host.task([unknown]).run(payload), /404/);
});

test("compact timing inputs preserve the complete Rust decision at bucket boundaries", async (t) => {
  const { Timings } = await import("../dist/history.js");
  const { planner } = await runtime(t);
  const inputs = [1, 1023, 1024, 1025, 2047, 2048, 2049, 1048576];
  const units = [1, 2, 3, 4, 5, 6, 7, 8, 9, 2147483649, 4294967295];
  const candidates = [
    { ...device, baseMs: 75, cpus: 4, slots: 4, maxParallelism: 4 },
    { ...cloud, baseMs: 73 },
  ];
  for (const bytes of inputs)
    for (const workUnits of units) {
      const history = Array.from({ length: 64 }, (_, i) => ({
        target: i % 5 ? "device" : "home",
        implementation: "wasm",
        bytes: i % 3 ? bytes : inputs[i % inputs.length],
        workUnits: i % 4 ? workUnits : units[i % units.length],
        warm: i % 7 === 0,
        parallelism: i % 8 === 2 ? Math.min(workUnits, 2) : 1,
        elapsedMs: (i % 13) + 1,
        finishedMs: i,
      }));
      const timings = new Timings();
      for (const sample of history) timings.record(sample);
      for (const ttlMs of [1, 8, 65]) {
        const p = { bytes, workUnits, candidates, history, ttlMs, nowMs: 64, maxParallelism: 4 };
        assert.deepEqual(
          planner.plan({ ...p, history: timings.matching(bytes, workUnits) }),
          planner.plan(p),
        );
      }
    }
});
test("resetting a task drops late timing records from a previous generation", async (t) => {
  const runtimeHost = await runtime(t);
  const wait = Promise.withResolvers();
  const task = runtimeHost.task([{ profile: device, invoke: () => wait.promise }]);
  const pending = task.run(null);
  task.resetHistory();
  wait.resolve(42);
  assert.equal((await pending).value, 42);
  assert.deepEqual(task.diagnostics(), []);
});

test("frequent small jobs cannot evict scarce measurements of a slower target", async (t) => {
  const host = await runtime(t);
  const task = host.task([
    echo,
    {
      ...echo,
      profile: { ...cloud, uploadMbps: 10000 },
      async invoke(x) {
        await new Promise((r) => setTimeout(r, 1));
        return x;
      },
    },
  ]);
  for (let i = 0; i < 2; i++) await task.run(1, { target: "home" });
  for (let i = 0; i < 100; i++) await task.run(1, { target: "device" });
  assert.equal(task.preview(1, { target: "home" }).measured, true);
  assert.equal(task.diagnostics().length, 7);
});
