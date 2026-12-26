import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import { test } from "node:test";
import { MachineReports, NodeMachine, Planner, Task } from "@truman/box/node";

function sensors(t, run = () => assert.fail("unexpected process")) {
  const clock = { now: 0, cores: [] };
  t.mock.method(performance, "now", () => clock.now);
  t.mock.method(os, "cpus", () => clock.cores);
  t.mock.method(os, "availableParallelism", () => 2);
  t.mock.method(os, "freemem", () => 100.5 * 2 ** 20);
  t.mock.method(childProcess, "execFile", run);
  return clock;
}

test("CPU pressure uses host deltas, reuses short samples and drops stale or reset counters", (t) => {
  const clock = sensors(t);
  const local = new NodeMachine();
  const core = (user, idle, sys = 0, nice = 0, irq = 0) => ({ times: { user, idle, sys, nice, irq } });
  const initial = { ageMs: 0, cpus: 2, freeMiB: 100 };
  clock.cores = [core(1000, 500), core(500, 1000)];
  assert.deepEqual(local.snapshot(), initial);
  clock.now += 100;
  clock.cores = [core(1010, 550, 10, 10, 20), core(500, 1100)];
  assert.deepEqual(local.snapshot(), { ...initial, cpuBusy: 0.25 });
  clock.now += 10;
  assert.deepEqual(local.snapshot(), { ...initial, ageMs: 10, cpuBusy: 0.25 });
  clock.now += 100;
  assert.deepEqual(local.snapshot(), initial); // No elapsed CPU ticks.
  clock.now += 100;
  clock.cores = [core(0, 0), core(0, 0)];
  assert.deepEqual(local.snapshot(), initial);
  clock.now += 100;
  clock.cores = [core(0, 100)];
  assert.deepEqual(local.snapshot(), initial); // Topology changed.
  clock.now += 100;
  clock.cores = [core(0, 200)];
  assert.equal(local.snapshot().cpuBusy, 0);
  clock.now += 5000;
  clock.cores = [core(100, 300)];
  assert.deepEqual(local.snapshot(), initial);
});

test("explicit calibration measures real integer and copy throughput only in this instance", () => {
  const local = new NodeMachine();
  assert.equal(local.snapshot().cpuUnitsPerMs, undefined);
  const report = local.calibrate();
  for (const key of ["cpuUnitsPerMs", "memoryMiBPerMs"]) {
    assert.ok(Number.isFinite(report[key]) && report[key] > 0);
    assert.equal(local.snapshot()[key], report[key]);
    assert.equal(new NodeMachine().snapshot()[key], undefined);
  }
  assert.equal(report.cpuBusy, undefined);
  assert.equal(report.gpuBusy, undefined);
});

test("only an explicit NVIDIA request reads one device, without a shell or overlapping commands", async (t) => {
  let complete;
  const clock = sensors(t, (program, args, options, done) => {
    assert.equal(program, "nvidia-smi");
    assert.deepEqual(args, [
      "--id=3",
      "--query-gpu=utilization.gpu,memory.free",
      "--format=csv,noheader,nounits",
    ]);
    assert.equal(options.shell, false);
    assert.ok(options.timeout > 0 && options.timeout <= 2000);
    assert.ok(options.maxBuffer > 0 && options.maxBuffer <= 1024);
    complete = done;
  });
  const local = new NodeMachine();
  assert.equal(local.snapshot().gpuBusy, undefined);
  for (const index of [-1, 2.5, "3;run", Infinity])
    await assert.rejects(local.sampleNvidia(index), /deviceIndex/);
  assert.equal(childProcess.execFile.mock.callCount(), 0);
  const pending = local.sampleNvidia(3);
  await assert.rejects(local.sampleNvidia(3), /in progress/);
  clock.now += 8;
  complete(null, "  37, 4231\r\n");
  assert.deepEqual(await pending, { ageMs: 8, gpuBusy: 0.37, gpuFreeMiB: 4231, cpus: 2, freeMiB: 100 });
  clock.now = 4999;
  assert.equal(local.snapshot().ageMs, 4999);
  clock.now = 5000;
  assert.deepEqual(local.snapshot(), { ageMs: 0, cpus: 2, freeMiB: 100 });
  assert.equal(childProcess.execFile.mock.callCount(), 1);
});

