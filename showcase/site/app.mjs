import { createTruman } from "./web/index.mjs";
import { sample, sampleBody } from "./sample.mjs";
import manifest from "./release.mjs";

const $ = (id) => document.getElementById(id);
const num = (value) => value.toLocaleString("en-US");
const rate = ([runs, failed]) => ((100 * failed) / runs).toFixed(1) + "%";
const time = (value) => value.toFixed(1) + " ms";
const common = { assets: "/triage/", trustedManifest: manifest };
let file, graph;
const width = Math.min(4, Math.max(1, Math.floor((navigator.hardwareConcurrency || 2) / 2)));
const raw = await createTruman({
  ...common,
  localWorkers: width,
  adaptive: { enabled: false },
  policy: { allowed: ["device"] },
}).catch((err) => {
  $("error").textContent = "Unable to load trusted modules. " + err.message;
});
const example =
  raw &&
  (await createTruman({
    ...common,
    policy: { allowed: ["device", "cloudflare"], maxRemoteBytes: 1024 },
    remotes: [{ name: "cloudflare", url: location.origin, token: () => "public-sample", baseMs: 40 }],
  }).catch((err) => {
    $("error").textContent = err.message;
  }));

// Only the device-only client receives event text. Keep at most one batch per worker.
async function scan(blob) {
  if (blob.size > 32 * 1024 * 1024) throw Error("This file exceeds 32 MiB.");
  const windows = [];
  let runs = 0,
    failed = 0,
    tokens = 0,
    lines = [],
    partial = "",
    events = 0;
  const group = [];
  const drain = async () => {
    const results = await Promise.allSettled(group.map((scan) => raw.run({ scan }, "device")));
    group.length = 0;
    for (const result of results) {
      if (result.status === "rejected")
        throw Error("Block beginning at event " + num(runs + 1) + " — " + result.reason.message);
      const { value } = result.value;
      windows.push([value.runs, value.failures]);
      runs += value.runs;
      failed += value.failures;
      tokens += value.failedTokens;
    }
  };
  function append(line) {
    if (++events > 100000) throw Error("This file exceeds 100,000 events.");
    if (!line.trim()) throw Error("Blank line at event " + num(events));
    lines.push(line);
    if (lines.length === 100) {
      group.push(lines.join("\n"));
      lines = [];
    }
  }
  const stream = blob.stream().pipeThrough(new TextDecoderStream("utf-8", { fatal: true }));
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const split = (partial + value).split("\n");
      partial = split.pop();
      if (partial.length > 1048576) throw Error("One event exceeds the task limit.");
      for (const line of split) {
        append(line);
        if (group.length === width) await drain();
      }
    }
    if (partial) append(partial);
    if (lines.length) group.push(lines.join("\n"));
    if (group.length) await drain();
    if (!runs) throw Error("The file has no events.");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return { windows, runs, failed, tokens };
}

function chart({ windows, shift, runs }) {
  const wrap = $("chart"),
    w = wrap.clientWidth,
    h = wrap.clientHeight;
  const left = 39,
    base = h - 24,
    plot = w - left - 1,
    height = base - 24;
  const points = windows.map(([n, f]) => (100 * f) / n);
  const max = Math.ceil(Math.max(10, ...points) / 10) * 10;
  const y = (v) => base - (height * v) / max;
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const add = (tag, attrs, text) => {
    const el = document.createElementNS(ns, tag);
    for (const [key, val] of Object.entries(attrs)) el.setAttribute(key, val);
    if (text !== undefined) el.textContent = text;
    svg.append(el);
  };
  for (const v of [0, max / 2, max]) {
    add("line", { x1: left, x2: w, y1: y(v), y2: y(v), stroke: "#dee4df" });
    add("text", { x: left - 7, y: y(v) + 4, "text-anchor": "end" }, v + "%");
  }
  const dx = plot / points.length;
  points.forEach((v, i) => {
    const after = shift && i * 100 >= shift.after;
    const width = dx < 2 ? dx : Math.min(28, dx * 0.78);
    add("rect", {
      x: left + dx * (i + 0.5) - width / 2,
      y: y(v),
      width,
      height: base - y(v),
      rx: Math.min(width / 5, 2),
      fill: after ? "#cf5629" : "#1b886f",
    });
  });
  add("text", { x: left, y: h - 3 }, "Run 1");
  add("text", { x: w - 1, y: h - 3, "text-anchor": "end" }, num(runs));
  if (shift) {
    const x = left + (dx * shift.after) / 100;
    add("line", { x1: x, x2: x, y1: 18, y2: base, stroke: "#983f22", "stroke-dasharray": "3 3" });
    const anchor = x > w * 0.62 ? "end" : "start";
    add("text", { x, y: 12, "text-anchor": anchor, fill: "#993c1b" }, "After " + num(shift.after));
  }
  wrap.replaceChildren(svg);
  wrap.setAttribute("aria-label", points.map((v) => v.toFixed(1) + "%").join(", "));
}
new ResizeObserver(() => {
  if (graph) chart(graph);
}).observe($("chart"));

