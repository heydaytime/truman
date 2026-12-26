import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { chromium } from "playwright";
import { unstable_dev } from "wrangler";

const manifest = JSON.parse(await readFile(new URL("../../dist/manifest.json", import.meta.url)));
const input = {
  invoices: [
    { id: "a", vendor: "Acme", number: "42", cents: 100 },
    { id: "b", vendor: "acme", number: "42", cents: 100 },
  ],
};
const expected = { duplicates: [{ original: "a", duplicate: "b" }], totalDuplicateCents: 100 };

test("browser, Wasm router and Cloudflare Worker agree", async t => {
  const token = randomUUID();
  const worker = await unstable_dev("../cloudflare/index.mjs", {
    config: "../cloudflare/wrangler.jsonc",
    ip: "127.0.0.1", port: 0, local: true, persist: false, logLevel: "error",
    vars: { TRUMAN_TOKEN: token },
    experimental: { disableExperimentalWarning: true, disableDevRegistry: true, forceLocal: true, watch: false },
  });
  t.after(() => worker.stop());
  const url = `http://127.0.0.1:${worker.port}`;
  const run = `/v1/run/${manifest.digest}`;
  const request = (path, secret, body) => fetch(url + path, {
    method: "POST", headers: { authorization: `Bearer ${secret}` }, body,
  });
  await t.test("authentication, digest and input size are enforced", async () => {
    assert.deepEqual(await (await fetch(url + "/health")).json(), { digest: manifest.digest });
    assert.equal((await request(run, randomUUID(), "{}")).status, 401);
    assert.equal((await request(run + "x", token, "{}")).status, 404);
    assert.equal((await request(run, token, "a".repeat(1048577))).status, 413);
    const invalid = await request(run, token, "{}");
    assert.equal(invalid.status, 200);
    assert.match((await invalid.json()).error, /invoices/);
  });

  const server = createServer(async (req, res) => {
    if (req.url === "/") return res.end("<!doctype html><title>Truman integration test</title>");
    if (!/^\/(web|dist)\/[a-z0-9_-]+\.(mjs|json|wasm)$/.test(req.url)) return res.writeHead(404).end();
    const type = { mjs: "text/javascript", wasm: "application/wasm", json: "application/json" };
    try {
      const asset = await readFile(new URL("../.." + req.url, import.meta.url));
      res.setHeader("Content-Type", type[req.url.split(".").pop()]);
      res.end(asset);
    } catch {
      res.writeHead(404).end();
    }
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const posts = [];
  page.on("request", req => {
    if (req.method() === "POST") posts.push(req.url());
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.evaluate(async ({ url, token, input }) => {
    const { createTruman } = await import("/web/index.mjs");
    const cloud = { name: "cloudflare", url, token: () => token, baseMs: 40 };
    Object.assign(globalThis, {
      input, cloud, create: opts => createTruman({ assets: "/dist", remotes: [cloud], ...opts }),
    });
    globalThis.sdk = await create();
    globalThis.slow = await create({ device: { baseMs: 500 } });
  }, { url, token, input });

  await t.test("local calls work offline and in parallel", async () => {
    await page.context().setOffline(true);
    try {
      const calls = await page.evaluate(() => Promise.all([
        sdk.run(input), sdk.run({ invoices: [] }, "device"), sdk.run(input, "preferDevice"),
        slow.run(input),
      ]));
      assert.deepEqual(calls.map(r => r.decision.target), ["device", "device", "device", "device"]);
      assert.deepEqual(calls[0].value, expected);
      assert.deepEqual(calls[1].value.duplicates, []);
      assert.deepEqual(calls[2].value, expected);
    } finally {
      await page.context().setOffline(false);
    }
  });

  await t.test("custom placement cannot bypass hard policy or invoke token provider", async () => {
    const errors = await page.evaluate(async () => {
      const messages = [];
      for (const policy of [{ allowed: ["device"] }, { maxRemoteBytes: 1 }]) {
        const app = await create({
          policy,
          remotes: [{ ...cloud, token: () => { throw new Error("token provider called"); } }],
        });
        policy.allowed = ["cloudflare"];
        policy.maxRemoteBytes = 1 << 20;
        try {
          await app.run(input, ({ targets }) => targets[1].name);
        } catch (error) {
          messages.push(error.message);
        } finally {
          app.close();
        }
      }
      return messages;
    });
    assert.equal(errors.length, 2);
    for (const message of errors) assert.match(message, /no eligible target/);
    assert.deepEqual(posts, []);
  });

  await t.test("automatic, pinned and custom remote calls agree with the local module", async () => {
    const results = await page.evaluate(() => Promise.all([
      slow.run(input), sdk.run(input, "cloudflare"),
      sdk.run(input, ({ bytes }) => bytes > 1 ? "cloudflare" : "device"),
    ]));
    for (const { value, decision } of results) {
      assert.equal(decision.target, "cloudflare");
      assert.deepEqual(value, expected);
      assert.ok(decision.estimatedMs > 0);
    }
    assert.deepEqual(posts, Array(3).fill(url + run));
  });

  await t.test("transport errors do not trigger fallback", async () => {
    await assert.rejects(page.evaluate(async () => {
      const app = await create({ remotes: [{ ...cloud, token: () => "invalid" }] });
      try { await app.run(input, "cloudflare"); } finally { app.close(); }
    }), /HTTP 401/);
    assert.equal(posts.length, 4);
    await assert.rejects(page.evaluate(() => create({
      remotes: [{ ...cloud, url: "http://untrusted.example" }],
    })), /requires HTTPS/);
  });

  await t.test("artifact mismatch fails at initialization", async () => {
    await page.route("**/manifest.json", route => route.fulfill({
      json: { ...manifest, digest: "0".repeat(64) },
    }));
    await assert.rejects(page.evaluate(() => create()), /Digest mismatch/);
  });
  await page.evaluate(() => { sdk.close(); slow.close(); });
});