test("NVIDIA errors discard the old reading and reject unsupported or malformed output", async (t) => {
  let output = "100, 0";
  sensors(t, (_program, _args, _options, done) => {
    if (output instanceof Error) done(output);
    else done(null, output);
  });
  const local = new NodeMachine();
  assert.equal((await local.sampleNvidia()).gpuBusy, 1);
  output = new Error("nvidia-smi not installed");
  await assert.rejects(local.sampleNvidia(), /not installed/);
  assert.equal(local.snapshot().gpuFreeMiB, undefined);
  for (output of ["", "N/A, 300", "101, 300", "0, -1", "0, 9007199254740992", "0, 5\n1, 6"]) {
    await assert.rejects(local.sampleNvidia(), /nvidia-smi/);
    assert.equal(local.snapshot().gpuBusy, undefined);
  }
});

test("cached reports account for transit time, reject stale updates and never retain extra fields", (t) => {
  const clock = sensors(t);
  const reports = new MachineReports({ ttlMs: 100 });
  const input = { ageMs: 30, cpuBusy: 0, gpuBusy: 1, freeMiB: 0, token: "private" };
  reports.ingest("linux", input);
  input.cpuBusy = 1;
  reports.snapshot("linux").freeMiB = 39;
  assert.equal(reports.snapshot("studio"), undefined);
  clock.now = 10;
  reports.ingest("linux", { ageMs: 60, cpuBusy: 0.9 });
  assert.deepEqual(reports.snapshot("linux"), { ageMs: 40, cpuBusy: 0, gpuBusy: 1, freeMiB: 0 });
  clock.now = 70;
  assert.equal(reports.snapshot("linux"), undefined);
  reports.ingest("linux", { ageMs: 100, cpuBusy: 0.2 });
  assert.equal(reports.snapshot("linux"), undefined);
  reports.ingest("linux", { ageMs: 0, cpus: 2 });
  assert.deepEqual(reports.snapshot("linux"), { ageMs: 0, cpus: 2 });
});

test("reports validate identity, time and sensor ranges and bound cache size", () => {
  for (const ttlMs of [0, -1, null, 1.5, 300001]) assert.throws(() => new MachineReports({ ttlMs }), /ttlMs/);
  const reports = new MachineReports();
  for (const target of [null, "", "x".repeat(129), "new line\n"])
    assert.throws(() => reports.ingest(target, { ageMs: 0 }), /target/);
  for (const entry of [
    { ageMs: undefined },
    { ageMs: -1 },
    { cpus: 0 },
    { cpus: 2.5 },
    { cpuBusy: 1.1 },
    { gpuBusy: -1 },
    { gpuFreeMiB: NaN },
    { freeMiB: -1 },
    { cpuUnitsPerMs: Infinity },
    { memoryMiBPerMs: "10" },
  ])
    assert.throws(() => reports.ingest("linux", { ageMs: 0, ...entry }), RangeError);
  for (let i = 0; i < 128; i++) reports.ingest("gpu/" + i, { ageMs: 0, cpus: 2 });
  reports.ingest("gpu/0", { ageMs: 0, cpus: 3 });
  reports.ingest("extra", { ageMs: 0, cpus: 1 });
  assert.equal(reports.snapshot("gpu/0").cpus, 3);
  assert.equal(reports.snapshot("gpu/1"), undefined);
  assert.equal(reports.snapshot("extra").cpus, 1);
});

test("the Wasm planner enforces local policy and actual capacity before consulting telemetry", async () => {
  const router = await WebAssembly.compile(await readFile(new URL("../dist/router.wasm", import.meta.url)));
  const reports = new MachineReports();
  reports.ingest("studio", { ageMs: 0, cpus: 32, gpuFreeMiB: 8192, token: "private" });
  const cpu = { target: "studio", implementation: "cpu", local: true, cpus: 1, memoryMiB: 128 };
  const fail = async () => assert.fail("Ineligible handler ran");
  const task = new Task(
    new Planner(router),
    [
      { profile: cpu, invoke: async (v) => v },
      { profile: { ...cpu, implementation: "gpu", gpus: 0, requiredGpus: 1 }, invoke: fail },
      { profile: { ...cpu, target: "linux", local: false }, invoke: fail },
    ],
    {
      policy: { localOnly: true },
      routing: {
        source: "studio",
        operation: "echo",
        version: "1",
        machine(target) {
          assert.equal(target, "studio");
          return reports.snapshot(target);
        },
        policy: {
          choose({ options }) {
            assert.equal(options.length, 1);
            const [{ resources, machine }] = options;
            assert.equal(resources.cpus, 1);
            assert.equal(machine.cpus, 32);
            assert.equal(machine.gpuFreeMiB, 8192);
            assert.equal("token" in machine, false);
            return { index: 0 };
          },
        },
      },
    },
  );
  const result = await task.run(42);
  assert.equal(result.value, 42);
  assert.equal(result.decision.implementation, "cpu");
  assert.equal(result.sentBytes, 0);
});
