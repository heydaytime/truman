import type { EngineOptions, ScriptEngine } from "./engine.js";
import { MAX_BYTES } from "./abi.mjs";
import type { Candidate, Handler } from "./planner.js";
import { integer, encode, unpack } from "./common.js";
import type { ToolCall } from "./protocol.js";
import type { ChildMessage, ParentMessage, Job, Reply } from "./worker-protocol.js";

interface Thread {
  send(message: ParentMessage): void;
  stop(): Promise<void>;
}
interface Ticket {
  id: number;
  request: Job;
  call: ToolCall;
  signal: AbortSignal;
  resolve: (r: Reply) => void;
  reject: (e: unknown) => void;
  abort: () => void;
}
interface Slot {
  thread: Thread;
  job?: Ticket;
  idle?: ReturnType<typeof setTimeout>;
  loaded: boolean;
}
export interface PoolOptions extends EngineOptions {
  workers?: number;
  queue?: number;
  idleMs?: number;
}

/** A pool owns worker threads, never guest memory. At most one guest runs per worker. */
export type CreateThread = (receive: (msg: ChildMessage) => void, fail: (err: Error) => void) => Thread;
function workers(module: WebAssembly.Module, options: PoolOptions, create: CreateThread) {
  const size = integer("workers", options.workers ?? 1, 1, 64);
  const limit = integer("queue", options.queue ?? 64, 0, 1024);
  const idle = integer("idleMs", options.idleMs ?? 30_000, 0, 2_147_483_647);
  const memory = integer("memoryMiB", options.memoryMiB ?? 256, 1, 65536);
  const waiting = new Set<Ticket>();
  const slots = new Set<Slot>();
  const retiring = new Set<Promise<void>>();
  let sequence = 0,
    closed = false,
    used = 0;
  function discard(slot: Slot) {
    if (!slots.delete(slot)) return;
    clearTimeout(slot.idle);
    const stop = slot.thread.stop();
    retiring.add(stop);
    void stop.finally(() => {
      retiring.delete(stop);
      pump();
    });
  }
  function finish(slot: Slot, result?: Reply, err?: unknown, reuse = false) {
    if (!slots.has(slot)) return;
    const job = slot.job;
    if (job) {
      slot.job = undefined;
      used -= job.request.limits.memoryMiB;
      job.signal.removeEventListener("abort", job.abort);
      if (result) job.resolve(result);
      else job.reject(err);
    }
    if ((!result && !reuse) || idle === 0) discard(slot);
    else {
      slot.idle = setTimeout(() => discard(slot), idle);
      if (typeof slot.idle === "object") slot.idle.unref();
    }
    pump();
  }
  function receive(slot: Slot, msg: ChildMessage) {
    const job = slot.job;
    if (!job || job.id !== msg.id || !slots.has(slot)) return;
    if (msg.type === "error") return finish(slot, undefined, new Error(msg.message), true);
    if (msg.type === "result") return finish(slot, msg.result);
    const reply = (ok: boolean, value?: unknown) => {
      if (job !== slot.job || job.signal.aborted) return;
      try {
        slot.thread.send({ type: "tool", id: job.id, seq: msg.seq, ok, value });
      } catch (err) {
        finish(slot, undefined, err);
      }
    };
    job.call(msg.name, msg.input).then(
      (value) => reply(true, value),
      () => reply(false),
    );
  }
  function pump() {
    if (closed) return;
    for (const job of waiting) {
      if (used + job.request.limits.memoryMiB > memory) return;
      let slot = [...slots].find((s) => !s.job);
      if (!slot && slots.size + retiring.size >= size) return;
      waiting.delete(job);
      if (!slot) {
        try {
          const fresh: Slot = {
            loaded: false,
            thread: create(
              (msg) => receive(fresh, msg),
              (err) => finish(fresh, undefined, err),
            ),
          };
          slots.add(fresh);
          slot = fresh;
        } catch (e) {
          job.signal.removeEventListener("abort", job.abort);
          job.reject(e);
          continue;
        }
      }
      clearTimeout(slot.idle);
      slot.job = job;
      used += job.request.limits.memoryMiB;
      try {
        slot.thread.send({
          type: "run",
          id: job.id,
          request: job.request,
          module: slot.loaded ? undefined : module,
        });
        slot.loaded = true;
      } catch (e) {
        finish(slot, undefined, e);
      }
    }
  }
  return {
    status() {
      return {
        memoryMiB: memory,
        cpus: size,
        slots: size,
        available: !closed,
        warm: [...slots].some((s) => s.loaded && !s.job),
      };
    },
    async execute(request: Job, call: ToolCall, signal: AbortSignal) {
      signal.throwIfAborted();
      if (closed) throw new Error("Worker pool closed");
      if (request.limits.memoryMiB > memory) throw new Error("Insufficient worker memory");
      if (waiting.size + [...slots].filter((s) => s.job).length >= limit + size)
        throw new Error("Worker pool at capacity");
      return new Promise<Reply>((resolve, reject) => {
        const job: Ticket = {
          id: ++sequence,
          request,
          call,
          signal,
          resolve,
          reject,
          abort: () => {
            if (waiting.delete(job)) {
              reject(signal.reason);
              pump();
            } else {
              const slot = [...slots].find((s) => s.job === job);
              if (slot) finish(slot, undefined, signal.reason);
            }
          },
        };
        signal.addEventListener("abort", job.abort, { once: true });
        waiting.add(job);
        pump();
      });
    },
    async close() {
      closed = true;
      const reason = new Error("Worker pool closed");
      for (const job of waiting) {
        job.signal.removeEventListener("abort", job.abort);
        job.reject(reason);
      }
      waiting.clear();
      for (const slot of slots) finish(slot, undefined, reason);
      await Promise.all(retiring);
    },
  };
}

