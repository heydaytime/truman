// A self-contained experiment. No network, model download or material from a real project.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Calibration,
  createTruman,
  LearnedRouter,
  NodeMachine,
  OnlineRegression,
  RoutingDatabase,
  summarizeRouting,
} from "@truman/box/node";

// Check clip IDs against a snapshot. Scanning avoids building an index on a tiny request.
// Rebuilding an index once is useful when many lookups share a snapshot.
const catalog = Array.from({ length: 65_536 }, (_, i) => 3 * i + 2);
const methods = {
  scan: (ids) => ids.map((id) => catalog.includes(id)),
  index(ids) {
    const index = new Set(catalog);
    return ids.map((id) => index.has(id));
  },
};
export const handlers = Object.entries(methods).map(([implementation, check]) => ({
  profile: { target: "device", implementation, local: true, memoryMiB: 64 },
  async invoke({ ids }) {
    return check(ids);
  },
}));

export function example(count, offset) {
  const ids = Array.from({ length: count }, (_, i) => (i * 401 + offset) % 210_000);
  const expected = ids.map((id) => id % 3 === 2 && id <= catalog.at(-1));
  return {
    input: { ids },
    verify(value) {
      assert.deepEqual(value, expected);
      return true;
    },
  };
}

async function session(host, path, mode, machine) {
  const store = new RoutingDatabase(path);
  const predictor = new OnlineRegression({ profiles: store, scope: "demo" });
  const policy = new LearnedRouter({ mode, predictor, onRecord: store.record });
  const calibration =
    mode === "shadow"
      ? new Calibration({
          fixtures: () => [1, 768, 2, 640].map((count, i) => example(count, 137 + i)),
        })
      : undefined;
  const task = host.task(handlers, {
    policy: { localOnly: true },
    workUnits: ({ ids }) => ids.length,
    routing: {
      operation: "known-clips",
      version: "v1",
      source: "device",
      policy,
      calibration,
      machine: () => machine.snapshot(),
    },
  });
  const results = [];
  try {
    for (const count of [3, 512, 4, 700]) {
      const fixture = example(count, mode === "live" ? 201 : 173);
      const result = await task.run(fixture.input);
      fixture.verify(result.value);
      await policy.flush();
      const [{ context, selection, outcome }] = store.recent(1);
      const ranking = selection.ranking;
      results.push({
        mode,
        lookups: count,
        recommended: context.options[ranking.recommended].implementation,
        executed: result.decision.implementation,
        practiceMs: outcome.calibrationMs ?? 0,
        elapsedMs: outcome.elapsedMs,
        estimates: context.options.map(({ implementation }, i) => ({
          implementation,
          ms: ranking.predictions[i].ms,
          samples: ranking.predictions[i].samples,
        })),
      });
    }
    return results;
  } finally {
    try {
      await policy.flush();
    } finally {
      store.close();
    }
  }
}

export async function demonstrate() {
  const dir = await mkdtemp(join(tmpdir(), "truman-lookup-"));
  const path = join(dir, "learn.sqlite");
  let host;
  try {
    host = await createTruman();
    const machine = new NodeMachine();
    machine.calibrate();
    const shadow = await session(host, path, "shadow", machine);
    // The second session has a fresh Task and reopens only the saved local statistics.
    const live = await session(host, path, "live", machine);
    const db = new RoutingDatabase(path);
    try {
      const records = db.recent();
      assert(records.every((r) => r.outcome.sentBytes === 0 && r.outcome.status === "ok"));
      assert(!JSON.stringify(records).includes('"ids"'));
      const summary = summarizeRouting(records);
      return {
        summary,
        decisions: [...shadow, ...live],
      };
    } finally {
      db.close();
    }
  } finally {
    try {
      await host?.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) console.log(JSON.stringify(await demonstrate(), null, 2));
