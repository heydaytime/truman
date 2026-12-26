import type { EngineOptions, ScriptEngine } from "./engine.js";
import type { EngineRequest, EngineResult } from "./protocol.js";
import { guestSource } from "./runtime/guest.js";
import { execute } from "./runtime/quickjs.js";
import { integer, encode, decode } from "./common.js";

export * from "./index.js";
export { durableWorkspace } from "./workspace/durable.js";
export type { DurableStorage } from "./workspace/durable.js";
export { bindingClient, type ServiceBinding, type ServiceOptions } from "./binding.js";

interface DynamicEntrypoint {
  run(
    request: Omit<EngineRequest, "code">,
    invoke: (name: string, input: string) => Promise<string>,
  ): Promise<EngineResult>;
}
export interface WorkerLoader {
  load(code: {
    compatibilityDate: string;
    mainModule: string;
    modules: Record<string, string>;
    globalOutbound: null;
    limits: { cpuMs: number; subRequests: number };
  }): { getEntrypoint(): unknown };
}

// Only the untrusted module sees the interpolated source. No parent bindings are supplied.
// Every invocation uses load(), never a cached isolate with a previous customer's globals.
const main = `import { WorkerEntrypoint } from "cloudflare:workers";
import runScript from "./script.js";
const install = ${guestSource};
export default class extends WorkerEntrypoint {
  async run(request, invoke) {
    const finish = install(request, async (name,data) => {
      const result = await invoke(name, JSON.stringify(data));
      return JSON.parse(result);
    });
    await runScript();
    return finish();
  }
}`;

export function dynamicEngine(
  loader: WorkerLoader,
  options: EngineOptions & { cpuMs?: number } = {},
): ScriptEngine {
  const cpuMs = integer("cpuMs", options.cpuMs ?? 100, 1, 300_000);
  const memoryMiB = integer("memoryMiB", options.memoryMiB ?? 128, 1, 128);
  return {
    profile() {
      return {
        ...options.profile,
        target: options.target ?? "cloudflare",
        implementation: "v8",
        local: true,
        memoryMiB,
        capabilities: ["javascript", "tools", "files", "dynamic-worker"],
      };
    },
    async execute({ code, ...request }, call, signal) {
      signal.throwIfAborted();
      const stub = loader.load({
        compatibilityDate: "2026-09-01",
        globalOutbound: null,
        limits: {
          cpuMs: Math.min(cpuMs, request.limits.timeoutMs),
          subRequests: Math.max(1, request.limits.maxCalls),
        },
        mainModule: "main.js",
        modules: { "main.js": main, "script.js": `export default async function() {\n${code}\n}` },
      });
      const endpoint = stub.getEntrypoint() as DynamicEntrypoint;
      const invoke = async (name: string, input: string) => {
        signal.throwIfAborted();
        try {
          if (
            typeof name !== "string" ||
            typeof input !== "string" ||
            input.length > request.limits.maxToolBytes
          )
            throw new Error("Tool rejected");
          const response = await call(name, JSON.parse(input));
          return JSON.stringify(decode(encode(response, request.limits.maxToolBytes, "tool output")));
        } catch {
          throw new Error("Tool call failed");
        }
      };
      try {
        const out = await endpoint.run(request, invoke);
        signal.throwIfAborted();
        return { files: out.files, output: out.output };
      } catch (e) {
        throw new Error(e instanceof Error ? e.message.slice(0, 1024) : "Dynamic Worker failed");
      }
    },
  };
}

/** Metered interpreter in a regular Worker. The platform also applies its own CPU limit. */
export function cloudflareEngine(module: WebAssembly.Module, options: EngineOptions = {}): ScriptEngine {
  const memoryMiB = integer("memoryMiB", options.memoryMiB ?? 64, 1, 96);
  return {
    profile: () => ({
      ...options.profile,
      target: options.target ?? "cloudflare",
      implementation: "quickjs",
      local: true,
      memoryMiB,
      capabilities: ["javascript", "files", "tools", "metered"],
    }),
    async execute(request, call, signal) {
      signal.throwIfAborted();
      return execute(module, request, call);
    },
  };
}
