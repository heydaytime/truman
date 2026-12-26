import test from "node:test";
import assert from "node:assert/strict";
import { browserSession } from "./platforms.mjs";
test("a browser can work offline, reload staged data and commit only successful scripts", async (t) => {
  const { page, browser, unexpected } = await browserSession();
  t.after(() => browser.close());
  const init = async () =>
    page.evaluate(async () => {
      const { createTruman, browserWorkspace } = await import("/browser.js");
      globalThis.truman = await createTruman();
      globalThis.box = truman.box({
        workspace: await browserWorkspace("reader-a"),
        policy: { localOnly: true },
        tools: { sum: { description: "Sum", local: true, invoke: (n) => n.reduce((x, y) => x + y, 0) } },
      });
      await box.run("console.log(0)");
    });
  await init();
  const requests = [];
  page.on("request", (req) => requests.push(req.url()));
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
  const output = await page.evaluate(async () => {
    const { createTruman, workerHandler, verifiedModule } = await import("/browser.js");
    const host = await createTruman();
    try {
      const { digest } = await (await fetch("/invoices.json")).json();
      const wasm = await verifiedModule(
        new Uint8Array(await (await fetch("/invoices.wasm")).arrayBuffer()),
        digest,
      );
      const handler = workerHandler(
        { implementation: "wasm", local: true, target: "device", memoryMiB: 64, slots: 2, msPerUnit: 4 },
        wasm,
      );
      const task = host.task([handler], { policy: { localOnly: true } });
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
});
