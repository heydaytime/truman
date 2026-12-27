// Fit one linear latency profile for each hosted engine from the private batch experiment.
// Input is the recorded hosted batch report. Only the four measured, numeric loop lengths enter the fit.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const { rows } = JSON.parse(await readFile(process.argv[2] ?? "eval/stack/edge.json", "utf8"));
const loops = rows.filter(({ name }) => /^[1-9][0-9]*$/.test(name));
assert(loops.length >= 2);

function fit(engine) {
  const points = loops.map(({ name, count, batchMs }) => ({
    x: Number(name),
    y: (batchMs[engine].median - batchMs.control.median) / count,
  }));
  const mean = (fn) => points.reduce((sum, p) => sum + fn(p), 0) / points.length;
  const xMean = mean((p) => p.x);
  const yMean = mean((p) => p.y);
  const msPerUnit = mean((p) => (p.x - xMean) * (p.y - yMean)) / mean((p) => (p.x - xMean) ** 2);
  const baseMs = yMean - msPerUnit * xMean;
  assert(Number.isFinite(baseMs) && baseMs >= 0 && Number.isFinite(msPerUnit) && msPerUnit >= 0);
  return { baseMs: +baseMs.toFixed(2), msPerUnit: +msPerUnit.toPrecision(3) };
}
console.log(JSON.stringify({ quickjs: fit("quickjs"), v8: fit("v8") }, null, 2));
