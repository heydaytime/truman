import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { NeuralPredictor } from "@truman/box/node";

const profile = { target: "desktop", implementation: "js", local: true, memoryMiB: 128, baseMs: 1 };
const context = {
  source: "test",
  operation: "render",
  version: "v1",
  bytes: 10,
  workUnits: 8,
  invocations: 1,
  largestInputBytes: 10,
  options: [{ ...profile, resources: profile, parallelism: 1 }],
};
const outcome = { status: "ok", elapsedMs: 100, selectionMs: 1, sentBytes: 0 };
const signal = new AbortController().signal;

const script = `
  import { createInterface } from "node:readline";
  const mode = process.argv.includes("--stream") ? process.argv[process.argv.indexOf("--seed") + 1]
    : process.argv[process.argv.indexOf("--checkpoint") + 1];
  const emit = msg => console.log(JSON.stringify(msg));
  if (mode !== "silent") process.stdout.write('{"ready":true}\\n'.repeat(mode === "double" ? 2 : 1));
  let total = 0;
  for await (const line of createInterface({ input: process.stdin })) {
    const group = [].concat(JSON.parse(line));
    for (const { id, op, context } of group) {
    if (mode === "exit") process.exit(3);
    if (mode === "hang") continue;
    if (op === "flush") {
      await new Promise(resolve => setTimeout(resolve, 150));
      emit({id,ok:true,training:{ms:0,fits:0,lastWindow:0,coalesced:0}});
    }
    else if (mode === "11") emit({ id, predictions: [{ms: 1, uncertainty: 1, samples: 0}] });
    else if (mode === "12") emit({ id, predictions: [{ms: 1, uncertainty: 1, samples: 193}] });
    else if (mode === "oversize") console.log("a".repeat(70000));
    else if (mode === "invalid") emit({ id, predictions: [{ms: -1, uncertainty: 5}] });
    else if (mode === "negative") emit({ id, predictions: [{ms: 1, uncertainty: 1, probabilityFastest: -3}] });
    else if (mode === "partial") emit({ id, predictions: [{ms: 1, uncertainty: 1, probabilityFastest: 0.5}] });
    else if (mode === "mismatch") emit({ id: id + 1, predictions: [] });
    else if (mode === "reject") emit({ id, error: "invalid training log" });
    else if (mode === "bad-ack") emit({ id, ok: false });
    else if (op === "observe") { total++; setTimeout(() => emit({id,ok:true}), 15); }
    else if (mode === "groups") emit({ id, predictions: context.options.map(() =>
      ({ ms: group.length, uncertainty: total })) });
    else setTimeout(() => emit({ id, predictions: [{ ms: context.bytes + total, uncertainty: 1 }] }),
      context.bytes === 10 ? 25 : 0);
    }
  }
  if (mode === "refuse-close") setInterval(() => {}, 1000);
`;

function fake(t) {
  const { spawn } = childProcess;
  let count = 0;
  t.mock.method(childProcess, "spawn", (python, args, options) => {
    count++;
    assert.equal(python, "/local/python");
    assert.equal(options.shell, false);
    assert.deepEqual(Object.keys(options.env).sort(), ["CUDA_VISIBLE_DEVICES", "PATH", "SystemRoot"]);
    assert.ok(args.includes("learning.torch_router"));
    assert.equal(args[args.indexOf("--cpu-threads") + 1], "1");
    if (args.includes("--stream")) assert.equal(args.at(-1), "--background");
    else assert.equal(args.at(-1), "name with $ metacharacters");
    return spawn(process.execPath, ["--input-type=module", "-e", script, "--", ...args], options);
  });
  t.after(() => {
    assert.equal(count, 1);
  });
  return (checkpoint, options = {}) =>
    NeuralPredictor.open({
      python: "/local/python",
      checkpoint,
      state: "name with $ metacharacters",
      ...options,
    });
}

test("one worker matches concurrent responses, drains acknowledgements and closes once", async (t) => {
  const predictor = await fake(t)("normal");
  const results = await Promise.all(
    [context, { ...context, bytes: 20 }].map((c) => predictor.predict(c, signal)),
  );
  assert.deepEqual(
    results.map((r) => r[0].ms),
    [10, 20],
  );
  predictor.observe(context, 0, outcome);
  await predictor.flush();
  assert.equal((await predictor.predict(context, signal))[0].ms, 11);
  predictor.observe(context, 0, outcome);
  await Promise.all([predictor.close(), predictor.close()]);
  await assert.rejects(predictor.predict(context, signal), /closing/);
});

test("cancelled replies are consumed without poisoning later predictions", async (t) => {
  const predictor = await fake(t)("normal");
  const controller = new AbortController();
  const pending = predictor.predict(context, controller.signal);
  controller.abort(new Error("job cancelled"));
  await assert.rejects(pending, /job cancelled/);
  await assert.rejects(predictor.predict(context, controller.signal), /job cancelled/);
  assert.equal((await predictor.predict({ ...context, bytes: 21 }, signal))[0].ms, 21);
  await predictor.close();
});

