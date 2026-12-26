import { bind, readBounded, MAX_BYTES } from "./abi.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function unpack(bytes) {
  const envelope = JSON.parse(decoder.decode(bytes));
  if (typeof envelope?.error === "string") throw new Error(envelope.error);
  if (!envelope || !Object.hasOwn(envelope, "ok")) throw new Error("Invalid Truman envelope");
  return envelope.ok;
}

async function asset(url) {
  const response = await fetch(url, { redirect: "error" });
  if (!response.ok) throw new Error(`Unable to load ${url.pathname} (${response.status})`);
  return response;
}

async function compile(url, expected) {
  const bytes = await (await asset(url)).arrayBuffer();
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

// Each worker serializes calls. A guest trap only fails its own
// invocation. A hung worker must be terminated, including any calls queued on it.
async function localExecutor(module, timeoutMs, reuseInstance) {
  const worker = new Worker(new URL("./worker.mjs", import.meta.url), { type: "module" });
  const pending = new Map();
  let nextId = 0;
  let failure;

  function stop(message) {
    failure = new Error(message);
    worker.terminate();
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      call.reject(failure);
    }
    pending.clear();
  }

  worker.onerror = (event) => stop(event.message || "Truman worker failed");
  worker.onmessageerror = () => stop("Invalid worker response");
  worker.onmessage = ({ data: { id, output, error } }) => {
    const call = pending.get(id);
    if (!call) return;
    clearTimeout(call.timer);
    pending.delete(id);
    if (error !== undefined) call.reject(new Error(error));
    else call.resolve(output);
  };

  function call(message, transfer) {
    return new Promise((resolve, reject) => {
      if (failure) throw failure;
      const id = nextId++;
      worker.postMessage({ id, ...message }, transfer);
      const timer = setTimeout(() => stop("Truman worker timed out"), timeoutMs);
      pending.set(id, { resolve, reject, timer });
    });
  }
  // Ensure the worker and all its imports are loaded before going offline.
  await call({ module, reuseInstance }, []);
  return { run: (input) => call({ input }, [input.buffer]), pending: () => pending.size, stop };
}

// The least-loaded worker determines how long the next local call would wait.
// Initialize the requested pool before returning so it is available offline.
async function localPool(module, timeoutMs, count, reuseInstance) {
  const members = await Promise.allSettled(
    Array.from({ length: count }, () => localExecutor(module, timeoutMs, reuseInstance)),
  );
  const failed = members.find((result) => result.status === "rejected");
  if (failed) {
    for (const result of members) {
      if (result.status === "fulfilled") result.value.stop("Worker pool initialization failed");
    }
    throw failed.reason;
  }
  const workers = members.map((result) => result.value);
  const next = () => workers.reduce((a, b) => (a.pending() <= b.pending() ? a : b));
  return {
    pending: () => next().pending(),
    run: (input) => next().run(input),
    stop: (message) => workers.forEach((worker) => worker.stop(message)),
  };
}

class TransientFailure extends Error {}

async function upload(remote, digest, input, signal) {
  const token = await remote.token(signal);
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
  localWorkers = 1,
  reuseInstance = false,
}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw new RangeError("Invalid timeoutMs");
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
  const { name, digest, routerDigest } = await (await asset(new URL("manifest.json", dir))).json();
  if (typeof name !== "string" || !/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("Invalid task name");
  const [guest, router] = await Promise.all([
    compile(new URL(`${name}.wasm`, dir), digest),
    compile(new URL("router.wasm", dir), routerDigest),
  ]);
  let route = bind(router);
  const local = await localPool(guest, timeoutMs, localWorkers, reuseInstance);
  const closed = new AbortController();

  const epoch = performance.now();
  const now = () => Math.floor(performance.now() - epoch);
  let history = [];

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
    async run(value, placement = "auto") {
      closed.signal.throwIfAborted();
      const json = JSON.stringify(value);
      if (json === undefined) throw new TypeError("Expected JSON input");
      const input = encoder.encode(json);
      const bytes = input.byteLength;
      if (bytes > MAX_BYTES) throw new RangeError("Input exceeds 1 MiB");
      const units = workUnits?.(value, bytes);
      const decision = decide(bytes, placement, units);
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
            ? await local.run(input)
            : await upload(
                endpoints.get(target),
                digest,
                input,
                AbortSignal.any([closed.signal, AbortSignal.timeout(timeoutMs)]),
              );
        const result = unpack(output);
        observe(performance.now() - start);
        return { value: result, decision };
      } catch (error) {
        if (error instanceof TransientFailure) observe(null);
        throw error;
      }
    },
    close() {
      history = [];
      route = null;
      closed.abort(new Error("Truman client closed"));
      local.stop("Truman client closed");
    },
  };
}
