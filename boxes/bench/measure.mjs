// Shared experiment for synthetic, repeatable tasks. Model callbacks receive only their own executions.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { NodeMachine } from "@truman/box/node";

export function calibrateMachine() {
  const start = performance.now();
  const host = new NodeMachine();
  host.calibrate();
  return {
    machineCalibrationMs: performance.now() - start,
    machine: (target) => (target === "device" || target === "loopback" ? host.snapshot() : undefined),
  };
}

export async function cli(run, flags) {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      machine: { type: "boolean" },
      ...Object.fromEntries(flags.map((name) => [name, { type: "boolean" }])),
    },
  });
  const { machine: requested, ...options } = values;
  const { machine, machineCalibrationMs } = requested ? calibrateMachine() : {};
  const { summary } = await run({ ...options, machine });
  if (requested) summary.machineCalibrationMs = machineCalibrationMs;
  console.log(JSON.stringify(summary, null, 2));
  if (summary.unexpectedFailures) process.exitCode = 1;
}

export function settings(opts, defaults) {
  const n = Number(opts.n ?? process.env.BENCH_N ?? defaults);
  const seed = Number(opts.seed ?? process.env.BENCH_SEED ?? 1);
  const session = opts.session ?? process.env.BENCH_SESSION ?? randomUUID();
  const source = opts.source ?? process.env.BENCH_SOURCE ?? process.platform + "." + process.arch;
  const relay = process.env.TRUMAN_BENCH_RELAY;
  assert(Number.isSafeInteger(n) && n >= 1 && n <= 1001, "BENCH_N must be 1–1001");
  assert(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff, "Expected a 32-bit BENCH_SEED");
  for (const id of [session, source]) assert.match(id, /^[a-zA-Z0-9_.-]{1,96}$/);
  if (relay !== undefined) {
    assert.match(relay, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/, "Expected a private loopback tunnel");
    assert(process.env.TRUMAN_BENCH_KEY, "Missing ephemeral test key");
  }
  return { ...opts, n, seed, source, session, relay, trials: Math.min(11, n) };
}

