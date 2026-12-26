import { createTruman } from "/web/index.mjs";

export function batch(count) {
  return {
    invoices: Array.from({ length: count }, (_, id) => ({
      id: String(id),
      vendor: "Hearth",
      number: String(id % (count * 0.9)),
      cents: 1250,
    })),
  };
}

export function trip(count, seed = 0) {
  return {
    points: Array.from({ length: count }, (_, i) => ({
      x: (i * 67 + 29 * i * i + 5 * seed) % 101,
      y: (i * 31 + 43 * i * i + seed * i) % 103,
    })),
  };
}

// Only request short-lived credentials after policy and placement select a remote.
function access(provider, task) {
  let cached;
  return async (signal) => {
    if (cached && cached.until > performance.now()) return cached.token;
    const response = await fetch(`/access/${provider}/${task}`, {
      headers: { "X-Truman-Demo": "1" },
      signal,
      redirect: "error",
    });
    if (!response.ok) throw new Error(`Session refused (${response.status})`);
    const { token } = await response.json();
    cached = { token, until: performance.now() + 90000 };
    return token;
  };
}

export function clientFor(
  task,
  {
    cloud,
    profile = "standard",
    privateMode = false,
    adaptive = true,
    localWorkers = 1,
    offline = false,
  },
) {
  const remotes = [
    {
      name: "home",
      url: "http://127.0.0.1:8791",
      token: access("home", task),
      baseMs: 4,
      msPerKiB: 0.07,
      uploadMbps: 400,
      msPerUnit: 0.0000018,
      available: () => !offline && navigator.onLine,
    },
  ];
  if (cloud)
    remotes.push({
      name: "cloudflare",
      url: location.origin,
      token: access("cloudflare", task),
      baseMs: 45,
      msPerKiB: 0.02,
      uploadMbps: 20,
      msPerUnit: 0.000001,
    });
  const factor = profile === "slow" ? 25 : 1;
  return createTruman({
    assets: "/dist/" + task + "/",
    remotes,
    localWorkers,
    reuseInstance: true,
    adaptive: { enabled: adaptive },
    device: {
      baseMs: profile === "busy" ? 120 : 0,
      msPerKiB: 0.04 * factor,
      msPerUnit: 0.0000015 * factor,
    },
    policy: privateMode ? { allowed: ["device"] } : {},
    workUnits:
      task === "itinerary"
        ? ({ points }) => {
            const n = points.length - 1;
            return n * n * 2 ** n;
          }
        : undefined,
  });
}
