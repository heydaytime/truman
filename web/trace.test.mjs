import { chromium } from "playwright";
import test from "node:test";
import assert from "node:assert/strict";
import { sample, sampleBody } from "../showcase/site/sample.mjs";
import { readFile } from "node:fs/promises";
const origin = process.env.TRUMAN_TRACE_ORIGIN || "http://127.0.0.1:8793";

test("trace inspector runs on the device, restricts Cloudflare and reopens offline", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1180, height: 945 } });
  const requests = [],
    errors = [];
  page.on("request", (r) => requests.push(r));
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") t.diagnostic(msg.text().slice(0, 300));
  });
  const text = (id) => page.locator("#" + id).innerText();
  const done = async (error = false) => {
    await page.waitForFunction(
      () => !document.querySelector("#run").disabled || document.querySelector("#error").textContent,
    );
    if (!error) assert.equal(await text("error"), "");
  };
  const start = await page.goto(origin + "/");
  assert.match(start.headers()["content-security-policy"], /connect-src 'self'/);
  await done();
  const finding = await text("finding");
  assert.match(finding, /2\.0% to 20\.8%/);
  assert.equal(await text("count"), "4,800");
  assert.equal(await text("bytes"), "0 B");
  const posts = () => requests.filter((r) => r.method() === "POST");
  assert.equal(posts().length, 0);
  const capture = async (name) => {
    if (process.env.TRUMAN_CAPTURE)
      await page.screenshot({ path: process.env.TRUMAN_CAPTURE + "/" + name + ".png", fullPage: true });
  };
  await capture("local");
  await page.selectOption("#placement", "cloudflare");
  await page.click("#run");
  await done();
  assert.equal(await text("finding"), finding);
  assert.equal(await text("bytes"), sampleBody.length + " B");
  assert.equal(posts().length, 1);
  assert.equal(posts()[0].postData(), sampleBody);
  await capture("cloud");
  t.diagnostic(
    JSON.stringify({
      source: sample().size,
      sent: sampleBody.length,
      scan: await text("scan"),
      analysis: await text("elapsed"),
    }),
  );
  const expected = JSON.parse(await readFile(new URL("../dist/triage/manifest.json", import.meta.url)));
  assert.equal(posts()[0].url(), origin + "/v1/run/" + expected.digest);
  const send = async (body) =>
    (
      await fetch(posts()[0].url(), {
        method: "POST",
        body,
        headers: { authorization: "Bearer public-sample" },
      })
    ).status;
  assert.equal(await send(sampleBody.replace("[100,1]", "[100,9]")), 400);
  assert.equal(await send("{}"), 413);
  await page.setViewportSize({ width: 375, height: 760 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
  await capture("narrow");
  const localFile = async (rows) => {
    await page.setInputFiles("#file", {
      name: "private.jsonl",
      mimeType: "application/x-ndjson",
      buffer: Buffer.from(rows),
    });
  };
  const mark = requests.length;
  await localFile(
    '{"status":"failed","input":"PRIVATE_SENTINEL","usage":{"total_tokens":17}}\r\n'.repeat(452),
  );
  await done();
  assert.equal(await text("count"), "452");
  assert.equal(await text("tokens"), "7,684");
  assert.equal(await text("bytes"), "0 B");
  assert.equal(await page.isDisabled("#placement"), true);
  assert.equal(requests.length, mark);
  const row = '{"status":"ok","input":"PRIVATE_SENTINEL"}\n';
  await localFile(row.repeat(100_000));
  await done();
  assert.equal(await text("count"), "100,000");
  assert.equal(await text("bytes"), "0 B");
  assert.equal(requests.length, mark);
  t.diagnostic("100,000 local runs scanned in " + (await text("scan")));
  await localFile(row.repeat(100_001));
  await page.waitForSelector("#error:not(:empty)");
  assert.match(await text("error"), /100,000/);
  await localFile('{"status":"PRIVATE_SENTINEL"}');
  await page.waitForSelector("#error:not(:empty)");
  assert.match(await text("error"), /unknown status/);
  assert.ok(!(await page.locator("body").textContent()).includes("PRIVATE_SENTINEL"));
  assert.equal(requests.length, mark);
  await page.click("#restore");
  await done();
  await page.click("#save");
  await page.waitForFunction(() => document.querySelector("#save").innerText.startsWith("Saved"));
  await page.context().setOffline(true);
  await page.reload();
  await done();
  assert.equal(await text("finding"), finding);
  assert.equal(await text("bytes"), "0 B");
  await page.selectOption("#placement", "cloudflare");
  await page.click("#run");
  await page.waitForSelector("#error:not(:empty)");
  assert.match(await text("error"), /no eligible/);
  assert.equal(posts().length, 1);
  assert.deepEqual(errors, []);
});