async function run() {
  if (!raw || !example) return;
  const placement = file ? "device" : $("placement").value;
  for (const id of ["file", "restore", "placement", "run"]) $(id).disabled = true;
  $("run").textContent = "Running…";
  $("error").textContent = "";
  $("name").textContent = file ? "Local file · private" : "Support agent · sample";
  $("restore").hidden = !file;
  $("meta").textContent = "Reading…";
  $("wire").open = false;
  graph = null;
  $("chart").replaceChildren();
  for (const id of [
    "finding",
    "detail",
    "count",
    "failed",
    "tokens",
    "bytes",
    "body",
    "scan",
    "elapsed",
    "where",
    "why",
  ])
    $(id).textContent = "—";
  $("state").textContent = "Reading";
  try {
    const blob = file || sample();
    $("meta").textContent = num(blob.size) + " bytes · JSONL";
    const start = performance.now();
    const summary = await scan(blob);
    $("scan").textContent = time(performance.now() - start);
    const { windows, runs, failed, tokens } = summary;
    const data = { windows };
    const body = JSON.stringify(data);
    if (!file && body !== sampleBody) throw Error("Unexpected example counts. No data sent.");
    $("state").textContent = "Analyzing";
    const begin = performance.now();
    const {
      decision,
      value: { shift },
    } = await (file ? raw : example).run(data, placement);
    const ms = performance.now() - begin;
    const local = decision.target === "device";
    $("elapsed").textContent = time(ms);
    $("where").textContent = local ? "This device" : "Cloudflare Worker";
    $("state").textContent = local ? "Local" : "Hybrid";
    $("bytes").textContent = local ? "0 B" : num(new TextEncoder().encode(body).byteLength) + " B";
    $("why").textContent = file
      ? "Local files have no remote destination."
      : local
        ? placement === "device"
          ? "Pinned to this device."
          : "Within the local time budget. No upload needed."
        : "Only run and failure counts went to Cloudflare. Headers excluded.";
    $("body").textContent = local ? "No task request was sent." : body;
    $("finding").textContent = shift
      ? "Failure rate rose from " + rate(shift.before) + " to " + rate(shift.since)
      : runs < 400
        ? "Too few runs to compare"
        : "No qualifying increase";
    $("detail").textContent = shift
      ? "The strongest change follows run " +
        num(shift.after) +
        ". " +
        num(shift.since[1]) +
        " of the next " +
        num(shift.since[0]) +
        " runs failed."
      : runs < 400
        ? "The comparison needs at least 400 runs."
        : "No split met the five percentage point threshold.";
    $("count").textContent = num(runs);
    $("failed").textContent = num(failed);
    $("tokens").textContent = num(tokens);
    graph = { windows, runs, shift };
    chart(graph);
  } catch (err) {
    $("state").textContent = "Failed";
    $("finding").textContent = "Analysis stopped";
    $("error").textContent = err.message;
  } finally {
    for (const id of ["file", "restore", "run"]) $(id).disabled = false;
    $("placement").disabled = !!file;
    $("run").textContent = "Run analysis ↗";
  }
}
$("run").onclick = run;
$("file").onchange = () => {
  const selected = $("file").files[0];
  if (!selected) return;
  file = selected;
  $("file").value = "";
  $("placement").value = "device";
  run();
};
$("restore").onclick = () => {
  file = null;
  $("placement").value = "auto";
  run();
};
$("save").onclick = async () => {
  try {
    $("save").disabled = true;
    const registration = await navigator.serviceWorker.register("/offline.js");
    const worker = registration.installing;
    if (worker && !registration.active)
      await new Promise((resolve, reject) => {
        const check = () => {
          if (worker.state === "activated") resolve();
          if (worker.state === "redundant") reject(Error("Could not cache the app."));
        };
        worker.onstatechange = check;
        check();
      });
    await navigator.serviceWorker.ready;
    $("save").textContent = "Saved for offline use";
  } catch (error) {
    $("error").textContent = error.message;
    $("save").disabled = false;
  }
};
if (navigator.serviceWorker?.controller) $("save").textContent = "Saved for offline use";
await run();
