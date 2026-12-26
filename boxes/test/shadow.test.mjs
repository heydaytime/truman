import assert from "node:assert/strict";
import test from "node:test";
import { createTruman, LearnedRouter, OnlineRegression, RoutingObservationError } from "@truman/box/node";

const identity = { source: "desktop", operation: "compress", version: "v1" };
const signal = new AbortController().signal;
const success = { status: "ok", elapsedMs: 10, selectionMs: 0, sentBytes: 0 };

function handler(target, invoke = async (value) => value) {
  return {
    profile: { target, implementation: "js", local: true, slots: 2, cpus: 2, memoryMiB: 64, baseMs: 1 },
    invoke,
  };
}

async function task(t, policy, handlers = [handler("a"), handler("b")]) {
  const host = await createTruman({ workers: 1 });
  t.after(() => host.close());
  return host.task(handlers, { routing: { ...identity, policy }, workUnits: (value) => value });
}

test("overlapping jobs retain their own submission-time shadow predictions in completion order", async (t) => {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers(),
    ready = Promise.withResolvers();
  const events = [],
    records = [];
  let observed = 0;
  const predictor = {
    async predict(c) {
      await ready.promise;
      events.push(["score", c.workUnits, observed]);
      return c.options.map((o, i) => ({
        ms: (i ? 1 : 2) * c.workUnits,
        uncertainty: 0.5,
        probabilityFastest: i ? 0.9 : 0.1,
      }));
    },
    async observe(c, index) {
      await Promise.resolve();
      events.push(["learn", c.workUnits, index]);
      observed++;
    },
  };
  const router = new LearnedRouter({
    predictor,
    onRecord: async (r) => {
      records.push(r);
    },
  });
  const slow = handler("a", async (value) => {
    if (value === 1) {
      entered.resolve();
      await release.promise;
    }
    return value;
  });
  const runner = await task(t, router, [slow, handler("b")]);
  const first = runner.run(1);
  await entered.promise;
  await runner.run(2);
  await runner.run(3);
  release.resolve();
  await first;
  assert.deepEqual(records, []);
  ready.resolve();
  await router.flush();
  assert.deepEqual(events, [
    ["score", 1, 0],
    ["score", 2, 0],
    ["learn", 2, 0],
    ["score", 3, 1],
    ["learn", 3, 0],
    ["learn", 1, 0],
  ]);
  assert.deepEqual(
    records.map((r) => r.selection.ranking.predictions[1].ms),
    [2, 3, 1],
  );
  for (const { selection } of records) {
    assert.equal(selection.index, 0);
    assert.equal(selection.ranking.recommended, 1);
    assert.equal(selection.ranking.predictions[1].probabilityFastest, 0.9);
    assert.deepEqual(selection.ranking.probabilities, [1, 0]);
  }
});

test("a discarded proposal cannot block flush or attach to a subsequent job", async (t) => {
  const records = [];
  let available = true;
  const shadow = new LearnedRouter({
    predictor: { predict: (c) => c.options.map(() => ({ ms: c.workUnits, uncertainty: 0 })) },
    onRecord: (r) => records.push(r),
  });
  const policy = {
    choose(c, signal, token) {
      const pick = shadow.choose(c, signal, token);
      if (c.workUnits === 1) available = false;
      return pick;
    },
    observe: (...args) => shadow.observe(...args),
  };
  const a = { ...handler("a"), resources: () => ({ available }) };
  const runner = await task(t, policy, [a, handler("b")]);
  await assert.rejects(runner.run(1), /no longer eligible/);
  await shadow.flush();
  assert.deepEqual(records, []);
  available = true;
  await runner.run(2);
  await shadow.flush();
  assert.equal(records.length, 1);
  assert.equal(records[0].selection.ranking.predictions[0].ms, 2);
});

