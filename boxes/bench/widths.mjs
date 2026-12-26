// Paired full-width training labels for repeatable itinerary batches. Run on a private test host.
import assert from "node:assert/strict";
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { cli, executionFailure, schedule } from "./measure.mjs";
import { runPlacement } from "./placement.mjs";

const same = (a, b) =>
  a.target === b.target && a.implementation === b.implementation && a.parallelism === b.parallelism;

export async function collectWidths(host, [operation], config) {
  const { n, session, source, seed, machine, out, unseen } = config;
  const { workUnits, handlers, version, maxRemoteBytes } = operation;
  let pin, observed;
  const task = host.task(handlers, {
    workUnits,
    policy: { maxRemoteBytes, maxCostMicros: 0, deadlineMs: 5000 },
    ttlMs: 0,
    routing: {
      operation: operation.name,
      version,
      source,
      machine,
      rankWidths: true,
      policy: {
        choose(c) {
          const index = c.options.findIndex((o) => same(o, pin));
          assert(index >= 0, "Candidate changed during a paired trial");
          return { index };
        },
        observe(c, { index }, outcome) {
          assert(same(c.options[index], pin));
          observed = outcome;
        },
      },
    },
  });
  const counts = unseen ? [3, 9, 13] : [2, 4, 6, 8, 12, 16];
  const stops = unseen ? [10, 15] : [8, 11, 14, 16];
  const cells = counts.flatMap((count) => stops.map((length) => ({ count, stops: length })));
  const rows = [];
  const summary = { session, n, seed, source, unexpectedFailures: 0, trialCalls: 0 };
  const start = performance.now();
  const orders = new Map();
  let file;

  async function sample(shape, round, warmup = false) {
    const { items, verify } = operation.fixture(shape, round, seed);
    const context = task.batchChoices(items, 8);
    const { options } = context;
    assert(options.every((o) => !o.measured && o.estimatedCostMicros === 0));
    assert.equal(new Set(options.map((o) => o.target)).size, handlers.length);
    let order = orders.get(shape);
    if (!order) {
      order = schedule([shape], options, n, seed ^ Math.imul(65537 * shape.count + shape.stops, 0xb68f1843));
      orders.set(shape, order);
    }
    const { sequence } = order.next().value;
    assert.equal(sequence.length, options.length);
    const measurements = [];
    for (const wanted of sequence) {
      if (performance.now() - start > 600000) throw Error("Width sweep exceeded ten minutes");
      pin = options.find((o) => same(o, wanted));
      assert(pin, "Incomplete candidate set");
      observed = undefined;
      const before = performance.now();
      let result;
      try {
        result = await task.batch(items, 8);
      } catch (error) {
        if (!observed || !executionFailure(error)) throw error;
        summary.unexpectedFailures++;
      }
      const elapsedMs = performance.now() - before;
      if (result) {
        assert(same(result.decision, pin));
        assert.equal(observed.status, "ok");
        verify(result.value);
      }
      const { target, implementation, parallelism } = pin;
      const { status, sentBytes } = observed;
      assert(sentBytes <= maxRemoteBytes);
      measurements.push({ target, implementation, parallelism, status, sentBytes, elapsedMs });
      if (!warmup) summary.trialCalls++;
    }
    const row = {
      schema: 1,
      session,
      sessionRows: 1 + cells.length * n,
      seq: rows.length,
      phase: warmup ? "calibration" : "trial",
      condition: warmup ? "warmup" : "warm",
      context,
      measurements,
    };
    rows.push(row);
    if (file) await file.writeFile(JSON.stringify(row) + "\n");
  }

  try {
    if (out) {
      await mkdir(dirname(out), { recursive: true });
      file = await open(out, "wx", 0o600);
    }
    await sample(operation.warmup, 40000, true);
    for (const { item, round } of schedule(cells, [0], n, seed ^ 0x93c467e3)) await sample(item, round);
    summary.totalMs = performance.now() - start;
    return { summary, rows };
  } finally {
    await file?.close();
  }
}

if (import.meta.main)
  await cli((opts) => runPlacement({ ...opts, batch: true, experiment: collectWidths }), ["unseen"]);