test("same-turn predictions share a batch without crossing feedback or the padded width limit", async (t) => {
  const predictor = await fake(t)("groups");
  const group = (width) =>
    predictor.predict({ ...context, options: Array(width).fill(context.options[0]) }, signal);
  const before = [group(1), group(3)];
  predictor.observe(context, 0, outcome);
  const after = [group(64), group(64), group(65), group(65)];
  const results = await Promise.all([...before, ...after]);
  assert.deepEqual(
    results.map((r) => [r.length, r[0].ms, r[0].uncertainty]),
    [
      [1, 2, 0],
      [3, 2, 0],
      [64, 2, 1],
      [64, 2, 1],
      [65, 1, 1],
      [65, 1, 1],
    ],
  );
  await predictor.close();
});

test("input and concurrent queue limits reject excess work", async (t) => {
  const predictor = await fake(t)("normal");
  await assert.rejects(predictor.predict({ ...context, source: "a".repeat(1 << 20) }, signal), /exceeds/);
  const replies = Array.from({ length: 64 }, () => predictor.predict(context, signal));
  await assert.rejects(predictor.predict(context, signal), /queue full/);
  await Promise.all(replies);
  await predictor.close();
});

test("feedback bursts wait for space and preserve the worker", async (t) => {
  const predictor = await fake(t)("groups");
  for (let i = 0; i < 150; i++) {
    const result = predictor.observe(context, 0, outcome);
    if (i === 64) assert.ok(result instanceof Promise);
  }
  await predictor.flush();
  assert.equal((await predictor.predict(context, signal))[0].uncertainty, 150);
  await predictor.close();
});

test("background flush excludes concurrent submissions without killing the worker", async (t) => {
  const predictor = await fake(t)(undefined, {
    state: undefined,
    stream: { size: "tiny", seed: 11 },
    timeoutMs: 80,
  });
  const draining = predictor.flush();
  assert.equal(predictor.flush(), draining);
  await assert.rejects(predictor.predict(context, signal), /flushing/);
  assert.throws(() => predictor.observe(context, 0, outcome), /flushing/);
  await draining;
  assert.equal((await predictor.predict(context, signal))[0].samples, 0);
  await predictor.close();
});

for (const seed of [12, 13]) {
  test("a streamed prediction needs support within the window " + seed, async (t) => {
    const predictor = await fake(t)(undefined, { state: undefined, stream: { size: "tiny", seed } });
    await assert.rejects(predictor.predict(context, signal), /Invalid neural predictions/);
    await assert.rejects(predictor.close(), /Invalid neural predictions/);
  });
}

test("a missing readiness handshake cannot strand opening", async (t) => {
  await assert.rejects(fake(t)("silent", { startupTimeoutMs: 40 }), /startup timed out/);
});

test("a second handshake in the same frame fails startup", async (t) => {
  await assert.rejects(fake(t)("double"), /Unknown neural worker reply ID/);
});

test("a delayed event loop cannot let expired replies pass ahead of the timer", async (t) => {
  const predictor = await fake(t)("normal", { timeoutMs: 1000 });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const pending = predictor.predict(context, signal);
  now = 1001;
  await assert.rejects(pending, /timed out/);
  await assert.rejects(predictor.close(), /timed out/);
});

test("a worker that cannot start rejects opening", async () => {
  await assert.rejects(
    NeuralPredictor.open({ python: "/no/such/python", checkpoint: "missing", cpuThreads: 0 }),
    /cpuThreads/,
  );
  await assert.rejects(NeuralPredictor.open({ python: "/no/such/python", checkpoint: "missing" }), /ENOENT/);
});

test("opening is cancellable and cleans up the worker", async (t) => {
  const controller = new AbortController();
  const pending = fake(t)("silent", { signal: controller.signal });
  controller.abort(new Error("stop startup"));
  await assert.rejects(pending, /stop startup/);
});

test("close rejects an invalid acknowledgement even without an explicit flush", async (t) => {
  const predictor = await fake(t)("bad-ack");
  predictor.observe(context, 0, outcome);
  await assert.rejects(predictor.close(), /acknowledgement/);
});

test("close enforces a deadline after sending EOF", async (t) => {
  const predictor = await fake(t)("refuse-close", { timeoutMs: 80 });
  await assert.rejects(predictor.close(), /shutdown timed out/);
});

for (const [mode, reason] of [
  ["oversize", /Oversized/],
  ["invalid", /Invalid neural/],
  ["negative", /Invalid probabilityFastest/],
  ["partial", /whole set/],
  ["mismatch", /Unknown neural/],
  ["exit", /exited/],
  ["hang", /timed out/],
]) {
  test(`a broken neural worker fails pending predictions and close (${mode})`, async (t) => {
    const predictor = await fake(t)(mode, { timeoutMs: mode === "hang" ? 80 : 2000 });
    await assert.rejects(predictor.predict(context, signal), reason);
    await assert.rejects(predictor.close(), reason);
  });
}

