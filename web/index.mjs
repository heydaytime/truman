import { bind, readBounded, MAX_BYTES } from "./abi.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function unpack(bytes) {
  const envelope = JSON.parse(decoder.decode(bytes));
  if (typeof envelope?.error === "string") throw new Error(envelope.error);
  if (!envelope || !Object.hasOwn(envelope, "ok")) throw new Error("Invalid Truman envelope");
  return envelope.ok;
}

async function asset(url, signal) {
  const response = await fetch(url, { redirect: "error", signal });
  if (!response.ok) throw new Error(`Unable to load ${url.pathname} (${response.status})`);
  return response;
}

async function compile(url, expected, signal) {
  const bytes = await (await asset(url, signal)).arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const digest = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (digest !== expected) throw new Error(`Digest mismatch for ${url.pathname}`);
  return WebAssembly.compile(bytes);
}

function remoteOrigin(value) {
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) {
    throw new Error("Remote execution requires HTTPS outside loopback");
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Specify a remote origin without credentials, path, query or fragment");
  }
  return url.origin;
}

function profile({ baseMs, msPerKiB, msPerUnit, uploadMbps, available }, name) {
  const ready = typeof available === "function" ? available() : available;
  if (available !== undefined && typeof ready !== "boolean")
    throw new TypeError("Expected boolean availability");
  for (const n of [baseMs, msPerKiB, msPerUnit, uploadMbps]) {
    if (n !== undefined && !Number.isFinite(n)) throw new TypeError("Expected finite target profile");
  }
  return {
    name,
    baseMs,
    msPerKiB,
    msPerUnit,
    uploadMbps,
    available: ready ?? (name === "device" || navigator.onLine),
  };
}

// Keep pending inputs here until the worker is idle. A cancelled queued job
// must never reach the guest, and terminating an active job must not replay it.
function localExecutor(module, reuseInstance) {
  let worker, active;
  let nextId = 0;
  const queue = new Set();

  function discard() {
    if (!worker) return;
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    worker.terminate();
    worker = undefined;
  }

  function finish(call, error, output) {
    call.signal.removeEventListener("abort", call.cancel);
    if (active === call) active = undefined;
    else queue.delete(call);
    if (error !== undefined) call.reject(error);
    else call.resolve(output);
  }

  function failed(error) {
    discard();
    if (active) finish(active, error);
    pump();
  }

  function pump() {
    if (active) return;
    for (const call of queue) {
      if (call.signal.aborted) {
        finish(call, call.signal.reason);
        continue;
      }
      active = call;
      queue.delete(call);
      const { id, input } = call;
      try {
        const fresh = !worker;
        if (fresh) {
          worker = new Worker(new URL("./worker.mjs", import.meta.url), { type: "module" });
          worker.onerror = (event) => failed(new Error(event.message || "Truman worker failed"));
          worker.onmessageerror = () => failed(new Error("Invalid worker response"));
          worker.onmessage = ({ data }) => {
            if (!active || data?.id !== active.id) return failed(new Error("Invalid worker response"));
            finish(active, data.error === undefined ? undefined : new Error(data.error), data.output);
            pump();
          };
        }
        const message = fresh ? { id, module, reuseInstance, input } : { id, input };
        worker.postMessage(message, input ? [input.buffer] : []);
      } catch (error) {
        discard();
        finish(call, error);
        continue;
      }
      return;
    }
  }

  function run(input, signal) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const call = { id: ++nextId, input, signal, resolve, reject };
      call.cancel = () => {
        if (active === call) discard();
        finish(call, signal.reason);
        pump();
      };
      signal.addEventListener("abort", call.cancel, { once: true });
      queue.add(call);
      pump();
    });
  }

  return {
    run,
    pending: () => queue.size + Number(!!active),
    stop(error) {
      discard();
      if (active) finish(active, error);
      for (const call of queue) finish(call, error);
    },
  };
}

