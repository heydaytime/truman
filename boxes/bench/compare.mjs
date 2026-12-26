// BENCH_N=8 node boxes/bench/compare.mjs --suite lab --blocks 5 --model=tiny=target/tiny.npz
// A block shares one test endpoint. Every policy starts a fresh client, task history and learner.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  Calibration,
  CompactPredictor,
  LearnedRouter,
  NeuralPredictor,
  OnlineRegression,
  ProjectPredictor,
} from "@truman/box/node";
import { runLab, startLabServer } from "./lab.mjs";
import { runPlacement, startPlacementServer } from "./placement.mjs";
import { calibrate, calibrateMachine, executionFailure, schedule, settings } from "./measure.mjs";

const baselines = ["auto", "cold", "primed", "local", "remote", "static", "quick", "regression"];
const catalogPolicies = [
  "auto",
  "cold",
  "scan",
  "index",
  "static",
  "quick",
  "regression",
  "online",
  "explore",
];
const suites = ["single", "batch", "cloud", "lab", "stress", "catalog"];

function fixed(policy) {
  return ["local", "remote", "scan", "index"].includes(policy);
}

async function fingerprint(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function describe(spec, config) {
  const { name, checkpoint } = spec;
  let kind = spec.stream ? "stream" : name;
  if (checkpoint) {
    kind = "neural";
    if (checkpoint.endsWith(".json")) {
      const { format } = JSON.parse(await readFile(checkpoint, "utf8"));
      assert(["truman.compact/1", "truman.project/1"].includes(format), "Unknown dense model format");
      kind = format === "truman.project/1" ? "project" : "compact";
    }
  }
  const skip = spec.unprimed || name === "cold" || fixed(name);
  const calibration = skip ? "none" : spec.primeLocal ? "local" : spec.fixtures ? "fixtures" : "fit";
  return {
    kind,
    calibration,
    ...(calibration === "fit" && { trials: name === "quick" ? 1 : config.trials }),
    ...(checkpoint && {
      checkpointSha256: await fingerprint(checkpoint),
      device: kind === "neural" ? (process.env.TRUMAN_DEVICE ?? "cpu") : "js",
    }),
    ...(spec.stream && { stream: spec.stream, device: process.env.TRUMAN_DEVICE ?? "cpu" }),
    personalized:
      ["neural", "stream", "regression", "online", "explore"].includes(kind) || !!spec.personalize,
    rankWidths: !!spec.rankWidths,
    ...(spec.reuse && { reuse: spec.reuse }),
    ...(config.suite === "stress" &&
      (checkpoint || spec.stream || name === "regression") && {
        cooldownMs: spec.cooldownMs ?? 30_000,
      }),
    unseen: !!config.unseen,
  };
}

function policies(options) {
  const available = new Map(
    (options.suite === "catalog" ? catalogPolicies : baselines).map((name) => [
      name,
      { name, fixtures: name === "online" || name === "explore", primeLocal: name === "primed" },
    ]),
  );
  const networks = [
    ...(options.model ?? []).map((spec) => ({ spec, isStream: false })),
    ...(options.stream ?? []).map((spec) => ({ spec, isStream: true })),
  ];
  for (const { spec, isStream } of networks) {
    const split = spec.indexOf("=");
    assert(
      split > 0 && split < spec.length - 1,
      "Expected --model=name=checkpoint or --stream=name=settings",
    );
    const name = spec.slice(0, split);
    assert.match(name, /^[A-Za-z0-9_.-]{1,64}$/);
    assert(
      !available.has(name) && !baselines.includes(name) && !catalogPolicies.includes(name),
      "Duplicate policy " + name,
    );
    const value = spec.slice(split + 1);
    if (isStream) {
      assert.match(
        value,
        /^(tiny|small|large|xl),\d+,\d+,\d+,\d+$/,
        "Expected --stream=name=size,every,window,epochs,seed",
      );
      const [size, ...params] = value.split(",");
      const [every, window, epochs, seed] = params.map(Number);
      assert(
        every > 0 && every <= window && window <= 4096 && epochs >= 1 && epochs <= 1000 && seed <= 0xffffffff,
        "Invalid stream settings",
      );
      available.set(name, { name, stream: { size, every, window, epochs, seed } });
    } else available.set(name, { name, checkpoint: resolve(value) });
  }
  const names = options.policies?.split(",") ?? [...available.keys()];
  assert.equal(new Set(names).size, names.length, "Duplicate policy");
  for (const name of options.background ?? []) {
    const spec = available.get(name);
    assert(spec?.stream && names.includes(name), "Expected a selected stream in --background");
    spec.stream.background = true;
  }
  for (const name of options["rank-widths"] ?? []) {
    const spec = available.get(name);
    assert(
      (spec?.checkpoint || spec?.stream) && names.includes(name),
      "Expected a selected model in --rank-widths",
    );
    spec.rankWidths = true;
  }
  for (const name of options.unprimed ?? []) {
    const spec = available.get(name);
    assert(
      (spec?.checkpoint || spec?.stream) && names.includes(name),
      "Expected a selected model in --unprimed",
    );
    spec.unprimed = true;
  }
  for (const name of options.fixtures ?? []) {
    const spec = available.get(name);
    assert(
      (spec?.checkpoint || spec?.stream) && names.includes(name) && !spec.unprimed,
      "Expected a selected model without --unprimed in --fixtures",
    );
    spec.fixtures = true;
  }
  for (const name of options["prime-local"] ?? []) {
    const spec = available.get(name);
    assert(
      options.suite !== "catalog" &&
        (spec?.checkpoint || spec?.stream) &&
        names.includes(name) &&
        !spec.unprimed &&
        !spec.fixtures,
      "Expected one model with no other calibration mode for --prime-local",
    );
    spec.primeLocal = true;
  }
  for (const name of options.personalize ?? []) {
    const spec = available.get(name);
    assert(
      spec?.checkpoint?.endsWith(".json") && names.includes(name),
      "Expected a compact or project model in --personalize",
    );
    spec.personalize = true;
  }
  for (const name of options.reuse ?? []) {
    const spec = available.get(name);
    assert(
      (spec?.checkpoint || spec?.stream) && names.includes(name),
      "Expected a selected model in --reuse",
    );
    spec.reuse = { windowMs: 120_000, maxPenaltyMs: 150 };
  }
  for (const name of options["no-cooldown"] ?? []) {
    const spec = available.get(name);
    assert(
      options.suite === "stress" && (spec?.checkpoint || spec?.stream) && names.includes(name),
      "Expected a selected model in the stress suite for --no-cooldown",
    );
    spec.cooldownMs = 0;
  }
  return names.map((name) => {
    assert(available.has(name), "Unknown policy " + name);
    return available.get(name);
  });
}

// The baseline policies use Task.run/batch without a routing callback or choices preview.
// The handler records attempted items so even a partially failed batch is billed accurately.
function runner(host, operation, handlers, config, row, learner, noHistory) {
  const { version, workUnits, maxRemoteBytes } = operation;
  const { machine, source } = config;
  const routing = learner && {
    operation: operation.name,
    version,
    machine,
    source,
    policy: learner,
    rankWidths: config.rankWidths,
  };
  for (const { profile } of handlers) {
    for (const key of ["costMicros", "microsPerUnit", "microsPerMs"])
      assert.equal(profile[key] ?? 0, 0, "This comparison requires unpriced handlers");
  }
  let attempted = [];
  const task = host.task(
    handlers.map((h) => ({
      ...h,
      invoke(input, signal) {
        attempted.push({ profile: h.profile, input });
        return h.invoke(input, signal);
      },
    })),
    {
      workUnits,
      policy: { maxRemoteBytes, deadlineMs: 5000 },
      ...(noHistory && { ttlMs: 0 }),
      ...(routing && { routing }),
    },
  );
  // Three checked scalar fixtures per handler. Keep the same task for the subsequent calls.
  async function practice() {
    const start = performance.now();
    const { endpoints, fixture } = operation;
    const calibration = new Calibration({
      maxRemoteBytes: maxRemoteBytes * 6,
      maxCalls: 9,
      fixtures: () =>
        [endpoints[0], endpoints[1], endpoints[0]].map((shape, i) => {
          const { items, verify } = fixture(shape, 50000 + i, config.seed);
          assert.equal(items.length, 1);
          return {
            input: items[0],
            verify(value) {
              verify([value]);
              return true;
            },
          };
        }),
    });
    const pass = await calibration.ensure(task);
    assert.equal(pass.calls, 3 * handlers.length);
    assert.equal(attempted.length, pass.calls);
    for (const [i, sample] of pass.samples.entries()) {
      const { input, profile } = attempted[i];
      assert.equal(sample.target, profile.target);
      assert.equal(sample.implementation, profile.implementation);
      assert.equal(sample.sentBytes, profile.local ? 0 : Buffer.byteLength(JSON.stringify(input)));
    }
    await learner.flush();
    row.verified += pass.calls;
    row.calibrationCalls += pass.calls;
    row.sentBytes += pass.sentBytes;
    row.calibrationSentBytes += pass.sentBytes;
    row.calibrationMs += performance.now() - start;
  }

  async function run({ items, verify }, target, condition, calibrating) {
    attempted = [];
    const pin = target ? { target } : {};
    const probe = calibrating && learner;
    let result, failure;
    const start = performance.now();
    try {
      if (probe) {
        assert.equal(items.length, 1);
        const { profile } = handlers.find((h) => h.profile.target === target);
        result = await task.probe(items[0], {
          target,
          implementation: profile.implementation,
          signal: new AbortController().signal,
          maxRemoteBytes,
          maxCostMicros: 0,
          timeoutMs: 5000,
          verify(value) {
            verify([value]);
            return true;
          },
        });
      } else {
        result = items.length === 1 ? await task.run(items[0], pin) : await task.batch(items, 8, pin);
      }
    } catch (error) {
      const rejected =
        condition === "outage" &&
        target &&
        !attempted.length &&
        error.message.includes("no eligible implementation");
      if (!rejected && !executionFailure(error)) throw error;
      failure = error;
    }
    // Foreground policies acknowledge all updates before ending a trial. Background
    // fits may overlap trial execution, but shutdown always drains them on the session clock.
    if (learner && !row.configuration.stream?.background) await learner.flush();
    const elapsed = performance.now() - start;
    if (!calibrating) row.trialMs.push(elapsed);

    const profile = attempted[0]?.profile;
    assert(attempted.length <= items.length && attempted.every((a) => a.profile === profile));
    if (profile) {
      if (target) assert.equal(profile.target, target);
      if (condition === "outage") assert(profile.local, "Invoked a disabled route");
    }
    let bytes,
      status = "ok";
    if (failure) {
      const timeout =
        failure.name === "TimeoutError" ||
        failure.status === 408 ||
        failure.message === "Remote returned HTTP 408";
      status = timeout ? "timeout" : "failed";
      if (timeout) row.timeouts++;
      else row.failures++;
      bytes = profile?.local
        ? 0
        : attempted.reduce((sum, a) => sum + Buffer.byteLength(JSON.stringify(a.input)), 0);
    } else {
      assert.equal(attempted.length, items.length);
      const d = result.decision;
      assert.equal(d.target, profile.target);
      assert.equal(d.implementation, profile.implementation);
      assert.equal(d.local, profile.local);
      assert(d.parallelism >= 1 && d.parallelism <= Math.min(items.length, 8, profile.maxParallelism ?? 1));
      if (noHistory) assert.equal(d.measured, false);
      assert.equal(d.estimatedCostMicros, 0, "Expected an unpriced benchmark handler");
      row.estimatedCostMicros += d.estimatedCostMicros;
      bytes = result.sentBytes;
      assert.equal(bytes, d.local ? 0 : result.inputBytes);
      if (!probe) verify(items.length === 1 ? [result.value] : result.value);
      row.verified++;
      if (!calibrating) {
        const lane = d.target + "-" + d.parallelism;
        row.lanes[lane] = (row.lanes[lane] ?? 0) + 1;
        const ranking = result.selection?.ranking;
        if (ranking) {
          row.modelMs += ranking.modelMs;
          row.rankedCalls++;
          if (row.configuration.stream && ranking.predictions[result.selection.index].samples >= 3) {
            row.trainedCalls++;
            if (ranking.reason === "ranked" && ranking.comparable) {
              row.comparableCalls++;
              row.firstComparable ??= row.trialMs.length;
              if (result.selection.index !== 0) row.overrides++;
            }
          }
          if (ranking.reuse) row.coldRankings++;
          if (ranking.reason === "reuse") {
            assert(profile.local && d.local && ranking.reuse.immediate !== result.selection.index);
            row.startedForReuse++;
          }
          if (ranking.reason === "explored") {
            assert(profile.local && result.sentBytes === 0);
            assert(ranking.probabilities[result.selection.index] > 0);
            row.explored++;
          }
        }
      }
    }
    assert(Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= maxRemoteBytes);
    row.sentBytes += bytes;
    if (calibrating) {
      row.calibrationSentBytes += bytes;
      row.calibrationCalls++;
    } else {
      const counts = (row.conditions[condition] ??= { verified: 0, failures: 0, timeouts: 0 });
      counts[status === "ok" ? "verified" : status === "timeout" ? "timeouts" : "failures"]++;
      if (config.suite === "stress") {
        counts.remoteAttempts = (counts.remoteAttempts ?? 0) + Number(!!profile && !profile.local);
      }
    }
    return { target: profile?.target ?? target, status };
  }
  return { run, practice };
}

async function prepare(host, op, index, config, row, learner) {
  const { handlers, endpoints, warmup } = op;
  const started = performance.now();
  const fitted = await calibrate(
    handlers,
    row.configuration.trials,
    config.seed + index * 2654435761,
    (timed) => {
      const { run } = runner(host, op, timed, config, row, learner, true);
      return async (item, round, sequence, condition) => {
        op.condition?.(condition);
        const fixture = op.fixture(endpoints[item], round, config.seed);
        const [input] = fixture.items;
        assert.equal(fixture.items.length, 1);
        const context = {
          bytes: Buffer.byteLength(JSON.stringify(input)),
          workUnits: op.workUnits(input),
          options: handlers.map(({ profile }) => ({ ...profile, resources: profile })),
        };
        const measurements = [];
        for (const target of sequence) measurements.push(await run(fixture, target, condition, true));
        return { context, measurements };
      };
    },
  );
  // Warm all batch lanes without labeling that extra fixture as a scalar probe.
  if (warmup) {
    const { run } = runner(host, op, fitted, config, row, undefined, true);
    const fixture = op.fixture(warmup, 40000, config.seed);
    row.verifiedWarmups = 0;
    for (const h of fitted) {
      const { status } = await run(fixture, h.profile.target, "warmup", true);
      if (status === "ok") row.verifiedWarmups++;
    }
  }
  row.calibrationMs += performance.now() - started;
  return fitted;
}

async function session(config, spec) {
  const { source, suite, block, seed, n } = config;
  const policy = spec.name;
  const pinned = fixed(policy);
  const probes = spec.configuration.calibration === "fit";
  const row = {
    block,
    session: block + "." + policy,
    source,
    suite,
    policy,
    configuration: spec.configuration,
    conditions: {},
    rankedCalls: 0,
    ...(spec.stream && { trainedCalls: 0, comparableCalls: 0, overrides: 0 }),
    ...(spec.reuse && { coldRankings: 0, startedForReuse: 0 }),
    explored: 0,
    modelMs: 0,
    seed,
    calibrationMs: 0,
    calibrationCalls: 0,
    calibrationSentBytes: 0,
    trialMs: [],
    lanes: {},
    sentBytes: 0,
    estimatedCostMicros: 0,
    verified: 0,
    failures: 0,
    timeouts: 0,
    wrong: 0,
    violations: 0,
  };
  const shapes = createHash("sha256");
  const start = performance.now();
  let predictor, learner;
  const experiment = async (host, operations, opts) => {
    const cells = [];
    for (const [index, op] of operations.entries()) {
      let handlers = probes ? await prepare(host, op, index, opts, row, learner) : op.handlers;
      // Pins get the widest feasible parallelism. No width hint enters a model.
      if (suite === "batch" && pinned)
        handlers = handlers.map((h) => ({
          ...h,
          profile: { ...h.profile, msPerUnit: 1e-9 },
        }));
      const { run, practice } = runner(
        host,
        op,
        handlers,
        opts,
        row,
        learner,
        policy === "static" || policy === "quick" || pinned,
      );
      if (spec.fixtures) await practice();
      if (spec.primeLocal) {
        const start = performance.now();
        const local = handlers.filter((h) => h.profile.local);
        assert.equal(local.length, 1, "Local practice requires exactly one local handler");
        const sample = op.fixture(op.endpoints[0], 50000, config.seed);
        assert.equal(sample.items.length, 1);
        const attempt = await run(sample, local[0].profile.target, "local-practice", true);
        assert.equal(attempt.status, "ok");
        assert.equal(row.calibrationSentBytes, 0);
        row.calibrationMs += performance.now() - start;
      }
      let target;
      if (pinned) {
        const match = handlers.find(({ profile }) =>
          suite === "catalog"
            ? profile.implementation === policy
            : policy === "local"
              ? profile.local
              : suite === "cloud"
                ? profile.target === "cloudflare"
                : !profile.local,
        );
        assert(match, "Missing " + policy + " handler");
        target = match.profile.target;
      }
      for (const shape of op.cases) cells.push({ op, run, shape, target });
    }
    row.setupMs = performance.now() - start - row.calibrationMs;
    for (const { item, round } of schedule(cells, ["auto"], n, seed ^ 0x93c467e3)) {
      if (performance.now() - start > 600_000) throw Error("Session exceeded ten minutes");
      const { op, shape, run, target } = item;
      const condition = opts.condition?.(round, n) ?? "warm";
      op.condition?.(condition);
      const fixture = op.fixture(shape, round, seed);
      shapes.update(
        JSON.stringify([op.name, op.version, shape, round, seed, condition, fixture.items.length]),
      );
      const outcome = await run(fixture, target, condition, false);
      if (suite === "catalog" && outcome.status === "ok") {
        const bySize = (row.lookups ??= {});
        const counts = (bySize[shape] ??= { scan: 0, index: 0 });
        counts[outcome.target]++;
      }
    }
    assert.equal(row.trialMs.length, cells.length * n);
    assert.equal(row.verified + row.failures + row.timeouts, row.trialMs.length + row.calibrationCalls);
    row.workload = shapes.digest("hex");
  };
  try {
    if (spec.checkpoint?.endsWith(".json")) {
      const Predictor = spec.configuration.kind === "project" ? ProjectPredictor : CompactPredictor;
      const model = new Predictor(JSON.parse(await readFile(spec.checkpoint, "utf8")));
      predictor = spec.personalize ? new OnlineRegression({ prior: { model, version: spec.name } }) : model;
    } else if (spec.checkpoint || spec.stream)
      predictor = await NeuralPredictor.open({
        python: process.env.TRUMAN_PYTHON ?? "python3",
        cwd: process.env.TRUMAN_PYTHON_CWD,
        device: process.env.TRUMAN_DEVICE ?? "cpu",
        ...(spec.stream
          ? { stream: { background: false, ...spec.stream }, timeoutMs: 120_000 }
          : { checkpoint: spec.checkpoint }),
      });
    else if (["regression", "online", "explore"].includes(policy)) predictor = new OnlineRegression();
    const options = { ...config, experiment, rankWidths: spec.rankWidths };
    if (predictor) {
      if (policy === "explore") {
        let state = seed ^ 0x53cf25a1;
        const limits = {
          probability: 0.1,
          maxPenaltyMs: 10,
          maxRemoteBytes: 0,
          maxCostMicros: 0,
          maxAttempts: 10,
        };
        row.configuration = { ...spec.configuration, exploration: limits };
        learner = new LearnedRouter({
          mode: "explore",
          predictor,
          exploration: {
            ...limits,
            allow: (c) =>
              c.operation === "known-clips" && c.version === "v1" && c.options.every((o) => o.local),
            random: () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32,
          },
        });
      } else
        learner = new LearnedRouter({
          mode: "live",
          predictor,
          reuse: spec.reuse,
          cooldownMs: spec.configuration.cooldownMs,
        });
      const { machine, machineCalibrationMs } = calibrateMachine();
      row.machineCalibrationMs = machineCalibrationMs;
      options.machine = machine;
    }
    if (suite === "catalog") await config.runCatalog(options);
    else if (suite === "lab" || suite === "stress") await runLab({ ...options, stress: suite === "stress" });
    else await runPlacement({ ...options, batch: suite === "batch", cloudflare: suite === "cloud" });
  } finally {
    await predictor?.close?.();
  }
  // One wall clock, including client creation, fitting, verification, and all shutdown work.
  row.totalMs = performance.now() - start;
  if (spec.stream) row.training = predictor.training();
  return row;
}

export async function compare(options) {
  const { suite, out } = options;
  assert(suites.includes(suite), "Expected --suite " + suites.join("|"));
  const config = settings(options, 16);
  const blocks = Number(options.blocks ?? 1);
  assert(Number.isSafeInteger(blocks) && blocks >= 1 && blocks <= 100, "--blocks must be 1–100");
  if (suite === "stress") assert(config.n >= 8, "Stress mode needs at least eight rounds");
  const specs = policies(options);
  if (suite === "catalog") config.runCatalog = (await import("./catalog.mjs")).runCatalog;
  // Hash outside measured sessions. The timed worker still opens and loads the model itself.
  for (const spec of specs) spec.configuration = await describe(spec, config);
  const rows = [];
  let file;
  try {
    if (out) {
      await mkdir(dirname(out), { recursive: true });
      file = await open(out, "wx", 0o600);
    }
    for (let i = 0; i < blocks; i++) {
      const block = [config.session, config.source, suite, i].join(".");
      const seed = createHash("sha256")
        .update(JSON.stringify([config.source, suite, config.seed, i]))
        .digest()
        .readUInt32LE();
      const [{ sequence }] = schedule([0], specs, 1, Math.imul(seed ^ 0xb68f1843, 0x85ebca6b));
      const group = [];
      let service;
      try {
        if (!config.relay && suite !== "catalog")
          service = await (suite === "lab" || suite === "stress" ? startLabServer() : startPlacementServer());
        for (const spec of sequence) group.push(await session({ ...config, block, seed, service }, spec));
      } finally {
        await service?.close();
      }
      assert(
        group.every((r) => r.workload === group[0].workload),
        "Mismatched trial shapes or order",
      );
      for (const row of group) {
        if (file) await file.writeFile(JSON.stringify(row) + "\n");
        else if (import.meta.main) console.log(JSON.stringify(row));
        rows.push(row);
      }
    }
    for (const spec of specs)
      if (spec.checkpoint)
        assert.equal(
          await fingerprint(spec.checkpoint),
          spec.configuration.checkpointSha256,
          "Checkpoint changed",
        );
    return rows;
  } finally {
    await file?.close();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      suite: { type: "string" },
      blocks: { type: "string" },
      policies: { type: "string" },
      unseen: { type: "boolean" },
      model: { type: "string", multiple: true },
      stream: { type: "string", multiple: true },
      background: { type: "string", multiple: true },
      unprimed: { type: "string", multiple: true },
      personalize: { type: "string", multiple: true },
      reuse: { type: "string", multiple: true },
      "no-cooldown": { type: "string", multiple: true },
      "prime-local": { type: "string", multiple: true },
      out: { type: "string" },
      "rank-widths": { type: "string", multiple: true },
      fixtures: { type: "string", multiple: true },
    },
  });
  await compare(values);
}