export function pool(module: WebAssembly.Module, options: PoolOptions, create: CreateThread): ScriptEngine {
  const host = workers(module, options, create);
  const target = options.target ?? "device";
  const timing = structuredClone(options.profile ?? {});
  return {
    profile() {
      return {
        ...timing,
        target,
        implementation: "quickjs",
        local: true,
        ...host.status(),
        capabilities: ["javascript", "files", "tools", "metered", "interruptible"],
      };
    },
    async execute(request, call, signal) {
      const out = await host.execute(request, call, signal);
      if (out instanceof Uint8Array) throw new Error("Unexpected task output");
      return out;
    },
    close: host.close,
  };
}

export type WorkerOptions = Pick<PoolOptions, "workers" | "queue" | "idleMs">;

/** Dedicated workers execute one catalog module. Each call has a fresh instance. */
export function taskPool(
  profile: Candidate,
  module: WebAssembly.Module,
  options: WorkerOptions,
  create: CreateThread,
): Handler & { close(): Promise<void> } {
  if (profile.local !== true) throw new Error("A worker must be local");
  if (WebAssembly.Module.imports(module).length) throw new Error("Truman tasks must be import-free");
  const count = integer("workers", options.workers ?? Math.min(profile.slots ?? 1, 64), 1, 64);
  const required = integer("requiredMemoryMiB", profile.requiredMemoryMiB ?? 32, 32, 65536);
  const host = workers(module, { ...options, workers: count, memoryMiB: profile.memoryMiB }, create);
  return {
    profile: {
      ...profile,
      requiredMemoryMiB: required,
      slots: Math.min(profile.slots ?? count, count),
      cpus: profile.cpus ?? count,
      maxParallelism: Math.min(profile.maxParallelism ?? count, count),
    },
    resources() {
      const { warm, available } = host.status();
      return { warm, available };
    },
    async invoke(value, signal) {
      const input = encode(value, MAX_BYTES, "task input");
      const out = await host.execute(
        { input, limits: { memoryMiB: required } },
        async () => {
          throw new Error("Task cannot call host tools");
        },
        signal,
      );
      if (!(out instanceof Uint8Array)) throw new Error("Unexpected script output");
      return unpack(out);
    },
    close: host.close,
  };
}