async function localPool(module, signal, count, reuseInstance) {
  const workers = Array.from({ length: count }, () => localExecutor(module, reuseInstance));
  const stop = (error) => workers.forEach((worker) => worker.stop(error));
  try {
    // Prime worker modules now so ordinary calls can run offline.
    await Promise.all(workers.map((worker) => worker.run(undefined, signal)));
  } catch (error) {
    stop(error);
    throw error;
  }
  const next = () => workers.reduce((a, b) => (a.pending() <= b.pending() ? a : b));
  return {
    pending: () => next().pending(),
    run: (input, signal) => next().run(input, signal),
    stop,
  };
}

export class TrumanBusyError extends Error {
  constructor() {
    super("Truman client at capacity");
    this.name = "TrumanBusyError";
  }
}

// A provider may ignore its signal. Stop awaiting it on abort and never
// continue to fetch if it eventually returns credentials.
function credential(remote, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return remote.token(signal);
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

class TransientFailure extends Error {}

async function upload(remote, digest, input, signal) {
  const token = await credential(remote, signal);
  signal.throwIfAborted();
  if (!token || typeof token !== "string") throw new Error("Missing Truman bearer token");
  try {
    const response = await fetch(`${remote.url}/v1/run/${digest}`, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: input,
      signal,
    });
    if (response.status !== 200) {
      const retryLater = response.status >= 500 || [408, 429].includes(response.status);
      const Failure = retryLater ? TransientFailure : Error;
      throw new Failure(`Remote ${remote.name} returned HTTP ${response.status}`);
    }
    return await readBounded(response);
  } catch (error) {
    if (error instanceof TypeError || error.name === "TimeoutError") {
      throw new TransientFailure(`Remote ${remote.name} transport failed`, { cause: error });
    }
    throw error;
  }
}