for (const mode of ["shadow", "live"]) {
  test(`${mode} skips inference for a pinned route and still learns from it`, async (t) => {
    const learned = [];
    const router = new LearnedRouter({
      mode,
      predictor: {
        predict() {
          assert.fail("Pinned jobs require no inference");
        },
        async observe(c, index) {
          learned.push(c.options[index].target);
        },
      },
    });
    const result = await (await task(t, router)).run(1, { target: "b" });
    assert.equal(result.decision.target, "b");
    assert.deepEqual(result.selection, { index: 0 });
    await router.flush();
    assert.deepEqual(learned, ["b"]);
  });

  for (const source of ["onRecord", "observe"]) {
    test(`${mode} reports asynchronous ${source} failures`, async (t) => {
      const failure = new Error("database unavailable");
      const reject = async () => {
        throw failure;
      };
      const router = new LearnedRouter({
        mode,
        predictor: {
          predict: (c) => c.options.map(() => ({ ms: 1, uncertainty: 0 })),
          observe: source === "observe" ? reject : undefined,
        },
        onRecord: source === "onRecord" ? reject : undefined,
      });
      const runner = await task(t, router);
      if (mode === "shadow") {
        await runner.run(1);
        await assert.rejects(router.flush(), (e) => e.cause === failure);
      } else {
        await assert.rejects(
          runner.run(1),
          (e) => e instanceof RoutingObservationError && e.cause === failure && e.outcome.status === "ok",
        );
      }
    });
  }
}

test("a single trained path cannot suppress a planner choice the model has never timed", async (t) => {
  const predictor = new OnlineRegression();
  const router = new LearnedRouter({ mode: "live", predictor });
  const runner = await task(t, router, [handler("a"), handler("b")]);
  const c = runner.choices(1);
  for (let i = 0; i < 8; i++) predictor.observe(c, 1, { ...success, elapsedMs: 1 });
  for (let i = 0; i < 3; i++) {
    const selection = await router.choose(c, signal);
    assert.equal(selection.index, 0);
    assert.equal(selection.ranking.reason, "calibrating");
    assert.deepEqual(selection.ranking.probabilities, [1, 0]);
    await router.observe(c, selection, { ...success, elapsedMs: 10 });
  }
  const trained = await router.choose(c, signal);
  assert.equal(trained.index, 1);
  assert.equal(trained.ranking.reason, "ranked");
});

test("a fresh route does not disable regression for learned routes", async (t) => {
  const predictor = new OnlineRegression();
  const router = new LearnedRouter({ mode: "live", predictor });
  const runner = await task(t, router, [handler("a"), handler("b"), handler("c")]);
  const c = runner.choices(1);
  const cold = await router.choose(c, signal);
  assert.equal(cold.index, 0);
  assert.equal(cold.ranking.reason, "calibrating");
  for (let i = 0; i < 5; i++) {
    predictor.observe(c, 0, { ...success, elapsedMs: 20 });
    predictor.observe(c, 1, { ...success, elapsedMs: 5 });
  }
  const trained = await router.choose(c, signal);
  assert.equal(trained.index, 1);
  assert.equal(trained.ranking.reason, "ranked");
  assert.deepEqual(
    trained.ranking.predictions.map((p) => p.samples),
    [5, 5, 0],
  );
  await router.observe(c, trained, { ...success, status: "timeout" });
  assert.equal((await router.choose(c, signal)).index, 0);
});

test("a timed-out shadow record cannot train the predictor after flush", async () => {
  const gate = Promise.withResolvers();
  let observations = 0;
  const router = new LearnedRouter({
    shadowTimeoutMs: 25,
    predictor: {
      predict: (c) => c.options.map(() => ({ ms: 1, uncertainty: 0 })),
      observe() {
        observations++;
      },
    },
    onRecord: () => gate.promise,
  });
  const c = { ...identity, options: [handler("a").profile, handler("b").profile] };
  const choice = router.choose(c, signal);
  router.observe(c, choice, success);
  await assert.rejects(router.flush(), (e) => e.cause?.name === "TimeoutError");
  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(observations, 0);
});

test("shadow learns verified probes directly without inventing a proposal", async () => {
  const updates = [];
  const router = new LearnedRouter({
    predictor: {
      predict() {
        assert.fail("Probes have no prediction");
      },
      observe(c, index) {
        updates.push(c.options[index].target);
      },
    },
  });
  const c = { ...identity, options: [handler("a").profile, handler("b").profile] };
  router.observe(c, { index: 1, probe: true }, success);
  await router.flush();
  assert.deepEqual(updates, ["b"]);
});
