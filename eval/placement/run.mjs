import { Timings } from "../../boxes/src/history.ts";
// Run on the client. stdin/stdout form a duplex pipe to the remote worker.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { schedule, payload, expected, random, splits } from "./fixtures.mjs";
import { planner, targets, request, eligible, observe } from "./plan.mjs";

const [file, destination, split = "baseline"] = process.argv.slice(2);
assert(Object.hasOwn(splits, split) && destination, "run.mjs router.wasm output.json.gz [split]");
const wasm = readFileSync(file);
const plan = planner(wasm);
const device = spawn("python3", [fileURLToPath(new URL("./worker.py", import.meta.url)), "device"], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, MALLOC_ARENA_MAX: "1" },
});
const closed = once(device, "exit");

function stream(input, output) {
  const lines = createInterface({ input })[Symbol.asyncIterator]();
  async function read() {
    const timer = setTimeout(() => input.destroy(Error("Worker timeout")), 20000);
    try {
      const { value, done } = await lines.next();
      assert(!done, "worker exited early");
      return { ...JSON.parse(value), received: Buffer.byteLength(value) + 1 };
    } finally {
      clearTimeout(timer);
    }
  }
  return { read, output };
}
const peers = { device: stream(device.stdout, device.stdin), home: stream(process.stdin, process.stdout) };
const packet = (job, data, target) =>
  Buffer.from(
    JSON.stringify([
      job.op,
      job.input,
      job.units,
      data,
      target === "device" ? (job.hidden ?? job.device ?? 0) : (job.home ?? 0),
    ]) + "\n",
  );

async function execute(job, target, data, answer) {
  const { output, read } = peers[target];
  const start = performance.now();
  const frame = packet(job, data, target);
  const rate = target === "home" && job.rate;
  const chunk = rate ? 16384 : frame.length;
  for (let offset = 0; offset < frame.length; offset += chunk) {
    const part = frame.subarray(offset, offset + chunk);
    if (rate)
      await sleep(Math.max(0, ((offset + part.length) * 0.008) / rate - (performance.now() - start)));
    if (!output.write(part)) await once(output, "drain");
  }
  const { value, ...outcome } = await read();
  const ms = performance.now() - start;
  if (!outcome.error) assert.deepEqual(value, answer);
  return { ...outcome, sent: frame.length, ms };
}

// Independent, predeclared calibration. Nothing from the scored inputs enters these rates.
async function calibrate(target) {
  const samples = [];
  const median = async (op, units, kb = 0) => {
    const job = { op, input: 16509, units, kb };
    const data = payload(job);
    const answer = expected(job, data);
    const values = [];
    for (let i = 0; i < 3; i++) {
      const result = await execute(job, target, data, answer);
      assert(!result.error);
      samples.push({ ...job, ...result });
      values.push(result);
    }
    return values.sort((a, b) => a.ms - b.ms)[1];
  };
  const small = await median("crc", 1);
  const large = await median("crc", 1, 128);
  const profile = {
    small: small.ms,
    mbps: ((large.sent - small.sent) * 0.008) / Math.max(0.01, large.ms - small.ms),
    tiles: (await median("tiles", 8)).ms / 8,
    chain: (await median("chain", 4)).ms / 4,
  };
  return { profile, samples };
}

async function run() {
  const hosts = { device: await peers.device.read(), home: await peers.home.read() };
  assert(!hosts.device.cuda && hosts.home.cuda, "requires a non-CUDA client and a CUDA peer");
  const start = performance.now();
  const calibration = { device: await calibrate("device"), home: await calibrate("home") };
  const profiles = { device: calibration.device.profile, home: calibration.home.profile };
  const calibrationMs = performance.now() - start;
  console.error({ hosts, profiles, calibrationMs });
  const coin = random(splits[split].seed + 1);
  const order = random(splits[split].seed + 2);
  const rows = [];
  const histories = new Map();
  const now = () => Math.floor(performance.now());
  for (const job of schedule(split)) {
    const data = payload(job);
    const answer = expected(job, data);
    const bytes = packet(job, data, "home").length;
    if (!histories.has(job.op)) histories.set(job.op, new Timings());
    const history = histories.get(job.op);
    const before = performance.now();
    const req = request(job, bytes, hosts, profiles, history, now());
    const selected = plan(req);
    const overhead = performance.now() - before;
    const choices = eligible(req);
    const randomTarget = choices.length ? choices[Math.floor(coin() * choices.length)] : null;

    const first = order() < 0.5 ? "device" : "home";
    const pair = {};
    for (const target of [first, first === "home" ? "device" : "home"]) {
      pair[target] = await execute(job, target, data, answer);
      if (selected.target === target && !pair[target].error)
        observe(history, req, selected, pair[target].ms, now(), overhead);
    }
    rows.push({ job, choices, randomTarget, selected, overhead, first, pair });
  }
  const trace = {
    split,
    wasm: createHash("sha256").update(wasm).digest("hex"),
    node: process.version,
    hosts,
    calibration,
    calibrationMs,
    rows,
  };
  writeFileSync(destination, gzipSync(JSON.stringify(trace)), { flag: "wx" });
}

try {
  await run();
} finally {
  device.stdin.end();
  process.stdin.destroy();
  process.stdout.end();
  const [code] = await closed;
  assert.equal(code, 0);
}
