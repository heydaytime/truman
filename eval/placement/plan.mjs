import { bind } from "../../web/abi.mjs";

export const targets = ["device", "home"];

export function planner(wasm) {
  const run = bind(new WebAssembly.Module(wasm));
  const decoder = new TextDecoder();
  return (plan) => {
    const { ok, error } = JSON.parse(decoder.decode(run(Buffer.from(JSON.stringify({ plan })))));
    if (error?.startsWith("no eligible implementation:")) return { target: null, error };
    if (!ok) throw Error(error ?? "invalid response");
    return ok;
  };
}

export function request(job, bytes, hosts, profiles, history, nowMs) {
  const { op, units, deadline } = job;
  const workUnits = op === "heap" ? 1 : units;
  const requiredCapabilities = op.endsWith("-db") ? [op] : [];
  const candidates = targets.map((target) => {
    const host = hosts[target];
    const profile = profiles[target];
    return {
      target,
      local: target === "device",
      implementation: op,
      capabilities: [host.db],
      cpus: host.cpus,
      memoryMiB: host.memoryMiB,
      requiredMemoryMiB: op === "heap" ? units : 1,
      gpus: Number(host.cuda),
      requiredGpus: Number(op === "cuda"),
      warm: true,
      queueMs: job[target] ?? 0,
      uploadMbps: job.rate ?? profile.mbps,
      baseMs: op === "tiles" || op === "chain" ? 0 : profile.small,
      msPerUnit: profile[op] ?? 0,
    };
  });
  return {
    bytes,
    workUnits,
    candidates,
    requiredCapabilities,
    nowMs,
    invocations: 1,
    largestInputBytes: bytes,
    history: history.matching(bytes, workUnits, 1),
    policy: deadline ? { deadlineMs: deadline } : {},
  };
}

// Baselines know hard constraints, but never a measured outcome or an estimated ETA.
export function eligible(req) {
  return req.candidates
    .filter(
      (c) =>
        c.gpus >= c.requiredGpus &&
        c.memoryMiB >= c.requiredMemoryMiB &&
        req.requiredCapabilities.every((name) => c.capabilities.includes(name)),
    )
    .map((c) => c.target);
}

// Match the Box Task's timing boundary. Keep the transport round trip in the
// sample and remove only the advertised queue and estimated upload.
export function observe(history, req, selected, elapsedMs, finishedMs, overhead) {
  if (elapsedMs + overhead > (req.policy.deadlineMs ?? Infinity)) return;
  const c = req.candidates.find((candidate) => candidate.target === selected.target);
  const cost = c.queueMs + (c.local ? 0 : (req.bytes * 0.008) / c.uploadMbps);
  if (elapsedMs <= cost) return;
  history.record({
    target: c.target,
    implementation: c.implementation,
    invocations: 1,
    bytes: req.bytes,
    workUnits: req.workUnits,
    parallelism: 1,
    warm: true,
    elapsedMs: elapsedMs - cost,
    finishedMs,
  });
}
