// End-to-end smoke test against the running demo. Sends only its generated sample batch.
import { chromium } from "playwright";
import assert from "node:assert/strict";
import test from "node:test";

test("playground routes the same task and fails closed", async t => {
  const browser = await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:1100,height:875}});
  const posts = [];
  page.on("request", request => { if (request.method() === "POST") posts.push(request.url()); });
  page.on("pageerror", error => t.diagnostic(error.message));
  await page.goto("http://127.0.0.1:8790");
  const read = id => page.locator("#" + id).innerText();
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
  const cloud = await page.locator('option[value="cloudflare"]').isEnabled();
  if (cloud) await run("cloudflare", "standard", "Cloudflare");
  await run("auto", "standard", "Browser");
  t.diagnostic(await read("history"));
  if (process.env.TRUMAN_SCREENSHOT) {
    await page.screenshot({path:process.env.TRUMAN_SCREENSHOT, fullPage:true});
  }
  await page.check("#private");
  await page.selectOption("#placement","home");
  await page.click("#run");
  await page.waitForSelector("#run:enabled");
  assert.match(await read("error"), /no eligible target/);
  assert.equal(posts.length, cloud ? 2 : 1);
  await run("auto", "busy", "Browser");
  assert.equal(posts.length, cloud ? 2 : 1);
  await page.setViewportSize({width:375,height:800});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
});
