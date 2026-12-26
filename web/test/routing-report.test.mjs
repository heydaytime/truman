import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";

test("offline routing report pairs forecasts with the right job and updates every comparison", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, viewport: { width: 320, height: 800 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (!request.url().startsWith("file:")) errors.push(request.url());
  });
  await page.goto(new URL("../../eval/routing/REPORT.html", import.meta.url).href);
  assert.deepEqual(errors, []);
  const fits = async () => {
    assert.deepEqual(
      await page.evaluate(() => {
        const broken = Array.from(document.querySelectorAll("body, .table, table, .bar, select")).filter(
          (el) => el.scrollWidth > el.clientWidth + 1,
        );
        return broken.map((el) => el.id || el.tagName);
      }),
      [],
    );
  };
  await fits();
  const select = (id, value) => page.locator("#" + id).selectOption(value);
  await select("source", "linux");
  await select("count", "3");
  await select("stops", "10");
  await select("repeat", "11");
  assert.equal(await page.locator("#options tbody tr").count(), 6);
  await page.locator(".pick").first().click();
  assert.match(await page.locator("#outcome").innerText(), /Local × 1/);
  assert.doesNotMatch(await page.locator("#options").innerText(), /Fastest/);
  await page.locator("#reveal").click();
  assert.equal(await page.getByText("Fastest", { exact: true }).count(), 1);
  assert.match(await page.locator("#outcome").innerText(), /finished first/);
  await page.locator("#next").click();
  assert.equal(await page.locator("#repeat").inputValue(), "0");
  assert.doesNotMatch(await page.locator("#options").innerText(), /Fastest/);

  const visits = await page.evaluate(() => {
    const pick = (id, value) => {
      const node = document.getElementById(id);
      node.value = value;
      node.dispatchEvent(new Event("change"));
    };
    const choices = (id) => Array.from(document.getElementById(id).options, (opt) => opt.value);
    const results = JSON.parse(document.getElementById("results").textContent);
    assertSameSet(choices("study"), Object.keys(results.studies));
    function assertSameSet(actual, expected) {
      if (actual.toSorted().join() !== expected.toSorted().join())
        throw Error("Missing or unknown options " + actual.join());
    }
    assertSameSet(choices("learn-count"), results.continual.points.map(String));
    for (const [i, step] of results.continual.points.entries()) {
      pick("learn-count", String(step));
      const row = [...document.querySelectorAll("#continual-bars .bar")].find((el) =>
        el.innerText.includes("Tiny · 200 passes"),
      );
      if (!row.innerText.includes(results.continual["200"][i].toFixed(3)))
        throw Error("Incorrect learning curve " + step);
    }
    assertSameSet(choices("train-session"), ["background", "streamGpu", "sustained"]);
    for (const session of choices("train-session")) {
      pick("train-session", session);
      for (const field of choices("train-metric")) {
        pick("train-metric", field);
        const rows = [...document.querySelectorAll("#training-bars .bar")];
        const timings = ["wall", "p99"].includes(field);
        if (rows.length !== (timings ? 6 : 4)) throw Error("Missing training policy");
        const expected = results.studies[session].all.policies.overlapMore[field];
        if (session === "sustained") {
          const xl = results.studies[session].all.policies.overlapXLMore;
          if (
            !document
              .getElementById("train-effect")
              .innerText.includes(xl.firstSupported[1].toLocaleString("en-US"))
          )
            throw Error("Incorrect first comparison");
          if (field === "fits" && !document.getElementById("training-note").innerText.includes("530"))
            throw Error("Incorrect fit count");
        }
        const row = rows.find((el) => el.innerText.includes("Tiny · background · 200"));
        if (!row.innerText.includes(timings ? expected.toFixed(2) : expected.toLocaleString("en-US")))
          throw Error("Incorrect training result " + session + "/" + field);
      }
    }
    const seen = new Set();
    for (const [key, examples] of Object.entries(results.cases)) {
      const [source, count, stops] = key.split("/");
      pick("source", source);
      pick("count", count);
      pick("stops", stops);
      for (const [idx, example] of examples.entries()) {
        pick("repeat", String(idx));
        for (const model of choices("case-model")) {
          pick("case-model", model);
          const chosen = document.querySelector("#options [aria-pressed=true]").dataset.i;
          const guesses = example.guesses[model];
          if (guesses[chosen][0] !== Math.min(...guesses.map(([ms]) => ms)))
            throw Error("Incorrect forecast for " + key + "/" + model);
          document.getElementById("reveal").click();
          const first = document.querySelector("#options td span.accent").closest("tr");
          const winner = example.lanes[first.querySelector("button").dataset.i];
          if (winner[1] !== Math.min(...example.lanes.map((l) => l[1]))) throw Error("Incorrect winner");
          seen.add(source + "/" + example.seq + "/" + model);
        }
      }
    }
    for (const id of choices("study")) {
      pick("study", id);
      assertSameSet(choices("contender"), Object.keys(results.studies[id].comparisons));
      for (const measure of choices("metric")) {
        if (document.querySelector(`#metric option[value="${measure}"]`).disabled) continue;
        pick("metric", measure);
        if (/\b(?:NaN|undefined|Infinity)\b/.test(document.getElementById("races").innerText))
          throw Error("Invalid " + id + "/" + measure);
      }
      for (const cell of choices("segment")) {
        pick("segment", cell);
        if (!document.querySelector("#races .bar")) throw Error("Empty comparison");
      }
      for (const name of choices("contender")) {
        pick("contender", name);
        const stats = results.studies[id].all.policies[name];
        if ("fits" in stats && !document.getElementById("verdict").innerText.includes("queued windows"))
          throw Error("Missing training exposure for " + id + "/" + name);
      }
    }
    for (const id of [
      "hardware-model",
      "hardware-metric",
      "replay",
      "replay-metric",
      "scale-set",
      "history",
      "native-host",
      "native-slots",
    ]) {
      for (const key of choices(id)) pick(id, key);
    }
    return seen.size;
  });
  assert.equal(visits, 288 * 3);
  assert.deepEqual(errors, []);
  await page.locator("details").evaluateAll((elements) => elements.forEach((el) => (el.open = true)));
  assert.doesNotMatch(await page.locator("body").innerText(), /\b(?:NaN|undefined|Infinity)\b/);
  await fits();
  await page.setViewportSize({ width: 1024, height: 800 });
  await page.emulateMedia({ colorScheme: "dark" });
  await fits();
});
