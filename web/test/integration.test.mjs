import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { chromium } from "playwright";
import { unstable_dev } from "wrangler";

const manifest = JSON.parse(
  await readFile(new URL("../../dist/invoices/manifest.json", import.meta.url)),
);
const catalog = JSON.parse(await readFile(new URL("../../dist/catalog.json", import.meta.url)));
const input = {
  invoices: [
    { id: "a", vendor: "Acme", number: "42", cents: 100 },
    { id: "b", vendor: "acme", number: "42", cents: 100 },
  ],
};
const expected = { duplicates: [{ original: "a", duplicate: "b" }], totalDuplicateCents: 100 };

test("browser, Wasm router and Cloudflare Worker agree", async (t) => {
  const token = randomUUID();
  const worker = await unstable_dev("../cloudflare/index.mjs", {
    config: "../cloudflare/wrangler.jsonc",
    ip: "127.0.0.1",
    port: 0,
    local: true,
    persist: false,
    logLevel: "error",
    vars: { TRUMAN_TOKEN: token },
    experimental: {
      disableExperimentalWarning: true,
      disableDevRegistry: true,
      forceLocal: true,
      watch: false,
    },
  });
  t.after(() => worker.stop());
  const url = `http://127.0.0.1:${worker.port}`;
  const run = `/v1/run/${manifest.digest}`;
  const request = (path, secret, body) =>
    fetch(url + path, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      body,
    });
  await t.test("authentication, digest and input size are enforced", async () => {
    assert.deepEqual(await (await fetch(url + "/health")).json(), catalog);
    assert.equal((await request(run, randomUUID(), "{}")).status, 401);
    assert.equal((await request(run + "x", token, "{}")).status, 404);
    assert.equal((await request(run, token, "a".repeat(1048577))).status, 413);
    const invalid = await request(run, token, "{}");
    assert.equal(invalid.status, 200);
    assert.match((await invalid.json()).error, /invoices/);
  });

  const server = createServer(async (req, res) => {
    if (req.url === "/") return res.end("<!doctype html><title>Truman integration test</title>");
    if (req.url === run && req.method === "POST") {
      req.resume();
      res.setHeader("Content-Type", "application/json");
      res.write('{"ok":');
      return; // The caller must be able to abort while the response body is still streaming.
    }
    if (!/^\/(web|dist\/invoices)\/[a-z0-9_-]+\.(mjs|json|wasm)$/.test(req.url))
      return res.writeHead(404).end();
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
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const posts = [];
  page.on("request", (req) => {
    if (req.method() === "POST") posts.push(req.url());
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.evaluate(
    async ({ url, token, input }) => {
      const { createTruman } = await import("/web/index.mjs");
      const cloud = { name: "cloudflare", url, token: () => token, baseMs: 40 };
      Object.assign(globalThis, {
        input,
        cloud,
        create: (opts) => createTruman({ assets: "/dist/invoices", remotes: [cloud], ...opts }),
      });
      globalThis.sdk = await create();
      globalThis.slow = await create({ device: { baseMs: 500 } });
    },
    { url, token, input },
  );

  await t.test("local calls work offline and in parallel", async () => {
    await page.context().setOffline(true);
    try {
      const calls = await page.evaluate(() =>
        Promise.all([
          sdk.run(input),
          sdk.run({ invoices: [] }, "device"),
          sdk.run(input, "preferDevice"),
          slow.run(input),
        ]),
      );
      assert.deepEqual(
        calls.map((r) => r.decision.target),
        ["device", "device", "device", "device"],
      );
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
          remotes: [
            {
              ...cloud,
              token: () => {
                throw new Error("token provider called");
              },
            },
          ],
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
    const results = await page.evaluate(() =>
      Promise.all([
        slow.run(input),
        sdk.run(input, "cloudflare"),
        sdk.run(input, ({ bytes }) => (bytes > 1 ? "cloudflare" : "device")),
      ]),
    );
    for (const { value, decision } of results) {
      assert.equal(decision.target, "cloudflare");
      assert.deepEqual(value, expected);
      assert.ok(decision.estimatedMs > 0);
    }
    assert.deepEqual(posts, Array(3).fill(url + run));
  });

  await t.test("transport errors do not trigger fallback", async () => {
    await assert.rejects(
      page.evaluate(async () => {
        const app = await create({ remotes: [{ ...cloud, token: () => "invalid" }] });
        try {
          await app.run(input, "cloudflare");
        } finally {
          app.close();
        }
      }),
      /HTTP 401/,
    );
    assert.equal(posts.length, 4);
    await assert.rejects(
      page.evaluate(() =>
        create({
          remotes: [{ ...cloud, url: "http://untrusted.example" }],
        }),
      ),
      /requires HTTPS/,
    );
  });

  await t.test("device queue can move the next call without learning a backlog", async () => {
    const outcomes = await page.evaluate(async () => {
      const app = await create({
        device: { baseMs: 20 },
        remotes: [{ ...cloud, baseMs: 30 }],
      });
      try {
        const calls = await Promise.all([app.run(input), app.run(input), app.run(input, "device")]);
        return { targets: calls.map((c) => c.decision.target), history: app.diagnostics() };
      } finally {
        app.close();
      }
    });
    assert.deepEqual(outcomes.targets, ["device", "cloudflare", "device"]);
    assert.deepEqual(outcomes.history.map((s) => s.target).sort(), ["cloudflare", "device"]);
  });

  await t.test("use idle browser workers before considering remote work", async () => {
    const results = await page.evaluate(async () => {
      const app = await create({
        localWorkers: 2,
        device: { baseMs: 20 },
        remotes: [{ ...cloud, baseMs: 30 }],
      });
      try {
        const calls = await Promise.all([app.run(input), app.run(input), app.run(input)]);
        return calls.map((r) => r.decision.target);
      } finally {
        app.close();
      }
    });
    assert.deepEqual(results, ["device", "device", "cloudflare"]);
    for (const n of [0, 1.2, 9]) {
      await assert.rejects(
        page.evaluate((localWorkers) => create({ localWorkers }), n),
        /localWorkers/,
      );
    }
  });

  await t.test(
    "real timings update decisions and reset cannot resurrect an outstanding call",
    async () => {
      const results = await page.evaluate(async () => {
        const app = await create({
          device: { baseMs: 50_000 },
          remotes: [{ ...cloud, baseMs: 20_000 }],
        });
        try {
          const choose = () => app.decide(100).target;
          const initial = choose();
          await app.run(input, "device");
          await app.run(input, "device");
          const observed = app.diagnostics();
          const learned = choose();
          const otherBucket = app.decide(20_000).target;
          observed[0].elapsedMs = 100_000;
          const actual = app.diagnostics()[0].elapsedMs;
          const work = app.run(input, "device");
          app.resetHistory();
          await work;
          return { initial, learned, otherBucket, actual, after: choose(), samples: app.diagnostics() };
        } finally {
          app.close();
        }
      });
      assert.equal(results.initial, "cloudflare");
      assert.equal(results.learned, "device");
      assert.equal(results.otherBucket, "cloudflare");
      assert.ok(results.actual < 20_000);
      assert.equal(results.after, "cloudflare");
      assert.deepEqual(results.samples, []);
    },
  );

  await t.test(
    "a transient failure cools the endpoint, never replays, and respects hard rules",
    async () => {
      const count = posts.length;
      await page.route(url + run, (route) => route.fulfill({ status: 503 }));
      const result = await page.evaluate(async () => {
        const app = await create({ device: { baseMs: 500 } });
        const privateRemote = await create({ policy: { allowed: ["cloudflare"] } });
        try {
          const errors = [];
          for (const client of [app, privateRemote]) {
            try {
              await client.run(input);
            } catch (e) {
              errors.push(e.message);
            }
          }
          try {
            await privateRemote.run(input);
          } catch (e) {
            errors.push(e.message);
          }
          return {
            errors,
            next: (await app.run(input)).decision.target,
            pin: app.decide(100, "cloudflare").target,
            failure: app.diagnostics()[0].elapsedMs,
          };
        } finally {
          app.close();
          privateRemote.close();
        }
      });
      await page.unroute(url + run);
      assert.equal(posts.length - count, 2);
      assert.equal(result.errors.length, 3);
      assert.match(result.errors[0], /503/);
      assert.match(result.errors[1], /503/);
      assert.match(result.errors[2], /no eligible target/);
      assert.equal(result.next, "device");
      assert.equal(result.pin, "cloudflare");
      assert.equal(result.failure, null);
    },
  );

  await t.test("static mode bypasses learning and unknown pins cannot send data", async () => {
    const count = posts.length;
    const result = await page.evaluate(async () => {
      const app = await create({ adaptive: { enabled: false }, device: { baseMs: 24 } });
      try {
        const calls = await Promise.all([app.run(input), app.run(input), app.run(input)]);
        let error;
        try {
          await app.run(input, "unknown");
        } catch (e) {
          error = e.message;
        }
        return { error, history: app.diagnostics(), targets: calls.map((c) => c.decision.target) };
      } finally {
        app.close();
      }
    });
    assert.match(result.error, /no eligible target/);
    assert.deepEqual(result.targets, ["device", "device", "device"]);
    assert.deepEqual(result.history, []);
    assert.equal(posts.length, count);
  });

  await t.test("work units affect compute estimates without changing privacy limits", async () => {
    const before = posts.length;
    const results = await page.evaluate(async () => {
      const app = await create({
        workUnits: (batch) => batch.invoices.length * 64,
        device: { msPerUnit: 1 },
        policy: { maxRemoteBytes: 64 },
      });
      try {
        const small = app.decide(64, "auto", 16);
        const costly = app.decide(64, "auto", 128);
        const constrained = await app.run(input);
        const invalid = [0, -1, 2 ** 32, 1.5].map((units) => {
          try {
            app.decide(64, "auto", units);
          } catch (error) {
            return error.name;
          }
        });
        return { small, costly, constrained, invalid, sample: app.diagnostics()[0] };
      } finally {
        app.close();
      }
    });
    assert.equal(results.small.target, "device");
    assert.equal(results.costly.target, "cloudflare");
    assert.equal(results.constrained.decision.target, "device");
    assert.equal(results.sample.workUnits, 128);
    assert.equal(results.sample.bytes, Buffer.byteLength(JSON.stringify(input)));
    assert.deepEqual(results.invalid, Array(4).fill("RangeError"));
    assert.equal(posts.length, before);
  });

  await t.test("six trusted workers isolate consecutive calls and bound timing history", async () => {
    const start = posts.length;
    const state = await page.evaluate(async () => {
      const app = await create({
        localWorkers: 6,
        reuseInstance: true,
        policy: { allowed: ["device"] },
      });
      try {
        for (let i = 0; i < 200; i++) {
          const outputs = await Promise.all(
            Array.from({ length: 6 }, (_, n) => app.run((i + n) % 2 ? input : { invoices: [] })),
          );
          if (!outputs.every((r, n) => r.value.totalDuplicateCents === ((n + i) % 2 ? 100 : 0))) {
            throw new Error("incorrect result across calls");
          }
        }
        const history = app.diagnostics();
        return { count: history.length, first: Object.keys(history[0]) };
      } finally {
        app.close();
      }
    });
    assert.equal(posts.length, start);
    assert.equal(state.count, 64);
    assert.ok(!state.first.includes("input") && !state.first.includes("token"));
  });

  await t.test(
    "capacity is shared, checked before serialization and returned after cancellation",
    async () => {
      const before = posts.length;
      const result = await page.evaluate(async () => {
        const { TrumanBusyError } = await import("/web/index.mjs");
        const app = await create({ maxInFlight: 2 });
        try {
          const active = new AbortController(),
            queued = new AbortController();
          const running = app.run(input, "device", { signal: active.signal });
          const waiting = app.run(input, "device", { signal: queued.signal });
          const extra = app.run(
            {
              toJSON() {
                throw new Error("serialized rejected work");
              },
            },
            "cloudflare",
          );
          queued.abort();
          active.abort();
          const [first, second, third] = await Promise.allSettled([running, waiting, extra]);
          const recovered = await app.run(input, "device");
          return {
            first: first.reason.name,
            second: second.reason.name,
            busy: third.reason instanceof TrumanBusyError,
            recovered: recovered.value,
            history: app.diagnostics().length,
          };
        } finally {
          app.close();
        }
      });
      assert.deepEqual(result, {
        first: "AbortError",
        second: "AbortError",
        busy: true,
        recovered: expected,
        history: 1,
      });
      assert.equal(posts.length, before);
      for (const maxInFlight of [0, 1.5, 1025]) {
        await assert.rejects(
          page.evaluate((n) => create({ maxInFlight: n }), maxInFlight),
          /maxInFlight/,
        );
      }
    },
  );

  await t.test(
    "active cancellation replaces the worker while unstarted calls keep their place",
    async () => {
      const before = posts.length;
      const result = await page.evaluate(async () => {
        const app = await create({ reuseInstance: true });
        try {
          const controller = new AbortController();
          const active = app.run(input, "device", { signal: controller.signal });
          const next = app.run({ invoices: [] }, "device");
          controller.abort(new Error("caller cancelled"));
          const [first, second] = await Promise.allSettled([active, next]);
          return {
            error: first.reason.message,
            next: second.value.value,
            history: app.diagnostics().length,
          };
        } finally {
          app.close();
        }
      });
      assert.deepEqual(result, {
        error: "caller cancelled",
        next: { duplicates: [], totalDuplicateCents: 0 },
        history: 0,
      });
      assert.equal(posts.length, before);
    },
  );

  await t.test("a stuck token provider cannot defeat deadlines or upload late", async () => {
    const before = posts.length;
    const result = await page.evaluate(async () => {
      let release, aborted;
      const app = await create({
        maxInFlight: 1,
        timeoutMs: 650,
        device: { baseMs: 500 },
        remotes: [
          {
            ...cloud,
            token: (signal) =>
              new Promise((resolve) => {
                release = resolve;
                signal.onabort = () => {
                  aborted = signal.reason.name;
                };
              }),
          },
        ],
      });
      try {
        const error = await app.run(input, "cloudflare").catch((e) => e.name);
        release(cloud.token());
        const next = await app.run(input);
        return { error, aborted, next: next.decision.target, failed: app.diagnostics()[0].elapsedMs };
      } finally {
        app.close();
      }
    });
    assert.deepEqual(result, {
      error: "TimeoutError",
      aborted: "TimeoutError",
      next: "device",
      failed: null,
    });
    assert.equal(posts.length, before);
  });

  await t.test(
    "cancellation while receiving a response releases capacity and skips training",
    async () => {
      const start = posts.length;
      const receiving = page.waitForResponse("**" + run);
      await page.evaluate(async () => {
        const client = await create({ maxInFlight: 1, remotes: [{ ...cloud, url: location.origin }] });
        const controller = new AbortController();
        const call = client
          .run(input, "cloudflare", { signal: controller.signal })
          .catch((e) => e.name);
        globalThis.abortStreaming = async () => {
          try {
            controller.abort();
            const error = await call;
            const history = client.diagnostics();
            const recovered = (await client.run(input, "device")).value;
            return { error, history, recovered };
          } finally {
            client.close();
          }
        };
      });
      await receiving;
      const result = await page.evaluate(() => abortStreaming());
      assert.deepEqual(result, { error: "AbortError", history: [], recovered: expected });
      assert.equal(posts.length - start, 1);
    },
  );

  await t.test("cancelled and closed clients cannot resume a pending token lookup", async () => {
    const before = posts.length;
    const results = await page.evaluate(async () => {
      const cases = [];
      for (const mode of ["before", "during", "close"]) {
        let count = 0,
          release,
          ready;
        const started = new Promise((resolve) => (ready = resolve));
        const controller = new AbortController();
        const app = await create({
          remotes: [
            {
              ...cloud,
              token: () =>
                new Promise((resolve) => {
                  count++;
                  release = resolve;
                  ready();
                }),
            },
          ],
        });
        try {
          if (mode === "before") controller.abort();
          const call = app
            .run(input, "cloudflare", { signal: controller.signal })
            .catch((e) => (e.name === "AbortError" ? e.name : e.message));
          if (mode !== "before") {
            await started;
            if (mode === "close") app.close();
            else controller.abort();
          }
          const error = await call;
          release?.(cloud.token());
          cases.push({ count, error, history: app.diagnostics().length });
        } finally {
          app.close();
        }
      }
      return cases;
    });
    assert.deepEqual(results, [
      { count: 0, error: "AbortError", history: 0 },
      { count: 1, error: "AbortError", history: 0 },
      { count: 1, error: "Truman client closed", history: 0 },
    ]);
    assert.equal(posts.length, before);
  });

  await t.test(
    "a worker that never replies times out, and later local calls get a new worker",
    async () => {
      const start = posts.length;
      await page.route(
        "**/web/worker.mjs",
        (route) =>
          route.fulfill({
            contentType: "text/javascript",
            body: "self.onmessage=({data})=>{if(!data.input)self.postMessage({id:data.id})}",
          }),
        { times: 1 },
      );
      const result = await page.evaluate(async () => {
        const app = await create({ timeoutMs: 650 });
        try {
          const error = await app.run(input, "device").catch((e) => e.name);
          const recovered = await app.run(input, "device");
          return { error, recovered: recovered.value, history: app.diagnostics().length };
        } finally {
          app.close();
        }
      });
      assert.deepEqual(result, { error: "TimeoutError", recovered: expected, history: 1 });
      assert.equal(posts.length, start);
    },
  );

  await t.test(
    "a guest trap discards the reusable instance and never retries its invocation",
    async () => {
      const before = posts.length;
      // Simulate a guest that becomes unusable on its second invocation.
      const source = await readFile(new URL("../worker.mjs", import.meta.url), "utf8");
      await page.route(
        "**/web/worker.mjs",
        (route) =>
          route.fulfill({
            contentType: "text/javascript",
            body: `
      WebAssembly.Instance = class extends WebAssembly.Instance {
        get exports(){
          const api=super.exports;
          let used=false;
          return {...api,truman_run(...args){
            if(used)throw new WebAssembly.RuntimeError("guest trapped");
            used=true;
            return api.truman_run(...args);
          }};
        }
      };
      ${source}`,
          }),
        { times: 1 },
      );
      const result = await page.evaluate(async () => {
        const app = await create({ reuseInstance: true });
        try {
          const calls = await Promise.allSettled(
            Array.from({ length: 3 }, () => app.run(input, "device")),
          );
          return calls.map((r) => (r.status === "fulfilled" ? r.value.value : r.reason.message));
        } finally {
          app.close();
        }
      });
      assert.deepEqual(result, [expected, "guest trapped", expected]);
      assert.equal(posts.length, before);
    },
  );

  await t.test("both trusted digests are checked before fetching executable bytes", async () => {
    const fetched = [];
    const record = (req) => {
      if (req.url().endsWith(".wasm")) fetched.push(req.url());
    };
    page.on("request", record);
    try {
      for (const field of ["digest", "routerDigest"]) {
        await assert.rejects(
          page.evaluate((pins) => create({ trustedManifest: pins }), {
            ...manifest,
            [field]: "0".repeat(64),
          }),
          /Digest mismatch for trusted manifest/,
        );
      }
      await assert.rejects(
        page.evaluate((pins) => create({ trustedManifest: pins }), { digest: manifest.digest }),
        /trustedManifest/,
      );
      assert.deepEqual(fetched, []);
      const value = await page.evaluate(async (pins) => {
        const app = await create({ trustedManifest: pins });
        try {
          return (await app.run(input, "device")).value;
        } finally {
          app.close();
        }
      }, manifest);
      assert.deepEqual(value, expected);
    } finally {
      page.off("request", record);
    }
  });

  await t.test("artifact mismatch fails at initialization", async () => {
    await page.route("**/manifest.json", (route) =>
      route.fulfill({
        json: { ...manifest, digest: "0".repeat(64) },
      }),
    );
    await assert.rejects(
      page.evaluate(() => create()),
      /Digest mismatch/,
    );
  });
  await page.evaluate(() => {
    sdk.close();
    slow.close();
  });
});
