// Compare the same generated incident in one browser. No file or free-form input.
import { chromium } from "playwright";
import { writeFile } from "node:fs/promises";
const origin = process.env.TRUMAN_TRACE_ORIGIN || "http://127.0.0.1:8793";
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
});
try {
  const page = await browser.newPage();
  await page.goto(origin);
  await page.waitForSelector("#run:enabled");
  const results = await page.evaluate(async () => {
    const { sample, sampleBody } = await import("/sample.mjs");
    const { createTruman } = await import("/web/index.mjs");
    const { default: trustedManifest } = await import("/release.mjs");
    const blob = sample();
    const client = await createTruman({
      assets: "/triage/",
      trustedManifest,
      policy: { allowed: ["device"] },
    });
    const pooled = await createTruman({
      assets: "/triage/",
      trustedManifest,
      localWorkers: 4,
      adaptive: { enabled: false },
      policy: { allowed: ["device"] },
    });
    const analysis = await createTruman({
      assets: "/triage/",
      trustedManifest,
      policy: { maxRemoteBytes: 1024 },
      remotes: [{ name: "cloudflare", url: location.origin, token: () => "public-sample" }],
    });
    // Handwritten baseline for this known schema. Runs on the foreground thread.
    function js(rows) {
      const windows = [];
      let tokens = 0;
      for (let i = 0; i < rows.length; i += 100) {
        let failures = 0;
        for (const line of rows.slice(i, i + 100)) {
          const { status, usage } = JSON.parse(line);
          if (status === "failed") {
            failures++;
            tokens += usage.input_tokens + usage.output_tokens;
          }
        }
        windows.push([100, failures]);
      }
      const failures = windows.reduce((a, [, n]) => a + n, 0);
      let score = 0,
        after = 0,
        bad = 0;
      for (let i = 0; i < windows.length - 1; i++) {
        bad += windows[i][1];
        const left = (i + 1) * 100,
          right = rows.length - left;
        if (left < 200 || right < 200) continue;
        const diff = (failures - bad) * left - bad * right;
        const gain = (diff * diff) / (left * right);
        if (20 * diff >= left * right && gain > score) {
          after = left;
          score = gain;
        }
      }
      return { tokens, after, windows };
    }
    async function run(mode) {
      const start = performance.now();
      const rows = (await blob.text()).trimEnd().split("\n");
      let result;
      if (mode === "javascript") result = js(rows);
      else {
        let tokens = 0;
        const windows = [];
        const width = mode === "parallel" ? 4 : 1;
        const sdk = width === 1 ? client : pooled;
        for (let i = 0; i < rows.length; i += 100 * width) {
          const group = Array.from({ length: width }, (_, j) =>
            sdk.run({ scan: rows.slice(i + 100 * j, i + 100 * (j + 1)).join("\n") }, "device"),
          );
          for (const { value } of await Promise.all(group)) {
            tokens += value.failedTokens;
            windows.push([value.runs, value.failures]);
          }
        }
        if (JSON.stringify({ windows }) !== sampleBody) throw Error("Unexpected summary");
        const placement = mode === "parallel" ? "device" : mode;
        const { value, decision } = await analysis.run({ windows }, placement);
        if (decision.target !== placement) throw Error("Unexpected placement");
        result = { tokens, windows, after: value.shift.after };
      }
      const elapsed = performance.now() - start;
      if (
        result.tokens !== 250442 ||
        result.after !== 3000 ||
        JSON.stringify({ windows: result.windows }) !== sampleBody
      )
        throw Error("Invalid result");
      return +elapsed.toFixed(3);
    }
    const samples = { javascript: [], device: [], parallel: [], cloudflare: [] };
    const order = Object.keys(samples);
    for (let i = 0; i < 24; i++) {
      order.push(order.shift());
      for (const mode of order) {
        const ms = await run(mode);
        if (i >= 3) samples[mode].push(ms);
      }
    }
    client.close();
    pooled.close();
    analysis.close();
    return { sourceBytes: blob.size, cloudInputBytes: sampleBody.length, samplesMs: samples };
  });
  console.log(results);
  if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(results, null, 2) + "\n");
} finally {
  await browser.close();
}
