import { Timings } from "../../boxes/src/history.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { schedule, random, splits } from "./fixtures.mjs";
import { eligible, targets, request, observe } from "./plan.mjs";

export const policies = [
  "localOnly",
  "remoteOnly",
  "localFirst",
  "remoteFirst",
  "random",
  "truman",
  "hindsight",
  "shortQueue",
];
export const load = (path) => JSON.parse(gunzipSync(readFileSync(path)));

export function feasible(row) {
  return targets.filter((t) => !row.pair[t].error).sort((a, b) => row.pair[a].ms - row.pair[b].ms);
}

export function verify(trace, plan) {
  const { hosts, rows, calibration, split } = trace;
  const jobs = [...schedule(split)];
  assert.equal(rows.length, jobs.length);
  const coin = random(splits[split].seed + 1);
  const order = random(splits[split].seed + 2);
  const histories = new Map();
  const profiles = Object.fromEntries(targets.map((t) => [t, calibration[t].profile]));
  for (const [i, row] of rows.entries()) {
    const { job, choices, selected, pair, overhead } = row;
    assert.deepEqual(job, jobs[i]);
    assert.equal(row.first, order() < 0.5 ? "device" : "home");
    assert(Number.isFinite(overhead) && overhead >= 0);
    const history = histories.get(job.op) ?? new Timings();
    histories.set(job.op, history);
    const req = request(job, pair.home.sent, hosts, profiles, history, i);
    assert.deepEqual(choices, eligible(req));
    assert.equal(row.randomTarget, choices.length ? choices[Math.floor(coin() * choices.length)] : null);
    for (const t of targets) {
      const m = pair[t];
      for (const n of [m.ms, m.service, m.sent, m.received]) assert(Number.isFinite(n) && n > 0);
      assert(m.queue >= (t === "device" ? (job.hidden ?? job.device ?? 0) : (job.home ?? 0)));
      assert(m.ms >= m.service + m.queue);
      const failure = {
        memory: t === "device" ? "memory" : undefined,
        impossible: "memory",
        gpu: t === "device" ? "no-cuda" : undefined,
        "device-data": t === "home" ? "missing-db" : undefined,
        "home-data": t === "device" ? "missing-db" : undefined,
      }[job.name];
      assert.equal(m.error, failure, job.name + "/" + t);
    }
    assert.deepEqual(
      choices,
      targets.filter((t) => !pair[t].error),
    );
    if (plan) assert.deepEqual(selected, plan(req));
    if (selected.target) {
      assert(choices.includes(selected.target));
      observe(history, req, selected, pair[selected.target].ms, i, overhead);
    } else {
      assert(!choices.length || job.deadline);
    }
  }
}

export function route(row, policy) {
  const { choices, randomTarget, selected } = row;
  return (
    {
      localOnly: "device",
      remoteOnly: "home",
      localFirst: choices[0],
      remoteFirst: choices.at(-1),
      random: randomTarget,
      truman: selected.target,
      shortQueue: choices.length === 2 && (row.job.device ?? 0) > (row.job.home ?? 0) ? "home" : choices[0],
      hindsight: feasible(row)[0],
    }[policy] ?? null
  );
}

const percentile = (values, p) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * p) - 1];
const sum = (values) => values.reduce((a, b) => a + b, 0);

export function score(rows, policy) {
  assert(policies.includes(policy));
  const stats = {
    policy,
    jobs: rows.length,
    completed: 0,
    onTime: 0,
    correctRejects: 0,
    falseRejects: 0,
    failed: 0,
    late: 0,
    avoidableMisses: 0,
    localFailuresAvoidable: 0,
    offloads: 0,
    slowerOffloads: 0,
    slowerLocal: 0,
    upload: 0,
    download: 0,
  };
  const durations = [],
    overheads = [],
    losses = [];
  for (const row of rows) {
    const { pair, job } = row;
    const destination = route(row, policy);
    const best = feasible(row)[0];
    const budget = job.deadline ?? Infinity;
    const possible = best && pair[best].ms <= budget;
    const overhead = policy === "truman" ? row.overhead : 0;
    overheads.push(overhead);
    const result = pair[destination];
    if (destination === "home") {
      stats.offloads++;
      stats.upload += result.sent;
      stats.download += result.received;
    }
    const ms = (result?.ms ?? 0) + overhead;
    durations.push(ms);
    if (!destination) {
      if (best) stats.falseRejects++;
      else stats.correctRejects++;
    } else if (result.error) {
      stats.failed++;
      if (destination === "device" && best) stats.localFailuresAvoidable++;
    } else {
      stats.completed++;
      if (ms <= budget) stats.onTime++;
      else stats.late++;
      const loss = result.ms - pair[best].ms;
      if (loss > 0) {
        if (destination === "home") stats.slowerOffloads++;
        else stats.slowerLocal++;
      }
      losses.push({ loss, name: job.name, block: job.block, destination });
    }
    if (possible && (!result || result.error || ms > budget)) stats.avoidableMisses++;
  }
  return {
    ...stats,
    totalMs: sum(durations),
    p95Ms: percentile(durations, 0.95),
    decisionMs: sum(overheads),
    p95DecisionMs: percentile(overheads, 0.95),
    lostMs: sum(losses.map((x) => x.loss)),
    worst: losses.sort((a, b) => b.loss - a.loss)[0],
  };
}

// Paired replay only. Reveal the already assigned queue, never the completed
// duration. Rebuild the planner's history from its new choices in order.
export function freshQueue(trace, plan) {
  assert.equal(trace.split, "stale");
  verify(trace);
  const history = new Timings();
  const profiles = Object.fromEntries(targets.map((t) => [t, trace.calibration[t].profile]));
  return trace.rows.map(({ job, pair }, i) => {
    const req = request({ ...job, device: job.hidden }, pair.home.sent, trace.hosts, profiles, history, i);
    const selected = plan(req);
    const ms = pair[selected.target].ms;
    observe(history, req, selected, ms, i, 0);
    return { target: selected.target, ms };
  });
}

export function summary(...traces) {
  assert(traces.length);
  for (const trace of traces) {
    assert.equal(trace.split, traces[0].split);
    verify(trace);
  }
  const rows = traces.flatMap((t) => t.rows);
  const calibrationMs = sum(traces.map((t) => t.calibrationMs));
  const calibrationUpload = sum(traces.flatMap((t) => t.calibration.home.samples.map((s) => s.sent)));
  const choices = rows.filter((row) => feasible(row).length === 2);
  const results = (rows) => policies.map((p) => score(rows, p));
  const groups = Object.groupBy(rows, (r) => r.job.name);
  return {
    calibrationMs,
    calibrationUpload,
    all: results(rows),
    choice: results(choices),
    breakdown: Object.fromEntries(Object.entries(groups).map(([name, rows]) => [name, results(rows)])),
  };
}

if (import.meta.main) console.log(JSON.stringify(summary(...process.argv.slice(2).map(load)), null, 2));
