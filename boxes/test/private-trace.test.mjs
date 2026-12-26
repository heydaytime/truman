import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { browserSession } from "./platforms.mjs";

const web = createRequire(new URL("../../web/package.json", import.meta.url));
const { unstable_dev } = web("wrangler");
const path = (name) => fileURLToPath(new URL("../../" + name, import.meta.url));

test("an offline browser box can later offload only host-computed failure counts", async (t) => {
  const { digest } = JSON.parse(await readFile(path("dist/triage/manifest.json"), "utf8"));
  const body = JSON.stringify({
    windows: [
      [100, 0],
      [100, 0],
      [100, 10],
      [100, 10],
    ],
  });

  const live = process.env.TRUMAN_TEST_CLOUDFLARE === "1";
  const upstream = live ? process.env.TRUMAN_TOKEN : randomUUID();
  assert.ok(upstream, "The hosted smoke test requires the private test credential");
  delete process.env.TRUMAN_TOKEN;
  let origin = "https://truman-invoices.belose-mihir.workers.dev";
  if (!live) {
    const worker = await unstable_dev(path("cloudflare/index.mjs"), {
      config: path("cloudflare/wrangler.jsonc"),
      ip: "127.0.0.1",
      port: 0,
      local: true,
      persist: false,
      logLevel: "error",
      vars: { TRUMAN_TOKEN: upstream },
      experimental: {
        disableExperimentalWarning: true,
        disableDevRegistry: true,
        forceLocal: true,
        watch: false,
      },
    });
    t.after(() => worker.stop());
    origin = "http://127.0.0.1:" + worker.port;
  }
  const { page, browser, unexpected } = await browserSession();
  t.after(() => browser.close());

  // The synthetic same-origin app backend holds the upstream token. Chromium never receives it.
  const requests = [];
  await page.route("https://truman.invalid/v1/run/*", async (route) => {
    const req = route.request();
    requests.push({ url: req.url(), auth: req.headers().authorization, body: req.postData() });
    if (
      req.headers().authorization !== "Bearer test-customer" ||
      req.url() !== "https://truman.invalid/v1/run/" + digest
    )
      return route.fulfill({ status: 401 });
    if (req.postData() !== body) return route.fulfill({ status: 403 });
    const result = await fetch(origin + "/v1/run/" + digest, {
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      method: "POST",
      headers: { authorization: "Bearer " + upstream },
      body: req.postData(),
    });
    await route.fulfill({
      status: result.status,
      contentType: "application/json",
      body: await result.text(),
    });
  });
  await page.evaluate(async () => {
    const { createTruman, verifiedModule, browserWorkspace, taskTool, agentTool, remoteHandler } =
      await import("/browser.js");
    const { digest } = await (await fetch("/triage.json")).json();
    const wasm = await verifiedModule(
      new Uint8Array(await (await fetch("/triage.wasm")).arrayBuffer()),
      digest,
    );
    const host = await createTruman({ idleMs: 0 });
    const workspace = await browserWorkspace("trace-test");
    const local = host.workerHandler(
      { target: "device", implementation: "wasm", local: true, memoryMiB: 64, slots: 2, baseMs: 1 },
      wasm,
      { idleMs: 0 },
    );
    const scan = host.task([local], { policy: { localOnly: true } });
    const records = Array.from({ length: 400 }, (_, i) =>
      JSON.stringify({
        status: i >= 200 && i % 10 === 0 ? "failed" : "ok",
        usage: { input_tokens: 500 },
        prompt: "private customer prompt " + i,
      }),
    );
    await workspace.write("private.jsonl", records.join("\n"));
    globalThis.prepare = async () => {
      const lines = (await workspace.readText("private.jsonl")).split("\n");
      const blocks = Array.from({ length: 4 }, (_, i) => ({
        scan: lines.slice(i * 100, (i + 1) * 100).join("\n"),
      }));
      const result = await scan.batch(blocks, 2);
      const windows = result.value.map(({ runs, failures }) => [runs, failures]);
      let grants = 0,
        free = true;
      const service = remoteHandler(
        {
          local: false,
          target: "cloudflare",
          implementation: "wasm",
          memoryMiB: 64,
          baseMs: 20,
        },
        {
          origin: location.origin,
          digest,
          token: () => {
            grants++;
            return "test-customer";
          },
        },
      );
      const trend = host.task(
        [
          { ...local, resources: () => ({ ...local.resources(), available: free }) },
          { ...service, resources: () => ({ available: navigator.onLine }) },
        ],
        { policy: { maxRemoteBytes: 128 } },
      );
      const tool = taskTool(trend, "Check for a change in the failure rate", (input) => {
        if (input !== null) throw Error("No arguments allowed");
        return { windows };
      });
      const box = host.box({ workspace, tools: { trend: tool } });
      const agent = agentTool(box);
      globalThis.stats = () => ({ grants, history: box.history() });
      globalThis.run = async (available, code) => {
        free = available;
        return (await agent.execute({ code })).output;
      };
      globalThis.finish = async () => {
        await box.destroy();
        await host.close();
      };
      return { sentBytes: result.sentBytes, lanes: result.decision.parallelism };
    };
  });
  await page.context().setOffline(true);
  assert.deepEqual(await page.evaluate(() => prepare()), { sentBytes: 0, lanes: 2 });
  const code = 'const x=await call("trend");write("shift",String(x.shift.after));console.log(read("shift"))';
  assert.equal(await page.evaluate((c) => run(true, c), code), "200");
  await assert.rejects(page.evaluate((c) => run(false, c), code));
  assert.deepEqual(requests, []);
  assert.equal((await page.evaluate(() => stats())).grants, 0);
  await page.context().setOffline(false);
  await assert.rejects(page.evaluate(() => run(false, 'await call("trend",read("private.jsonl"))')));
  assert.deepEqual(requests, []);
  assert.equal(await page.evaluate((c) => run(false, c), code), "200");
  const report = await page.evaluate(() => stats());
  assert.deepEqual(requests, [
    { url: "https://truman.invalid/v1/run/" + digest, auth: "Bearer test-customer", body },
  ]);
  assert.equal(report.grants, 1);
  assert.equal(report.history[0].calls[0].task.target, "device");
  assert.equal(report.history.at(-1).calls[0].task.target, "cloudflare");
  assert.equal(report.history.at(-1).calls[0].task.sentBytes, Buffer.byteLength(body));
  assert.doesNotMatch(JSON.stringify(report), /private customer prompt|test-customer/);
  assert.deepEqual(unexpected, []);
  await page.evaluate(() => finish());
});
