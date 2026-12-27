// End-to-end smoke test against the running demo. Sends only its generated sample batch.
import { openLocalPlayground } from "./local-playground.mjs";
import { chromium } from "playwright";
import assert from "node:assert/strict";
import test from "node:test";

test("playground routes the same task and fails closed", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 875 } });
  const posts = [];
  page.on("request", (request) => {
    if (request.method() === "POST") posts.push(request.url());
  });
  page.on("pageerror", (error) => t.diagnostic(error.message));
  await openLocalPlayground(page);
  const read = (id) => page.locator("#" + id).innerText();
  const verify = async (target, expected) => {
    await page.waitForSelector("#run:enabled", { timeout: 16000 });
    assert.equal(await read("error"), "");
    assert.equal(await read("target"), target);
    assert.equal(await read("duplicates"), expected);
  };
  await verify("Browser", "10");
  assert.equal(posts.length, 0);
  const run = async (placement, profile, name) => {
    await page.selectOption("#placement", placement);
    await page.selectOption("#profile", profile);
    await page.click("#run");
    await verify(name, "200");
    assert.equal(await read("total"), "$2,500");
  };
  await page.selectOption("#count", "2000");
  await run("auto", "slow", "Local server");
  assert.equal(posts.length, 1);
  assert.equal(await page.locator('option[value="cloudflare"]').isDisabled(), true);
  await run("auto", "standard", "Browser");
  t.diagnostic(await read("history"));
  if (process.env.TRUMAN_SCREENSHOT) {
    await page.screenshot({ path: process.env.TRUMAN_SCREENSHOT, fullPage: true });
  }
  await page.check("#private");
  await page.selectOption("#placement", "home");
  await page.click("#run");
  await page.waitForSelector("#run:enabled");
  assert.match(await read("error"), /no eligible target/);
  assert.equal(posts.length, 1);
  await run("auto", "busy", "Browser");
  assert.equal(posts.length, 1);
  await page.uncheck("#private");
  await page.click("#itinerary");
  await page.selectOption("#count", "16");
  const destinations = ["device", "home"];
  const lengths = new Set();
  for (const target of destinations) {
    await page.selectOption("#placement", target);
    await page.click("#run");
    await verify({ device: "Browser", home: "Local server" }[target], "16");
    lengths.add(await read("total"));
    assert.equal(await page.locator("#map circle").count(), 16);
  }
  assert.equal(lengths.size, 1);
  if (process.env.TRUMAN_MAP) await page.screenshot({ path: process.env.TRUMAN_MAP, fullPage: true });
  await page.click("#clear");
  assert.equal(await page.locator("#history tr").count(), 0);
  await page.click("#offline");
  await page.waitForFunction(() => document.querySelector("#offline").textContent.startsWith("Saved"));
  const assets = await page.evaluate(async () => {
    const keys = (await caches.keys()).filter((k) => k.startsWith("truman-playground-"));
    return (await (await caches.open(keys[0])).keys()).map((r) => new URL(r.url).pathname);
  });
  assert.ok(assets.includes("/dist/itinerary/itinerary.wasm"));
  assert.ok(assets.every((path) => !/^\/(access|settings|v1)/.test(path)));
  const beforeOffline = posts.length;
  await page.context().setOffline(true);
  await page.reload();
  await verify("Browser", "10");
  await page.click("#itinerary");
  await page.selectOption("#workers", "2");
  await page.selectOption("#profile", "busy");
  await page.click("#run");
  await verify("Browser", "8");
  assert.equal(posts.length, beforeOffline);
  await page.context().setOffline(false);
  await page.route("**/settings", (route) => route.abort("connectionrefused"));
  await page.reload();
  await verify("Browser", "10");
  assert.match(await read("status"), /Offline/);
  assert.equal(await page.locator('option[value="home"]').isDisabled(), true);
  assert.equal(posts.length, beforeOffline);
  await page.setViewportSize({ width: 375, height: 800 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
});
