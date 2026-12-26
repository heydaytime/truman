// Run at the repository root after building the SDK and signing dist.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism, cpus } from "node:os";
import { resolve } from "node:path";
import { build } from "esbuild";
import { createTruman, verifiedModule, workerHandler, wasmHandler } from "@truman/box/node";
import { routerDigest, interpreterDigest } from "../dist/digests.mjs";

const web = createRequire(new URL("../../web/package.json", import.meta.url));
const { Miniflare, convertV4MiniflareOptions } = web("miniflare");
const n = Number(process.env.BENCH_N ?? 101);
assert(Number.isSafeInteger(n) && n >= 1 && n <= 1001, "BENCH_N must be 1 to 1001");
const warmups = Math.min(n, 5);
const sizes = [1, 10, 100];
const pin = process.env.TRUMAN_RELEASE_PUBLIC_KEY ?? readFileSync("deploy/pilot.pub", "utf8").trim();
execFileSync("target/release/truman", ["verify", "--signed"], { env: { TRUMAN_RELEASE_PUBLIC_KEY: pin } });
const { digest, routerDigest: signedRouter } = JSON.parse(readFileSync("dist/triage/manifest.json"));
assert.equal(signedRouter, routerDigest);
const taskBytes = readFileSync("dist/triage/triage.wasm");
const module = await verifiedModule(taskBytes, digest);

// Know the bill and outcome before encoding each synthetic provider's event format.
function fixture(round, records) {
  const expected = { runs: records, failures: 0, tokens: 0, failedTokens: 0 };
  const block = round * sizes.length + sizes.indexOf(records);
  const lines = Array.from({ length: records }, (_, index) => {
    const id = block * 100 + index;
    const failed = id % 11 < 2;
    const status = failed
      ? ["error", "failed", "timeout", "cancelled", "incomplete"][id % 5]
      : ["ok", "success", "completed"][id % 3];
    const input = 150 + ((id * 31) % 8000),
      output = 20 + ((id * 17) % 950);
    let bill = input + output,
      usage;
    const style = id % 13;
    if (style === 0) {
      bill = 0; // No usage reported
    } else if (style === 1) {
      bill = 0;
      usage = { total_tokens: 0, input_tokens: input };
    } else if (style < 5) {
      bill += 25;
      usage = { total_tokens: bill, prompt_tokens: input, completion_tokens: output };
    } else if (style < 8) usage = { prompt_tokens: input, completion_tokens: output };
    else if (style === 8) usage = { input_tokens: null, prompt_tokens: input, output_tokens: output };
    else if (style === 9)
      usage = { input_tokens: input, output_tokens: output, prompt_tokens: 3, completion_tokens: 4 };
    else usage = { input_tokens: input, output_tokens: output };
    expected.tokens += bill;
    if (failed) {
      expected.failures++;
      expected.failedTokens += bill;
    }
    return JSON.stringify({
      run_id: "synthetic-" + id,
      status,
      usage,
      duration_ms: 30 + (id % 2000),
      operation: ["summarize", "plan", "search", "classify"][id % 4],
    });
  });
  const newline = round % 2 ? "\r\n" : "\n";
  return { input: { scan: lines.join(newline) + (round % 3 ? newline : "") }, expected };
}

// Match the status and unsigned token accounting in examples/triage/src/lib.rs.
function scan(text) {
  const counts = { runs: 0, failures: 0, tokens: 0, failedTokens: 0 };
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (!lines.length || lines.length > 100) throw Error("Invalid trace length");
  const fields = ["total_tokens", "input_tokens", "output_tokens", "prompt_tokens", "completion_tokens"];
  for (const line of lines) {
    const { status, usage: u = {} } = JSON.parse(line);
    if (!u || typeof u !== "object" || Array.isArray(u)) throw Error("Invalid usage");
    for (const field of fields) {
      const v = u[field];
      if (v != null && (!Number.isInteger(v) || v < 0 || v > 0xffffffff)) throw Error("Invalid token count");
    }
    const tokens =
      u.total_tokens ??
      (u.input_tokens ?? u.prompt_tokens ?? 0) + (u.output_tokens ?? u.completion_tokens ?? 0);
    counts.runs++;
    counts.tokens += tokens;
    if (["ok", "success", "completed"].includes(status)) continue;
    if (!["error", "failed", "timeout", "cancelled", "incomplete"].includes(status))
      throw Error("Unknown status");
    counts.failures++;
    counts.failedTokens += tokens;
  }
  return counts;
}
const code = "console.log((" + scan + ")(JSON.parse(read('input.json')).scan))";
const profile = (target) => ({ target, implementation: "wasm", local: true, memoryMiB: 64 });

// A linked function is trusted application code. It provides a baseline without guest startup.
function runner(host, handler, source, scan, inline) {
  const target = handler.profile.target;
  const linked = {
    profile: { target, implementation: "linked", memoryMiB: 64, local: true },
    async invoke(input) {
      return scan(input.scan);
    },
  };
  const tasks = new Map(
    [handler, linked, inline]
      .filter(Boolean)
      .map((h) => [h.profile.implementation, host.task([h], { policy: { localOnly: true }, ttlMs: 0 })]),
  );
  const sandbox = host.sandbox({ policy: { localOnly: true } });
  const utf8 = new TextEncoder();
  return async (implementation, input) => {
    if (implementation === "plain") return scan(input.scan);
    const pin = { target, implementation };
    const task = tasks.get(implementation);
    const result = task
      ? await task.run(input, pin)
      : await sandbox.evaluate(source, pin, new Map([["input.json", utf8.encode(JSON.stringify(input))]]));
    const decision = result.decision;
    if (!decision.local || decision.target !== target || decision.implementation !== implementation)
      throw Error("Incorrect trace placement");
    return task ? result.value : JSON.parse(result.output);
  };
}

