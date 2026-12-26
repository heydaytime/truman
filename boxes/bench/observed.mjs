// Collect one real choice per training request and reserve a different set of sizes for paired tests.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  Calibration,
  createTruman,
  LearnedRouter,
  OnlineRegression,
  RoutingDatabase,
  writeRoutingSession,
} from "@truman/box/node";
import { example, handlers } from "../examples/learned-routing.mjs";
import { heldOutSizes } from "./catalog.mjs";
import { schedule, settings } from "./measure.mjs";

const trainingSizes = [4, 8, 16, 32, 64, 100, 160, 256, 480, 720];
const methods = handlers.map((h) => h.profile.implementation);

export async function collect(options) {
  const test = options.mode === "test";
  const { out, source, session, n, seed, mode, relay } = settings(options, test ? 12 : 24);
  assert(
    ["shadow", "explore", "practice", "balanced", "test"].includes(mode),
    "Expected shadow, explore, practice, balanced or test",
  );
  assert(!relay && out, "Expected a local output file and no relay");
  const sizes = test ? heldOutSizes : trainingSizes;
  const sessionRows = n * sizes.length;
  const probes = mode === "practice" ? 6 : 0;
  const expected = sessionRows * (test ? 2 : 1) + probes;
  await mkdir(dirname(out), { recursive: true });
  const host = await createTruman();
  let temp, store;
  try {
    temp = await mkdtemp(join(dirname(out), "observations-"));
    store = new RoutingDatabase(join(temp, "session.sqlite"), { maxRecords: expected });
    let state = seed ^ 0x5f36ab1;
    const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    const base = { predictor: new OnlineRegression(), onRecord: store.record };
    const learner = new LearnedRouter(
      mode === "explore" || mode === "practice"
        ? {
            ...base,
            mode: "explore",
            exploration: {
              allow: (c) => c.operation === "known-clips" && c.options.every((o) => o.local),
              probability: 0.2,
              maxPenaltyMs: 10,
              maxAttempts: Math.floor(sessionRows / 5),
              maxRemoteBytes: 0,
              maxCostMicros: 0,
              random,
            },
          }
        : { ...base, mode: "shadow" },
    );
    let assigned;
    const assignment = {
      choose: (c) => ({ index: c.options.findIndex((o) => o.implementation === assigned) }),
      observe: (context, selection, outcome) =>
        store.record({ schema: 1, at: Date.now(), context, selection, outcome }),
    };
    const task = host.task(handlers, {
      policy: { localOnly: true, maxCostMicros: 0 },
      workUnits: ({ ids }) => ids.length,
      ...(test && { ttlMs: 0 }),
      routing: {
        operation: "known-clips",
        version: "v1",
        source,
        policy: test || mode === "balanced" ? assignment : learner,
        ...(probes && {
          calibration: new Calibration({
            fixtures: () => [1, 640, 3].map((size, i) => example(size, 91 + i)),
            maxCalls: probes,
          }),
        }),
      },
    });
    const rows = [];
    for (const { item, round, sequence } of schedule(sizes, methods, n, seed)) {
      const { input, verify } = example(item, seed + 37 * round);
      const context = test ? task.choices(input) : undefined;
      const measurements = [];
      // One checked call for each training input. During evaluation, cycle both pins through first place.
      for (const implementation of test ? sequence : sequence.slice(0, 1)) {
        assigned = implementation;
        const result = await task.run(input, test ? { implementation } : {});
        assert.equal(verify(result.value), true);
        assert.equal(result.sentBytes, 0);
        if (test || mode === "balanced") assert.equal(result.decision.implementation, assigned);
        if (!test) continue;
        const [{ outcome }] = store.recent(1);
        const { target, parallelism } = result.decision;
        measurements.push({
          target,
          implementation,
          parallelism,
          status: outcome.status,
          elapsedMs: outcome.elapsedMs - outcome.selectionMs,
          sentBytes: outcome.sentBytes,
        });
      }
      if (test)
        rows.push({
          schema: 1,
          session,
          sessionRows,
          seq: rows.length,
          phase: "trial",
          condition: "heldout",
          context,
          measurements,
        });
    }
    await learner.flush();
    const log = store.recent(expected);
    assert.equal(log.length, expected);
    assert(log.every((r) => r.outcome.status === "ok"));
    const events = log.filter((r) => !r.selection.probe);
    assert.equal(events.length, sessionRows * (test ? 2 : 1));
    if (test) {
      assert.equal(rows.length, sessionRows);
      assert(
        rows.every((r) => r.context.options.length === 2 && r.context.options.every((o) => !o.measured)),
      );
      await writeFile(out, rows.map((r) => JSON.stringify(r) + "\n").join(""), { flag: "wx", mode: 0o600 });
    } else await writeRoutingSession(out, session, log);
    const counts = { scan: 0, index: 0 };
    for (const { context, selection } of events) counts[context.options[selection.index].implementation]++;
    return {
      source,
      seed,
      mode,
      sessionRows,
      counts,
      explored: events.filter((r) => r.selection.ranking?.reason === "explored").length,
    };
  } finally {
    store?.close();
    await host.close();
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { mode: { type: "string" }, out: { type: "string" } } });
  console.log(JSON.stringify(await collect(values)));
}
