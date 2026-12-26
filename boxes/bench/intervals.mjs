// Replay the actual JS interval tracker. Offline scoring has no access to an execution handler.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { CompactPredictor, LearnedRouter } from "@truman/box/node";

function empty() {
  return { hits: 0, logRadius: 0, score: 0 };
}

function accumulate(totals, prediction, elapsed) {
  const { ms, uncertainty } = prediction;
  const radius = Math.log1p(uncertainty / ms);
  const error = Math.abs(Math.log(elapsed / ms));
  totals.hits += Number(error <= radius);
  totals.logRadius += radius;
  // Central 80% interval score in log milliseconds. Widening a range incurs a penalty.
  totals.score += 2 * radius + 10 * Math.max(0, error - radius);
}

export async function intervals({ input, model }) {
  const weights = JSON.parse(await readFile(model, "utf8"));
  const predictor = new CompactPredictor(weights);
  const file = await readFile(input);
  const text = (input.endsWith(".gz") ? gunzipSync(file) : file).toString();
  const sessions = new Set();
  const signal = new AbortController().signal;
  const fixed = empty(),
    adjusted = empty();
  let session,
    router,
    remaining = 0,
    successes = 0,
    failures = 0,
    single = 0;
  for (const line of text.trimEnd().split("\n")) {
    const row = JSON.parse(line);
    if (session !== row.session) {
      assert.equal(remaining, 0, "Incomplete session");
      session = row.session;
      assert(!sessions.has(session), "Repeated session");
      sessions.add(session);
      remaining = row.sessionRows;
      router = new LearnedRouter({ mode: "live", predictor, adaptiveIntervals: true, cooldownMs: 0 });
    }
    assert.equal(row.seq, row.sessionRows - remaining--);
    if (row.phase === "calibration") continue;
    const context = row.context;
    if (context.options.length === 1) {
      single++;
      continue;
    }
    const selection = await router.choose(context, signal);
    const { index, ranking } = selection;
    const route = context.options[index];
    const raw = predictor.predict(context)[index];
    assert.equal(raw.ms, ranking.predictions[index].ms);
    const outcomes = row.measurements.filter(
      (m) =>
        m.target === route.target &&
        m.implementation === route.implementation &&
        m.parallelism === route.parallelism,
    );
    assert.equal(outcomes.length, 1);
    const [result] = outcomes;
    if (result.status === "ok") {
      successes++;
      accumulate(fixed, raw, result.elapsedMs);
      accumulate(adjusted, ranking.predictions[index], result.elapsedMs);
    } else failures++;
    await router.observe(context, selection, { ...result, selectionMs: 0 });
  }
  assert.equal(remaining, 0, "Incomplete session");
  assert(successes > 0);
  const summarize = (s) => ({
    coverage: s.hits / successes,
    meanLogRadius: s.logRadius / successes,
    meanIntervalScore: s.score / successes,
  });
  return {
    sessions: sessions.size,
    successes,
    failures,
    single,
    fixed: summarize(fixed),
    adjusted: summarize(adjusted),
  };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { input: { type: "string" }, model: { type: "string" } } });
  console.log(JSON.stringify(await intervals(values)));
}
