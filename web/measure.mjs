// Measure SDK calls from Chromium against the running playground. No customer data.
import { chromium } from "playwright";

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage();
  await page.goto("http://127.0.0.1:8790");
  await page.waitForSelector("#history tr");
  const result = await page.evaluate(async () => {
    const { createTruman } = await import("/web/index.mjs");
    const { session, cloud } = await (await fetch("/settings")).json();
    const remotes = [{name:"home", url:"http://127.0.0.1:8788", token:() => session}];
    if (cloud) remotes.push({name:"cloudflare",url:location.origin,token:() => "playground"});
    const sdk = await createTruman({assets:"/dist/", remotes});
    const rows = [];
    for (const count of [100, 2000, 10000]) {
      const batch = { invoices: Array.from({ length: count }, (_, id) => ({
        id: String(id), vendor: "Hearth", number: String(id % (count * 0.9)), cents: 1250,
      })) };
      const samples = Object.fromEntries(["device", ...remotes.map(r => r.name)].map(name => [name, []]));
      const expected = Array.from({length:count / 10}, (_, i) =>
        ({ original: String(i), duplicate: String(count * 0.9 + i) }));
      for (let round=0; round<=11; round++) {
        const order = Object.keys(samples);
        order.push(...order.splice(0, round % order.length));
        for (const target of order) {
          const start = performance.now();
          const {value, decision} = await sdk.run(batch, target);
          const ms = performance.now() - start;
          const matches = value.duplicates.length === expected.length &&
            expected.every(({original,duplicate}, i) =>
              value.duplicates[i].original === original && value.duplicates[i].duplicate === duplicate);
          if (decision.target !== target || value.totalDuplicateCents !== count * 125 ||
              !matches) throw new Error("Destination or report mismatch for " + target + ", count " + count);
          if (round) samples[target].push(ms);
        }
      }
      for (const [target,times] of Object.entries(samples)) {
        times.sort((a,b) => a-b);
        rows.push({count,target,medianMs:+times[5].toFixed(2),maxMs:+times.at(-1).toFixed(2),
          sentBytes:target === "device" ? 0 : new Blob([JSON.stringify(batch)]).size});
      }
    }
    sdk.close();
    return rows;
  });
  console.table(result);
} finally {
  await browser.close();
}
