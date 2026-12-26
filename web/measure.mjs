// Run the playground first. All inputs are generated in the browser.
import { chromium } from "playwright";
import { writeFile } from "node:fs/promises";

const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
});
try {
  const page = await browser.newPage();
  await page.goto("http://127.0.0.1:8790");
  await page.waitForSelector("#history tr");
  const results = await page.evaluate(async () => {
    const { clientFor, batch, trip } = await import("/tasks.mjs");
    const { cloud } = await (await fetch("/settings")).json();
    const encoder = new TextEncoder(),
      decoder = new TextDecoder();
    const rows = [],
      raw = [];
    const now = () => performance.now();
    function record(caseName, mode, samples) {
      const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
      const median = (key) =>
        samples.map((s) => s[key]).sort((a, b) => a - b)[Math.floor(samples.length / 2)];
      rows.push({
        caseName,
        mode,
        n: samples.length,
        median: +median("ms").toFixed(2),
        p95: +sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(2),
        sentBytes: median("bytes"),
        remoteCalls: samples.reduce((a, s) => a + s.remote, 0),
      });
      raw.push({ caseName, mode, samples });
    }

    // Same worker, module, serialization and session reuse as the playground.
    // Bypass the policy engine and dispatch directly to a dedicated worker.
    async function directWorker(name) {
      const module = await WebAssembly.compileStreaming(fetch(`/dist/${name}/${name}.wasm`));
      const worker = new Worker("/web/worker.mjs", { type: "module" });
      const pending = new Map();
      let id = 0;
      worker.onmessage = ({ data }) => {
        const { resolve, reject } = pending.get(data.id);
        pending.delete(data.id);
        if (data.error) reject(new Error(data.error));
        else resolve(data.output);
      };
      function call(message, transfers) {
        return new Promise((resolve, reject) => {
          pending.set(++id, { resolve, reject });
          worker.postMessage({ id, ...message }, transfers);
        });
      }
      await call({ module, reuseInstance: true }, []);
      return {
        async run(value) {
          const input = encoder.encode(JSON.stringify(value));
          const output = await call({ input }, [input.buffer]);
          return { value: JSON.parse(decoder.decode(output)).ok, decision: { target: "device" } };
        },
        close() {
          worker.terminate();
        },
      };
    }

    for (const task of ["invoices", "itinerary"]) {
      const direct = await directWorker(task);
      const client = await clientFor(task, { cloud });
      const fixed = await clientFor(task, { cloud, adaptive: false });
      const sizes = task === "invoices" ? [100, 2000, 10000] : [8, 14, 16];
      for (const count of sizes) {
        const input = task === "invoices" ? batch(count) : trip(count);
        const bytes = encoder.encode(JSON.stringify(input)).length;
        const reference = (await direct.run(input)).value;
        if (task === "invoices") {
          if (
            reference.duplicates.length !== count / 10 ||
            reference.totalDuplicateCents !== count * 125 ||
            !reference.duplicates.every(
              ({ original, duplicate }, i) =>
                original === String(i) && duplicate === String(count * 0.9 + i),
            )
          )
            throw Error("invoice mismatch");
        } else {
          const { order, distance } = reference;
          let total = 0;
          for (let i = 1; i < order.length; i++) {
            const a = input.points[order[i - 1]],
              b = input.points[order[i]];
            total += Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
          }
          if (
            total !== distance ||
            order.length !== count + 1 ||
            order[0] !== 0 ||
            order.at(-1) !== 0 ||
            new Set(order).size !== count
          )
            throw Error("route mismatch");
        }
        const expected = JSON.stringify(reference);
        for (const width of count === sizes.at(-1) ? [1, 6] : [1]) {
          const samples = { direct: [], device: [], static: [], auto: [], home: [] };
          const pool =
            width === 1
              ? []
              : await Promise.all(Array.from({ length: width }, () => directWorker(task)));
          const parallel = width === 1 ? null : await clientFor(task, { cloud, localWorkers: width });
          if (pool.length) {
            samples.pool = [];
            samples.parallel = [];
          }
          if (cloud && width === 1) samples.cloudflare = [];
          const modes = Object.keys(samples);
          for (let round = 0; round < 23; round++) {
            modes.push(modes.shift());
            for (const mode of modes) {
              const sdk =
                mode === "direct"
                  ? direct
                  : mode === "static"
                    ? fixed
                    : mode === "parallel"
                      ? parallel
                      : client;
              const start = now();
              const data = await Promise.all(
                Array.from({ length: width }, (_, idx) =>
                  (mode === "pool" ? pool[idx] : sdk).run(
                    input,
                    ["static", "parallel"].includes(mode) ? "auto" : mode,
                  ),
                ),
              );
              const ms = now() - start;
              let remote = 0;
              for (const { value, decision } of data) {
                if (JSON.stringify(value) !== expected)
                  throw Error("result mismatch: " + task + " " + mode);
                if (decision.target !== "device") remote++;
              }
              if (round >= 2) samples[mode].push({ ms, remote, bytes: remote * bytes });
            }
          }
          parallel?.close();
          for (const worker of pool) worker.close();
          for (const [mode, times] of Object.entries(samples))
            record(task + " " + count + " × " + width, mode, times);
        }
      }
      for (const sdk of [direct, client, fixed]) sdk.close();
    }
    return { rows, raw };
  });
  console.table(results.rows);
  if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(results, null, 2) + "\n");
} finally {
  await browser.close();
}
