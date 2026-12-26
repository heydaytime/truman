import { createTruman } from "/web/index.mjs";

const el = id => document.getElementById(id);
const names = { device: "Browser", home: "Local server", cloudflare: "Cloudflare" };
const ms = n => n.toFixed(2) + " ms";
let settings, client, key;

async function run(event) {
  event?.preventDefault();
  el("run").disabled = true;
  el("error").textContent = "";
  try {
    const count = Number(el("count").value);
    const profile = el("profile").value;
    const privateMode = el("private").checked;
    const batch = { invoices: Array.from({ length: count }, (_, id) => ({
      id: String(id), vendor: "Hearth", number: String(id % (count * 0.9)), cents: 1250,
    })) };
    const next = profile + privateMode;
    if (key !== next) {
      const remotes = [{
        name: "home", url: "http://127.0.0.1:8788", token: () => settings.session,
        baseMs: 4, msPerKiB: 0.07, uploadMbps: 400, available: true,
      }];
      if (settings.cloud) remotes.push({
        name: "cloudflare", url: location.origin, token: () => "playground",
        baseMs: 45, msPerKiB: 0.02, uploadMbps: 20,
      });
      const fresh = await createTruman({
        assets: "/dist/", remotes,
        device: { baseMs: profile === "busy" ? 120 : 0, msPerKiB: profile === "slow" ? 1 : 0.04 },
        policy: privateMode ? { allowed: ["device"] } : {},
      });
      client?.close();
      client = fresh;
      key = next;
    }
    const start = performance.now();
    const { decision, value } = await client.run(batch, el("placement").value);
    const elapsed = ms(performance.now() - start);
    const { target, reason, estimatedMs } = decision;
    el("target").textContent = names[target];
    el("duplicates").textContent = value.duplicates.length.toLocaleString("en-US");
    el("total").textContent = "$" + (value.totalDuplicateCents / 100).toLocaleString("en-US");
    el("time").textContent = elapsed;
    const sent = target === "device" ? "0 B" : (new Blob([JSON.stringify(batch)]).size / 1024).toFixed(1) + " KiB";
    const row = el("history").insertRow(0);
    for (const cell of [names[target], count.toLocaleString("en-US"), reason, sent, ms(estimatedMs), elapsed]) {
      row.insertCell().textContent = cell;
    }
  } catch (error) {
    el("error").textContent = error.message;
    for (const id of ["target", "duplicates", "total", "time"]) el(id).textContent = "—";
  } finally {
    el("run").disabled = false;
  }
}

try {
  settings = await (await fetch("/settings")).json();
  if (!settings.cloud) el("placement").querySelector('[value=cloudflare]').disabled = true;
  el("status").textContent = settings.cloud ? "3 destinations configured" : "2 destinations configured";
  el("status").className = "live";
  el("task").addEventListener("submit", run);
  await run();
} catch (error) {
  el("error").textContent = error.message;
}