async function workerd() {
  const contents = `
    import { Truman, Planner, wasmHandler, dynamicEngine, cloudflareEngine } from "./cloudflare.js";
    import triage from "./triage.wasm";
    import router from "./router.wasm";
    import quickjs from "./quickjs.wasm";
    let run;
    export default { async fetch(req, env) {
      if (!run) {
        const host = new Truman(new Planner(router), [cloudflareEngine(quickjs), dynamicEngine(env.LOADER)]);
        run = (${runner})(host, wasmHandler(${JSON.stringify(profile("cloudflare"))}, triage), ${JSON.stringify(code)}, ${scan});
      }
      const result = await run(new URL(req.url).pathname.slice(1), await req.json());
      return Response.json(result);
    } };
  `;
  const bundle = await build({
    stdin: { contents, resolveDir: resolve("boxes/dist") },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2023",
    external: ["./triage.wasm", "./router.wasm", "./quickjs.wasm"],
  });
  return new Miniflare(
    convertV4MiniflareOptions({
      host: "127.0.0.1",
      port: 0,
      workers: [
        {
          compatibilityDate: "2026-09-01",
          workerLoaders: { LOADER: {} },
          modules: [
            { type: "ESModule", path: "entry.js", contents: bundle.outputFiles[0].text },
            { type: "CompiledWasm", path: "triage.wasm", contents: taskBytes },
            ...["quickjs.wasm", "router.wasm"].map((path) => ({
              type: "CompiledWasm",
              path,
              contents: readFileSync("boxes/dist/" + path),
            })),
          ],
        },
      ],
    }),
  );
}

function stats(values) {
  const xs = values.toSorted((a, b) => a - b);
  assert(xs.length === n && xs.every((x) => x > 0 && Number.isFinite(x)));
  return {
    median: (xs[Math.floor(n / 2)] + xs[Math.floor((n - 1) / 2)]) / 2,
    p95: xs[Math.ceil(0.95 * n) - 1],
    mean: xs.reduce((sum, x) => sum + x, 0) / n,
  };
}

async function measure() {
  const options = { workers: 1, idleMs: 120_000 };
  const node = await createTruman(options);
  let mf;
  try {
    const local = runner(
      node,
      workerHandler(profile("device"), module, options),
      code,
      scan,
      wasmHandler({ ...profile("device"), implementation: "inline" }, module),
    );
    mf = await workerd();
    await mf.ready;
    const engines = [
      "node-plain",
      "node-linked",
      "node-inline",
      "node-wasm",
      "node-quickjs",
      "workerd-plain",
      "workerd-linked",
      "workerd-wasm",
      "workerd-quickjs",
      "workerd-v8",
    ];
    const rows = sizes.map((records) => ({
      records,
      inputBytes: [],
      ms: Object.fromEntries(engines.map((k) => [k, []])),
    }));
    for (let round = 0; round < n + warmups; round++) {
      for (let j = 0; j < rows.length; j++) {
        const position = (j + round) % rows.length;
        const row = rows[position];
        const { input, expected } = fixture(round, row.records);
        const body = JSON.stringify(input);
        if (round >= warmups) row.inputBytes.push(Buffer.byteLength(body));
        for (let k = 0; k < engines.length; k++) {
          const name = engines[(round + position + k) % engines.length];
          const [host, implementation] = name.split("-");
          const start = performance.now();
          let counts;
          if (host === "node") counts = await local(implementation, input);
          else {
            const res = await mf.dispatchFetch("http://localhost/" + implementation, {
              method: "POST",
              body,
            });
            if (!res.ok) throw Error((await res.text()).slice(0, 500));
            counts = await res.json();
          }
          const elapsed = performance.now() - start;
          assert.deepEqual(
            counts,
            expected,
            name + " trace mismatch at round " + round + ", size " + row.records,
          );
          if (round >= warmups) row.ms[name].push(elapsed);
        }
      }
    }
    return rows.map((row) => ({
      records: row.records,
      inputBytes: stats(row.inputBytes),
      ms: Object.fromEntries(engines.map((name) => [name, stats(row.ms[name])])),
    }));
  } finally {
    await Promise.all([node.close(), mf?.dispose()]);
  }
}

const report = {
  n,
  warmups,
  digest,
  routerDigest,
  interpreterDigest,
  environment: {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    workerd: web("workerd/package.json").version,
    cpu: cpus()[0]?.model,
    availableCpus: availableParallelism(),
  },
  method: [
    "Synthetic JSONL Task::Scan blocks. Disjoint IDs per block and identical input across engines. Expected counts come from generator outcomes and bills. Every result is checked, including warmups.",
    "Sequential warmed hosts. Rotate sizes and paths. Plain is the trusted scan function called directly. Linked is that same trusted JavaScript registered with Task. Both share the host V8 realm and lack guest limits. Inline is a fresh in-thread Rust Wasm instance. Node wasm uses a worker thread. Local workerd uses in-thread Rust Wasm. All QuickJS and Dynamic Worker guests are fresh.",
    "All except plain include one pinned planner call, input marshalling, execution and parsed counts. Workerd also includes a Miniflare dispatch with a pre-encoded request and response decoding. Compare within each host. Build, signature verification, generation and correctness checks are excluded.",
  ],
  rows: await measure(),
};
process.stdout.write(JSON.stringify(report, null, 2) + "\n");
