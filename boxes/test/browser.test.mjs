import test from "node:test";
import assert from "node:assert/strict";
import { browserSession } from "./platforms.mjs";
test("a browser can work offline, reload staged data and commit only successful scripts", async (t) => {
  const { page, browser, unexpected } = await browserSession();
  t.after(() => browser.close());
  const init = async () =>
    page.evaluate(async () => {
      const { createTruman, browserWorkspace } = await import("/browser.js");
      globalThis.truman = await createTruman({ idleMs: 0 });
      globalThis.box = truman.box({
        workspace: await browserWorkspace("reader-a"),
        policy: { localOnly: true },
        tools: { sum: { description: "Sum", local: true, invoke: (n) => n.reduce((x, y) => x + y, 0) } },
      });
    });
  await init();
  const requests = [];
  page.on("request", (req) => {
    if (!req.url().startsWith("blob:")) requests.push(req.url());
  });
  await page.context().setOffline(true);
  assert.deepEqual(
    await page.evaluate(async () => {
      const a = await box.run('write("user.txt","private");console.log(await call("sum",[20,22]))');
      const b = await box.run('write("user.txt","reset");throw Error("fail")').then(
        () => null,
        (e) => e.message,
      );
      const c = await box.run('console.log(read("user.txt"))');
      return [a.output, b.includes("fail"), c.output];
    }),
    ["42", true, "private"],
  );
  assert.deepEqual(requests, []);
  await page.evaluate(async () => {
    await box.close();
    await truman.close();
  });
  await page.context().setOffline(false);
  await page.reload();
  await init();
  assert.deepEqual(
    await page.evaluate(async () => {
      const a = await box.workspace.readText("user.txt");
      const stopped = await box.run("while(true){}").then(
        () => null,
        (e) => e.message,
      );
      await box.destroy();
      await truman.close();
      return [a, !!stopped];
    }),
    ["private", true],
  );
  assert.deepEqual(unexpected, []);
});

test("browser can distribute an ordered batch across actual Rust Wasm workers", async (t) => {
  const { page, browser, unexpected } = await browserSession();
  t.after(() => browser.close());
  await page.evaluate(async () => {
    const { createTruman, verifiedModule } = await import("/browser.js");
    globalThis.host = await createTruman();
    const { digest } = await (await fetch("/invoices.json")).json();
    const wasm = await verifiedModule(
      new Uint8Array(await (await fetch("/invoices.wasm")).arrayBuffer()),
      digest,
    );
    const handler = host.workerHandler(
      { implementation: "wasm", local: true, target: "device", memoryMiB: 64, slots: 2, msPerUnit: 4 },
      wasm,
    );
    globalThis.task = host.task([handler], { policy: { localOnly: true } });
  });
  const requests = [];
  page.on("request", (req) => {
    if (!req.url().startsWith("blob:")) requests.push(req.url());
  });
  await page.context().setOffline(true);
  const output = await page.evaluate(async () => {
    try {
      return await task.batch(
        [9, 1, 4, 5].map((cents) => ({
          invoices: ["a", "b"].map((id) => ({ id, vendor: "Acme", number: "2", cents })),
        })),
        2,
      );
    } finally {
      await host.close();
    }
  });
  assert.equal(output.decision.parallelism, 2);
  assert.equal(output.sentBytes, 0);
  assert.deepEqual(
    output.value.map((report) => report.totalDuplicateCents),
    [9, 1, 4, 5],
  );
  assert.deepEqual(unexpected, []);
  assert.deepEqual(requests, []);
});

test("the browser verifies the worker script before accepting offline jobs", async (t) => {
  const { page, browser } = await browserSession();
  t.after(() => browser.close());
  await page.route("**/browser-worker.js", (route) =>
    route.fulfill({ body: "throw Error('different build')", contentType: "text/javascript" }),
  );
  await assert.rejects(
    page.evaluate(async () => {
      const { createTruman } = await import("/browser.js");
      await createTruman();
    }),
    /digest mismatch/,
  );
});

test("an application can choose a self-hosted worker when blob URLs are disabled", async (t) => {
  const { page, browser, unexpected } = await browserSession();
  t.after(() => browser.close());
  const output = await page.evaluate(async () => {
    const { createTruman } = await import("/browser.js");
    const host = await createTruman({ workerURL: new URL("/browser-worker.js", location.origin) });
    try {
      return (await host.sandbox().evaluate("console.log(6*7)")).output;
    } finally {
      await host.close();
    }
  });
  assert.equal(output, "42");
  assert.deepEqual(unexpected, []);
});