export async function createTruman({
  assets,
  policy = {},
  adaptive = {},
  workUnits,
  device = {},
  remotes = [],
  timeoutMs = 10000,
  maxInFlight = 64,
  trustedManifest,
  localWorkers = 1,
  reuseInstance = false,
}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw new RangeError("Invalid timeoutMs");
  }
  if (!Number.isInteger(maxInFlight) || maxInFlight < 1 || maxInFlight > 1024) {
    throw new RangeError("maxInFlight must be an integer from 1 through 1024");
  }
  const pins = trustedManifest === undefined ? undefined : { ...trustedManifest };
  const validDigest = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
  if (pins && (!validDigest(pins.digest) || !validDigest(pins.routerDigest))) {
    throw new TypeError("trustedManifest requires digest and routerDigest");
  }
  if (!Number.isInteger(localWorkers) || localWorkers < 1 || localWorkers > 8) {
    throw new RangeError("localWorkers must be an integer from 1 through 8");
  }
  if (typeof reuseInstance !== "boolean") throw new TypeError("Expected boolean reuseInstance");
  const settings = structuredClone(adaptive);
  const rules = structuredClone(policy);
  if (rules.allowed !== undefined && !Array.isArray(rules.allowed)) {
    throw new TypeError("allowed must be an array of target names");
  }
  if (rules.maxRemoteBytes !== undefined && !Number.isSafeInteger(rules.maxRemoteBytes)) {
    throw new TypeError("maxRemoteBytes must be an integer");
  }
  const localProfile = { ...device };
  const endpoints = new Map();
  for (const remote of remotes) {
    if (endpoints.has(remote.name) || ["device", "auto", "preferDevice"].includes(remote.name)) {
      throw new Error(`Duplicate or reserved target: ${remote.name}`);
    }
    endpoints.set(remote.name, { ...remote, url: remoteOrigin(remote.url) });
  }

  const dir = new URL(assets, location.href);
  if (!dir.pathname.endsWith("/")) dir.pathname += "/";
  const startup = AbortSignal.timeout(timeoutMs);
  const { name, digest, routerDigest } = await (
    await asset(new URL("manifest.json", dir), startup)
  ).json();
  if (pins && (pins.digest !== digest || pins.routerDigest !== routerDigest)) {
    throw new Error("Digest mismatch for trusted manifest");
  }
  if (typeof name !== "string" || !/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("Invalid task name");
  const [guest, router] = await Promise.all([
    compile(new URL(`${name}.wasm`, dir), digest, startup),
    compile(new URL("router.wasm", dir), routerDigest, startup),
  ]);
  let route = bind(router);
  const local = await localPool(guest, startup, localWorkers, reuseInstance);
  const closed = new AbortController();

  const epoch = performance.now();
  const now = () => Math.floor(performance.now() - epoch);
  let history = [];
  let inFlight = 0;

  function decide(bytes, placement = "auto", units) {
    if (
      (units !== undefined || workUnits !== undefined) &&
      (!Number.isSafeInteger(units) || units < 1 || units > 0xffffffff)
    ) {
      throw new RangeError("Expected workUnits between 1 and 4294967295");
    }
    closed.signal.throwIfAborted();
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_BYTES) {
      throw new RangeError("Expected an input size between 0 and 1 MiB");
    }
    const targets = [profile(localProfile, "device")];
    for (const remote of endpoints.values()) targets.push(profile(remote, remote.name));

    // A custom selector sees only public estimates. It cannot rewrite policy or destinations.
    const choice =
      typeof placement === "function"
        ? placement(structuredClone({ bytes, workUnits: units, targets }))
        : placement;
    if (typeof choice !== "string") throw new TypeError("Expected a placement string");
    closed.signal.throwIfAborted();
    const plan = JSON.stringify({
      bytes,
      workUnits: units,
      placement: choice,
      policy: rules,
      targets,
      history,
      adaptive: settings,
      nowMs: now(),
      pendingDevice: local.pending(),
    });
    return unpack(route(encoder.encode(plan)));
  }

  return {
    decide,
    diagnostics: () => structuredClone(history),
    resetHistory() {
      history = [];
    },
    async run(value, placement = "auto", { signal: caller } = {}) {
      closed.signal.throwIfAborted();
      caller?.throwIfAborted();
      if (inFlight >= maxInFlight) throw new TrumanBusyError();
      const deadline = new AbortController();
      const signals = [closed.signal, deadline.signal];
      if (caller !== undefined) signals.push(caller);
      const signal = AbortSignal.any(signals);
      const timer = setTimeout(
        () => deadline.abort(new DOMException("Truman call timed out", "TimeoutError")),
        timeoutMs,
      );
      inFlight++;
      try {
        const json = JSON.stringify(value);
        if (json === undefined) throw new TypeError("Expected JSON input");
        const input = encoder.encode(json);
        const bytes = input.byteLength;
        if (bytes > MAX_BYTES) throw new RangeError("Input exceeds 1 MiB");
        const units = workUnits?.(value, bytes);
        const decision = decide(bytes, placement, units);
        signal.throwIfAborted();
        const target = decision.target;
        const session = history;
        const queued = target === "device" && local.pending() > 0;
        function observe(elapsedMs) {
          // Queue delay must not inflate the learned idle duration of a task.
          if (session !== history || queued || settings.enabled === false) return;
          history.push({ target, bytes, workUnits: units, finishedMs: now(), elapsedMs });
          if (history.length > 64) history.shift();
        }
        const start = performance.now();
        try {
          const output =
            target === "device"
              ? await local.run(input, signal)
              : await upload(endpoints.get(target), digest, input, signal);
          signal.throwIfAborted();
          const result = unpack(output);
          observe(performance.now() - start);
          return { value: result, decision };
        } catch (error) {
          if (signal.aborted) {
            if (target !== "device" && deadline.signal.aborted) observe(null);
            throw signal.reason;
          }
          if (error instanceof TransientFailure) observe(null);
          throw error;
        }
      } finally {
        clearTimeout(timer);
        inFlight--;
      }
    },
    close() {
      history = [];
      route = null;
      const error = new Error("Truman client closed");
      local.stop(error);
      closed.abort(error);
    },
  };
}
