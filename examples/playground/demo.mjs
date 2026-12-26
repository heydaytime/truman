import { clientFor, batch, trip } from "/tasks.mjs";
const el = (id) => document.getElementById(id);
const names = { device: "Browser", home: "Local server", cloudflare: "Cloudflare" };
const ms = (n) => n.toFixed(2) + " ms";
let settings,
  client,
  key,
  task = "invoices";

function map(points, order) {
  const coords = points.map(({ x, y }) => [24 + x * 4, 17 + y * 1.5]);
  const svg = el("map");
  svg.removeAttribute("hidden");
  svg.replaceChildren();
  function shape(tag, attrs) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    svg.append(node);
  }
  const path = order.flatMap((index, i) => {
    const [x, y] = coords[index];
    return i ? [`H${x} V${y}`] : [`M${x} ${y}`];
  });
  shape("path", { d: path.join(" "), fill: "none", stroke: "#68a892", "stroke-width": 2 });
  coords.forEach(([cx, cy], i) =>
    shape("circle", { cx, cy, r: i ? 5 : 8, fill: i ? "#116753" : "#dd7a38", stroke: "white" }),
  );
}

function clearResult() {
  el("error").textContent = "";
  el("map").setAttribute("hidden", "");
  for (const id of ["target", "duplicates", "total", "time"]) el(id).textContent = "—";
}

function select(next) {
  task = next;
  clearResult();
  const route = task === "itinerary";
  el("invoices").setAttribute("aria-pressed", !route);
  el("itinerary").setAttribute("aria-pressed", route);
  document.querySelector("h1").textContent = route ? "Plan a delivery loop" : "Find duplicate invoices";
  el("description").textContent = route
    ? "Find the shortest round trip on a grid. The orange point marks the depot."
    : "Run the same task in this browser, on a local Wasmtime server or on Cloudflare.";
  el("amount").textContent = route ? "Stops with depot" : "Sample invoices";
  el("count").replaceChildren(
    ...(route ? [8, 14, 16] : [100, 2000, 10000]).map((n) => new Option(n.toLocaleString("en-US"), n)),
  );
  el("metric").textContent = route ? "Stops" : "Duplicates";
  el("second").textContent = route ? "Grid distance" : "Duplicate value";
}

async function run(event) {
  event?.preventDefault();
  for (const input of document.querySelectorAll("button,select,input")) input.disabled = true;
  clearResult();
  try {
    const count = Number(el("count").value);
    const profile = el("profile").value;
    const privateMode = el("private").checked;
    const adaptive = el("adaptive").checked;
    const input = task === "itinerary" ? trip(count) : batch(count);
    const localWorkers = Number(el("workers").value);
    const next = task + profile + privateMode + adaptive + localWorkers;
    if (key !== next) {
      const fresh = await clientFor(task, {
        ...settings,
        profile,
        privateMode,
        adaptive,
        localWorkers,
      });
      client?.close();
      client = fresh;
      key = next;
    }
    const start = performance.now();
    const { decision, value } = await client.run(input, el("placement").value);
    const elapsed = ms(performance.now() - start);
    const { target, reason, estimatedMs } = decision;
    el("target").textContent = names[target];
    if (task === "itinerary") {
      el("duplicates").textContent = count;
      el("total").textContent = value.distance;
      map(input.points, value.order);
    } else {
      el("duplicates").textContent = value.duplicates.length.toLocaleString("en-US");
      el("total").textContent = "$" + (value.totalDuplicateCents / 100).toLocaleString("en-US");
    }
    el("time").textContent = elapsed;
    const sent =
      target === "device" ? "0 B" : (new Blob([JSON.stringify(input)]).size / 1024).toFixed(1) + " KiB";
    const row = el("history").insertRow(0);
    const label = count.toLocaleString("en-US") + (task === "itinerary" ? " stops" : " invoices");
    for (const cell of [names[target], label, reason, sent, ms(estimatedMs), elapsed])
      row.insertCell().textContent = cell;
    if (el("history").rows.length > 50) el("history").deleteRow(-1);
  } catch (error) {
    el("error").textContent = error.message;
  } finally {
    for (const input of document.querySelectorAll("button,select,input")) input.disabled = false;
  }
}

async function destinations() {
  const offline = { cloud: false, offline: true };
  if (!navigator.onLine) return offline;
  let response;
  try {
    response = await fetch("/settings", { signal: AbortSignal.timeout(3000) });
  } catch (error) {
    if (error instanceof TypeError || error.name === "TimeoutError") return offline;
    throw error;
  }
  if (!response.ok) throw new Error("Settings unavailable (HTTP " + response.status + ")");
  return response.json();
}

try {
  settings = await destinations();
  if (settings.offline) el("placement").querySelector("[value=home]").disabled = true;
  const saved = () => {
    el("offline").textContent = "Saved for offline use";
  };
  if (navigator.serviceWorker?.controller) saved();
  el("offline").onclick = async () => {
    try {
      const registration = await navigator.serviceWorker.register("/offline.js");
      const installing = registration.installing;
      if (installing && !registration.active)
        await new Promise((resolve, reject) => {
          installing.onstatechange = () => {
            if (installing.state === "activated") resolve();
            if (installing.state === "redundant") reject(new Error("Offline installation failed"));
          };
        });
      await navigator.serviceWorker.ready;
      saved();
    } catch (error) {
      el("error").textContent = error.message;
    }
  };
  if (!settings.cloud) el("placement").querySelector("[value=cloudflare]").disabled = true;
  el("status").textContent = settings.offline
    ? "Offline · browser only"
    : settings.cloud
      ? "3 destinations configured"
      : "2 destinations configured";
  el("status").className = "live";
  el("task").addEventListener("submit", run);
  for (const t of ["invoices", "itinerary"]) el(t).onclick = () => select(t);
  el("clear").onclick = () => {
    client?.resetHistory();
    el("history").replaceChildren();
    clearResult();
  };
  await run();
} catch (error) {
  el("error").textContent = error.message;
}