test("a rejected asynchronous observation fails flush, later calls and close", async (t) => {
  const predictor = await fake(t)("reject");
  predictor.observe(context, 0, outcome);
  await assert.rejects(predictor.flush(), /invalid training log/);
  await assert.rejects(predictor.predict(context, signal), /invalid training log/);
  await assert.rejects(predictor.close(), /invalid training log/);
});

const python = process.env.TRUMAN_TEST_PYTHON;
const device = process.env.TRUMAN_TEST_DEVICE ?? "cpu";
test(
  "the background trainer drains its latest window and reports all requested fits",
  { skip: !python },
  async () => {
    const predictor = await NeuralPredictor.open({
      python,
      device,
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      stream: { size: "tiny", every: 4, window: 12, epochs: 2 },
      timeoutMs: 60_000,
    });
    try {
      for (let i = 0; i < 20; i++) predictor.observe(context, 0, outcome);
      await predictor.flush();
      const { fits, lastWindow, ms, coalesced } = predictor.training();
      assert.equal(fits + coalesced, 5);
      assert(fits >= 2 && ms > 0);
      assert.equal(lastWindow, 12);
      const [result] = await predictor.predict(context, signal);
      assert.equal(result.samples, 12);
      for (let i = 0; i < 4; i++) predictor.observe(context, 0, outcome);
      await predictor.close();
      assert.equal(predictor.training().fits, fits + 1);
    } finally {
      await predictor.close();
    }
  },
);

test("an invalid streaming policy never starts a service", async () => {
  const stream = { size: "tiny", every: 12, window: 12 };
  const opts = { python: "must-not-start", stream };
  await assert.rejects(NeuralPredictor.open({ ...opts, checkpoint: "base.npz" }), /without a checkpoint/);
  await assert.rejects(NeuralPredictor.open({ ...opts, state: "local.db" }), /without a checkpoint/);
  await assert.rejects(NeuralPredictor.open({ ...opts, stream: { ...stream, window: 11 } }), /window/);
  await assert.rejects(NeuralPredictor.open({ ...opts, stream: { size: "unknown" } }), /size/);
});

test(
  "a fresh PyTorch worker refits after successes and drops unsupported choices",
  { skip: !python },
  async () => {
    const predictor = await NeuralPredictor.open({
      python,
      device,
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      stream: { size: "tiny", window: 4, every: 4, epochs: 3, background: false },
      timeoutMs: 60_000,
    });
    try {
      const other = { ...profile, implementation: "wasm" };
      const choices = {
        ...context,
        options: [...context.options, { ...other, resources: other, parallelism: 1 }],
      };
      const read = async () => (await predictor.predict(choices, signal)).map((p) => p.samples);
      assert.deepEqual(await read(), [0, 0]);
      for (let i = 0; i < 3; i++) predictor.observe(choices, 0, outcome);
      predictor.observe(choices, 1, { ...outcome, status: "timeout" });
      assert.deepEqual(await read(), [0, 0]);
      predictor.observe(choices, 1, outcome);
      assert.deepEqual(await read(), [3, 1]);
      for (let i = 0; i < 4; i++) predictor.observe(choices, 1, outcome);
      await predictor.flush();
      assert.deepEqual(await read(), [0, 4]);
      const { fits, lastWindow, ms } = predictor.training();
      assert.equal(fits, 2);
      assert.equal(lastWindow, 4);
      assert(ms > 0);
    } finally {
      await predictor.close();
    }
  },
);

test("real PyTorch service adapts and reopens its persistent state", { skip: !python }, async (t) => {
  const cwd = fileURLToPath(new URL("../../", import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), "truman-neural-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const options = { python, cwd, checkpoint: join(dir, "base.npz"), state: join(dir, "online.sqlite") };
  execFileSync(
    python,
    [
      "-B",
      "-s",
      "-c",
      `
import sys
from learning.neural import Router, FIELDS
from learning.torch_router import save_model
save_model(sys.argv[1], Router("tiny", 0, FIELDS), {}, "tiny")
  `,
      options.checkpoint,
    ],
    { cwd, timeout: 60000 },
  );
  const predictor = await NeuralPredictor.open(options);
  const initial = await predictor.predict(context, signal);
  const batch = await Promise.all(
    [context, { ...context, bytes: 21 }].map((c) => predictor.predict(c, signal)),
  );
  assert(Math.abs(batch[0][0].ms / initial[0].ms - 1) < 1e-5);
  predictor.observe(context, 0, outcome);
  const updated = await predictor.predict(context, signal);
  await predictor.close();
  assert.ok(updated[0].ms > initial[0].ms);
  const reopened = await NeuralPredictor.open(options);
  assert.deepEqual(await reopened.predict(context, signal), updated);
  await reopened.close();
});
