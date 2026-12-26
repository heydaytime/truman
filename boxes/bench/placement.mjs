// From the repository root: BENCH_N=101 node boxes/bench/placement.mjs --out target/routes.jsonl
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { availableParallelism, cpus, loadavg } from "node:os";
import { createInterface } from "node:readline";
import { createTruman, verifiedModule, workerHandler, remoteHandler } from "@truman/box/node";
import { cli, measure, settings } from "./measure.mjs";

function units({ points }) {
  const m = points.length - 1;
  return m * m * 2 ** m;
}

// Points on two rows. A tour following the upper row out and the lower row back
// attains the bounding rectangle's lower bound, even in a chosen-only trial.
export function itinerary({ count = 1, stops }, round, seed) {
  const items = Array.from({ length: count }, (_, i) => {
    const id = 100000 + round * 16 + i;
    const width = 100 + ((seed + id) % 37);
    const height = 20 + ((seed + id) % 80);
    return {
      points: Array.from({ length: stops }, (_, j) => ({
        x: id + j * width,
        y: j === 0 || j === stops - 1 ? 0 : (j + id + seed) % 2 ? height : -height,
      })),
    };
  });
  function verify(results) {
    assert.equal(results.length, count);
    for (const [i, { order, distance }] of results.entries()) {
      const { points } = items[i];
      assert.equal(order.length, stops + 1);
      assert.equal(order[0], 0);
      assert.equal(order.at(-1), 0);
      assert.equal(new Set(order.slice(1)).size, stops);
      let sum = 0;
      for (let j = 1; j < order.length; j++) {
        const a = points[order[j]],
          b = points[order[j - 1]];
        sum += Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
      }
      const ys = points.map((p) => p.y);
      const optimum = 2 * (points.at(-1).x - points[0].x + Math.max(...ys) - Math.min(...ys));
      assert.equal(sum, distance);
      assert.equal(distance, optimum);
    }
  }
  return { items, verify };
}

export async function startPlacementServer() {
  const key = randomBytes(32).toString("hex");
  const pin = process.env.TRUMAN_RELEASE_PUBLIC_KEY ?? (await readFile("deploy/pilot.pub", "utf8")).trim();
  const proc = spawn(process.env.TRUMAN_HOST_BIN ?? "target/release/truman-host", ["dist", "127.0.0.1:0"], {
    env: { TRUMAN_RELEASE_PUBLIC_KEY: pin, TRUMAN_TOKEN: key },
    stdio: ["ignore", "ignore", "pipe"],
  });
  await once(proc, "spawn");
  const stopped = once(proc, "close");
  const timer = setTimeout(() => proc.kill(), 30000);
  try {
    for await (const line of createInterface({ input: proc.stderr })) {
      const url = line.match(/listening on (http:\/\/127\.0\.0\.1:[0-9]+)/);
      if (url)
        return {
          key,
          url: url[1],
          async close() {
            if (proc.exitCode === null) proc.kill();
            await stopped;
          },
        };
      console.error(line);
    }
    await stopped;
    throw Error("Truman host could not start");
  } finally {
    clearTimeout(timer);
  }
}

export async function runPlacement(options = {}) {
  const config = settings(options, 101);
  const { batch, relay, cloudflare } = config;
  assert(!(batch && cloudflare), "The batch sweep uses only the dedicated test host");
  const { digest } = JSON.parse(await readFile("dist/itinerary/manifest.json"));
  const mod = await verifiedModule(await readFile("dist/itinerary/itinerary.wasm"), digest);
  const runtime = await createTruman();
  const startLoad = loadavg();
  let server;
  try {
    if (!relay && !config.service) server = await startPlacementServer();
    const endpoint = config.service ?? server;
    const key = relay ? process.env.TRUMAN_BENCH_KEY : endpoint.key;
    const workers = batch ? Math.min(4, availableParallelism()) : 1;
    const slots = batch ? (relay ? 8 : Math.min(8, availableParallelism())) : 1;
    const handlers = [
      workerHandler(
        { local: true, target: "device", implementation: "wasm", memoryMiB: Math.max(64, 32 * workers) },
        mod,
        { workers, idleMs: 120000 },
      ),
      remoteHandler(
        {
          local: false,
          target: relay ? "home" : "loopback",
          implementation: "wasmtime",
          memoryMiB: Math.max(64, 32 * slots),
          slots,
          cpus: slots,
          maxParallelism: slots,
          requiredMemoryMiB: 32,
        },
        { digest, origin: relay ?? endpoint.url, token: () => key },
      ),
    ];
    if (cloudflare) {
      const cloud = "https://truman-invoices.belose-mihir.workers.dev";
      assert(process.env.TRUMAN_TOKEN, "A private Truman test token is required");
      const live = await fetch(cloud + "/health", { signal: AbortSignal.timeout(10000), redirect: "error" });
      assert.equal(live.status, 200);
      assert.equal((await live.json()).tasks.itinerary, digest);
      handlers.push(
        remoteHandler(
          { local: false, target: "cloudflare", implementation: "wasm", memoryMiB: 64 },
          { digest, origin: cloud, token: () => process.env.TRUMAN_TOKEN },
        ),
      );
    }
    const operation = {
      name: "itinerary",
      version: digest,
      handlers,
      workUnits: units,
      fixture: itinerary,
      maxRemoteBytes: batch ? 16384 : 4096,
      endpoints: [{ stops: 6 }, { stops: 16 }],
      warmup: batch ? { count: 16, stops: 8 } : undefined,
      cases: batch
        ? (config.unseen ? [3, 9] : [4, 16]).flatMap((count) =>
            (config.unseen ? [10, 15] : [8, 16]).map((stops) => ({ count, stops })),
          )
        : (config.unseen ? [5, 7, 9, 10, 12] : [8, 11, 13, 14, 15, 16]).map((stops) => ({ stops })),
    };
    if (config.experiment) return await config.experiment(runtime, [operation], config);
    const { summary, rows } = await measure(runtime, [operation], config);
    Object.assign(summary, {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu: cpus()[0].model,
      parallelism: availableParallelism(),
      startLoad,
      endLoad: loadavg(),
      digest,
      profiles: summary.profiles.itinerary,
      methodology:
        "Known-optimum rectangle tours. Per-target 6/16-stop calibration, held-out inputs. " +
        "Each target and mode rotates independently of case order. Timings include scheduling. " +
        "Successful calls only in latency summaries. Failed calls retained in traces and counts. " +
        (relay ? "Loopback SSH relay." : "Same-host Wasmtime.") +
        (cloudflare ? " Includes direct Cloudflare over HTTPS." : ""),
    });
    return { summary, rows };
  } finally {
    await Promise.all([server?.close(), runtime.close()]);
  }
}

if (import.meta.main) await cli(runPlacement, ["cloudflare", "batch", "unseen"]);
