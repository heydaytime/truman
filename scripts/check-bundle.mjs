// Black-box exercise of extracted release binaries. Requires Node 24 and a pinned public key.
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { availableParallelism } from "node:os";

assert.ok(process.env.TRUMAN_RELEASE_PUBLIC_KEY, "Missing publisher pin");
execFileSync("bin/truman", ["verify", "--signed"]);
const { tasks } = JSON.parse(readFileSync("dist/catalog.json"));
const upstreamToken = randomBytes(32).toString("hex");
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const aud = "truman-pilot-test";
function grant(digest) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const message =
    encode({ typ: "truman-run+jwt", alg: "EdDSA" }) +
    "." +
    encode({ iss: "truman-gateway-v1", aud, sub: "pilot-user", iat, exp: iat + 180, digest });
  return message + "." + sign(null, Buffer.from(message), privateKey).toString("base64url");
}
const running = new Set();
async function service(name, env = {}) {
  const proc = spawn("bin/truman-" + name, ["dist", "127.0.0.1:0"], {
    env: {
      TRUMAN_RELEASE_PUBLIC_KEY: process.env.TRUMAN_RELEASE_PUBLIC_KEY,
      TRUMAN_TOKEN: upstreamToken,
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  running.add(proc);
  const timer = setTimeout(() => proc.kill("SIGKILL"), 30000);
  try {
    const lines = createInterface({ input: proc.stderr });
    for await (const line of lines) {
      const match = line.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) return { proc, url: match[1] };
      console.error(line);
    }
    throw Error(name + " failed to start");
  } finally {
    clearTimeout(timer);
  }
}
async function drain(proc) {
  if (proc.exitCode === null && proc.signalCode === null) {
    const ended = once(proc, "exit");
    proc.kill("SIGTERM");
    const timer = setTimeout(() => proc.kill("SIGKILL"), 15000);
    try {
      await ended;
    } finally {
      clearTimeout(timer);
    }
  }
  running.delete(proc);
  assert.equal(proc.exitCode, 0);
}
const request = async (url, options = {}) =>
  fetch(url, { ...options, signal: AbortSignal.timeout(12000) });
try {
  const host = await service("host");
  const gateway = await service("gateway", {
    TRUMAN_PUBLIC_KEY: Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64"),
    TRUMAN_AUDIENCE: aud,
    TRUMAN_UPSTREAM: host.url,
    TRUMAN_RPM: "20000",
  });
  const { url } = gateway;
  const probe = async () => (await request(url + "/ready")).status;
  assert.equal(await probe(), 200);
  const headers = { authorization: "Bearer " + grant(tasks.triage) };
  const send = (digest, body) =>
    request(url + "/v1/run/" + digest, { method: "POST", headers, body: JSON.stringify(body) });
  const windows = [
    [100, 2],
    [100, 3],
    [100, 22],
    [100, 24],
  ];
  assert.equal((await send(tasks.itinerary, { windows })).status, 401);
  const n = Number(process.argv[2] ?? 1000);
  assert.ok(Number.isInteger(n) && n > 0 && n < 19000);
  const width = Math.min(4, availableParallelism());
  const times = [];
  const start = performance.now();
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (next++ < n) {
        const begin = performance.now();
        const res = await send(tasks.triage, { windows });
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), {
          ok: { shift: { after: 200, before: [200, 5], since: [200, 46] } },
        });
        times.push(performance.now() - begin);
      }
    }),
  );
  const durationMs = performance.now() - start;
  assert.equal(times.length, n);
  times.sort((a, b) => a - b);
  const metrics = await (await request(url + "/metrics")).text();
  assert.ok(metrics.includes('truman_gateway_requests_total{status="200"} ' + n + "\n"));
  assert.ok(!metrics.includes("pilot-user"));
  await drain(host.proc);
  assert.equal(await probe(), 503);
  assert.equal((await send(tasks.triage, { windows })).status, 502);
  await drain(gateway.proc);
  console.log(
    JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      concurrency: width,
      completed: n,
      durationMs: +durationMs.toFixed(1),
      medianMs: +times[Math.floor(n / 2)].toFixed(3),
      p95Ms: +times[Math.ceil(0.95 * n) - 1].toFixed(3),
      wrongTask: 401,
      readinessAfterShutdown: 503,
      callAfterShutdown: 502,
    }),
  );
} finally {
  await Promise.all([...running].map(drain));
}