// Independently schedule cases and modes. Every mode takes every position once per cycle
// for each case, including when the number of cases is a multiple of the number of modes.
export function* schedule(cases, modes, n, seed) {
  const shuffle = (list) => {
    const items = [...list];
    for (let i = items.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = Math.floor(((i + 1) * seed) / 2 ** 32);
      [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
  };
  const caseSeed = seed ^ 0x41c6ce57;
  const groups = cases.map((item) => ({ item, order: shuffle(modes) }));
  seed = caseSeed;
  for (let round = 0; round < n; round++) {
    const offset = round % modes.length;
    for (const { item, order } of shuffle(groups)) {
      const sequence = [...order.slice(offset), ...order.slice(0, offset)];
      if (Math.floor(round / modes.length) % 2) sequence.reverse();
      yield { item, round, sequence };
    }
  }
}

function stats(values) {
  const a = values.toSorted((x, y) => x - y);
  if (!a.length) return { n: 0, median: null, p95: null, p99: null, mean: null };
  const p = (q) => +a[Math.ceil(q * a.length) - 1].toFixed(5);
  return {
    n: a.length,
    median: p(0.5),
    p95: p(0.95),
    p99: p(0.99),
    mean: +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(5),
  };
}

// Fit only the part of the handler time that the planner doesn't add itself.
export function executorMs(option, bytes, handlerMs) {
  const { queueMs = 0, uploadMbps = 20 } = option.resources;
  return Math.max(0, handlerMs - queueMs - (option.local ? 0 : (bytes * 0.008) / uploadMbps));
}

function fit(handler, observations, units) {
  const [lo, hi] = observations.map((samples) => {
    assert(samples.length, "No successful calibration for " + handler.profile.target);
    return stats(samples).median;
  });
  const msPerUnit = Math.max(0, (hi - lo) / (units[1] - units[0]));
  const baseMs = Math.max(0, lo - msPerUnit * units[0]);
  return { ...handler, profile: { ...handler.profile, msPerUnit, baseMs } };
}

// Use the same probes, order and fit for paired traces and matched live policies.
export async function calibrate(handlers, trials, seed, createSampler) {
  const targets = handlers.map((h) => h.profile.target);
  const observations = handlers.map(() => [[], []]);
  const units = [];
  const handlerMs = [];
  const timed = handlers.map((h, i) => ({
    ...h,
    async invoke(...args) {
      const begin = performance.now();
      try {
        return await h.invoke(...args);
      } finally {
        handlerMs[i] = performance.now() - begin;
      }
    },
  }));
  const sample = createSampler(timed);
  for (const { item, sequence } of schedule([0, 1], targets, 1, seed ^ 0x19affd8d))
    await sample(item, 29999, sequence, "warmup");
  for (const { item, round, sequence } of schedule([0, 1], targets, trials, seed)) {
    const { context, measurements } = await sample(item, 30000 + round, sequence, "warm");
    units[item] = context.workUnits;
    for (const m of measurements) {
      if (m.status !== "ok") continue;
      const i = targets.indexOf(m.target);
      const option = context.options.find((o) => o.target === m.target);
      observations[i][item].push(executorMs(option, context.bytes, handlerMs[i]));
    }
  }
  return handlers.map((h, i) => fit(h, observations[i], units));
}

function summarize(cell) {
  const { shape, times, picked, measured, remoteBytes, lanes, failures } = cell;
  const ms = Object.fromEntries(Object.entries(times).map(([mode, a]) => [mode, stats(a)]));
  const fastestMedian = Object.keys(ms)
    .filter((k) => k !== "auto" && ms[k].n)
    .sort((a, b) => ms[a].median - ms[b].median)[0];
  const ratioToBestMedian =
    ms.auto.n && ms[fastestMedian]?.median ? +(ms.auto.median / ms[fastestMedian].median).toFixed(3) : null;
  return { ...shape, ms, picked, measured, remoteBytes, lanes, failures, fastestMedian, ratioToBestMedian };
}

const baseline = { choose: () => ({ index: 0 }) };

function createTasks(host, operation, handlers, config) {
  const { workUnits, version, maxRemoteBytes } = operation;
  const routing = { operation: operation.name, source: config.source, version, machine: config.machine };
  const policy = { maxRemoteBytes, deadlineMs: 5000 };
  let observation;
  const create = (selector, ttlMs) => {
    const observer = {
      choose: (context, signal, token) => selector.choose(context, signal, token),
      observe(context, selection, outcome, token, signal) {
        observation = { context, option: context.options[selection.index], outcome };
        return selector.observe?.(context, selection, outcome, token, signal);
      },
    };
    return host.task(handlers, { workUnits, policy, ttlMs, routing: { ...routing, policy: observer } });
  };
  return {
    pinned: create(baseline, 0),
    auto: create(config.policy ?? baseline),
    reset() {
      observation = undefined;
    },
    selected() {
      return observation;
    },
  };
}

export class InjectedFailure extends Error {
  constructor(name) {
    super("Injected " + name);
    this.name = name;
  }
}

export function executionFailure(error) {
  return (
    error instanceof InjectedFailure ||
    error.name === "TimeoutError" ||
    error.name === "AbortError" ||
    /^Remote returned HTTP (408|429|5\d\d)$/.test(error.message) ||
    error.message === "fetch failed" ||
    (error.name === "BoxServiceError" &&
      (error.status === 408 || error.status === 429 || error.status >= 500))
  );
}

// Keep execution failures as observations. Bad fixtures, malformed results and policy bugs abort the run.
async function attempt(tasks, items, mode, context, check) {
  const automatic = mode === "auto";
  const task = automatic ? tasks.auto : tasks.pinned;
  const opts = automatic ? {} : { target: mode };
  tasks.reset();
  let result, error;
  const start = performance.now();
  try {
    result = items.length === 1 ? await task.run(items[0], opts) : await task.batch(items, 8, opts);
  } catch (e) {
    error = e;
  }
  const elapsedMs = performance.now() - start;
  const choice = tasks.selected();
  if (!choice) throw error ?? Error("Missing routing observation");
  const { option, outcome } = choice;
  const { target, implementation, parallelism } = option;
  if (!automatic) {
    const planned = context.options.find((o) => o.target === mode);
    assert.equal(target, mode);
    assert.equal(implementation, planned.implementation);
    assert.equal(parallelism, planned.parallelism);
  }
  if (error) {
    if (!executionFailure(error)) throw error;
    assert.notEqual(outcome.status, "ok");
  } else {
    assert.equal(outcome.status, "ok");
    check(items.length === 1 ? [result.value] : result.value);
  }
  const { status, sentBytes } = outcome;
  return {
    measurement: { target, implementation, parallelism, elapsedMs, status, sentBytes },
    measured: option.measured,
    context: choice.context,
    injected: error instanceof InjectedFailure,
  };
}

// Each operation owns independent timing history. The pinned inspection context contains
// no timings from competing runs. In a live run only the selected implementation executes.
export async function measure(host, operations, config) {
  const { n, trials, seed, source, session, out, onRow, policy } = config;
  const sessionRows = operations.reduce(
    (count, op) => count + 2 * (trials + 1) + Number(!!op.warmup) + n * op.cases.length,
    0,
  );
  const rows = [];
  const targets = operations[0].handlers.map((h) => h.profile.target);
  const modes = policy ? ["auto"] : [...targets, "auto"];
  const start = performance.now();
  const summary = {
    n,
    seed,
    source,
    session,
    trials,
    mode: policy ? "live" : "paired",
    unexpectedFailures: 0,
    injectedFailures: 0,
    profiles: {},
    results: [],
  };
  let file;
  async function sample(task, shape, round, sequence, phase, condition, cell) {
    const { operation, tasks } = task;
    operation.condition?.(condition);
    const { items, verify } = operation.fixture(shape, round, seed);
    let reference;
    const check = (values) => {
      verify(values);
      reference ??= values;
      assert.deepEqual(values, reference);
    };
    const paired = phase === "calibration" || !policy;
    let context;
    if (paired) {
      context = items.length === 1 ? tasks.pinned.choices(items[0]) : tasks.pinned.batchChoices(items, 8);
      const eligible = context.options.map((o) => o.target);
      if (phase === "calibration") assert.deepEqual(eligible.toSorted(), targets.toSorted());
      sequence = sequence.filter((mode) => mode === "auto" || eligible.includes(mode));
    }
    const measurements = [];
    let auto;
    for (const mode of sequence) {
      if (performance.now() - start > 600_000) throw Error("Benchmark exceeded 10 minutes");
      const run = await attempt(tasks, items, mode, context, check);
      const m = run.measurement;
      if (run.injected) summary.injectedFailures++;
      else if (m.status !== "ok") summary.unexpectedFailures++;
      if (mode === "auto") {
        auto = m;
        context ??= run.context;
        cell.picked[m.target] = (cell.picked[m.target] ?? 0) + 1;
        cell.measured += Number(run.measured);
        cell.remoteBytes += m.sentBytes;
      } else measurements.push(m);
      if (cell) {
        const key = mode + "-" + m.parallelism;
        cell.lanes[key] = (cell.lanes[key] ?? 0) + 1;
        if (m.status === "ok") cell.times[mode].push(m.elapsedMs);
        else cell.failures[mode] = (cell.failures[mode] ?? 0) + 1;
      }
    }
    const row = {
      schema: 1,
      session,
      sessionRows,
      seq: rows.length,
      phase,
      condition,
      context,
      measurements,
    };
    if (auto) row.auto = auto;
    rows.push(row);
    if (file) await file.writeFile(JSON.stringify(row) + "\n");
    await onRow?.(row);
    return row;
  }

  try {
    if (out) {
      await mkdir(dirname(out), { recursive: true });
      file = await open(out, "wx", 0o600);
    }
    const cells = [];
    for (const [index, operation] of operations.entries()) {
      const { handlers, endpoints, cases } = operation;
      const key = seed + index * 2654435761;
      const calibrated = await calibrate(handlers, trials, key, (timed) => {
        const probe = { operation, tasks: createTasks(host, operation, timed, config) };
        return (item, round, sequence, condition) =>
          sample(probe, endpoints[item], round, sequence, "calibration", condition);
      });
      summary.profiles[operation.name] = calibrated.map((h) => h.profile);
      const task = { operation, tasks: createTasks(host, operation, calibrated, config) };
      if (operation.warmup) await sample(task, operation.warmup, 40000, targets, "calibration", "warmup");
      for (const shape of cases)
        cells.push({
          task,
          shape,
          picked: {},
          lanes: {},
          measured: 0,
          remoteBytes: 0,
          failures: {},
          times: Object.fromEntries(modes.map((k) => [k, []])),
        });
    }
    for (const { item, round, sequence } of schedule(cells, modes, n, seed ^ 0x93c467e3)) {
      const condition = config.condition?.(round, n) ?? "warm";
      await sample(item.task, item.shape, round, sequence, "trial", condition, item);
    }
    summary.results = cells.map(summarize);
    assert.equal(rows.length, sessionRows, "Incomplete session");
    summary.totalMs = performance.now() - start;
    return { summary, rows };
  } finally {
    await file?.close();
  }
}
