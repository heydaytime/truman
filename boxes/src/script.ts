import { encode } from "./common.js";
import type { Sandbox } from "./box.js";
import type { Candidate, Handler } from "./planner.js";

export interface ScriptRequest {
  code: string;
  input: unknown;
}

export interface ScriptService {
  /** The service must execute this implementation or fail the request. */
  readonly implementation: string;
  readonly dynamicWorker?: boolean;
  evaluate(request: ScriptRequest, signal?: AbortSignal): Promise<{ output: string }>;
}

export function validateScriptRequest(request: unknown): asserts request is ScriptRequest {
  if (
    !request ||
    typeof request !== "object" ||
    Array.isArray(request) ||
    Object.keys(request).length !== 2 ||
    !Object.hasOwn(request, "code") ||
    !Object.hasOwn(request, "input") ||
    !("input" in request) ||
    ["undefined", "function", "symbol", "bigint"].includes(typeof request.input) ||
    !("code" in request) ||
    typeof request.code !== "string" ||
    !request.code.trim()
  )
    throw new TypeError("Expected only script code and a JSON input");
}

/** The only files exposed to the script come from the submitted request. */
export function scriptHandler(
  profile: Candidate,
  destination: { sandbox: Sandbox } | { client: ScriptService },
): Handler {
  // These handlers pin the inner implementation. Preserve the opt-in requirement
  // on the outer task before the original caller's selection is lost.
  const dynamic = "sandbox" in destination
    ? destination.sandbox.usesDynamicWorker(profile.implementation)
    : destination.client.dynamicWorker;
  if (dynamic)
    profile = { ...profile, capabilities: [...new Set([...(profile.capabilities ?? []), "dynamic-worker"])] };
  if ("sandbox" in destination) {
    if (profile.local !== true) throw new Error("A sandbox is an embedded implementation");
    const { sandbox } = destination;
    const { implementation } = profile;
    const requiredMemoryMiB = Math.max(profile.requiredMemoryMiB ?? 1, sandbox.limits.memoryMiB);
    return {
      profile: { ...profile, requiredMemoryMiB },
      async invoke(request, signal) {
        validateScriptRequest(request);
        const input = encode(request.input, sandbox.limits.storageBytes, "input");
        const { output } = await sandbox.evaluate(
          request.code,
          { tools: [], signal, implementation },
          new Map([["input.json", input]]),
        );
        return { output };
      },
    };
  }
  if (profile.local !== false) throw new Error("Declare a script service remote");
  const { client } = destination;
  if (client.implementation !== profile.implementation)
    throw new Error("The script service and registered implementation must agree");
  return {
    profile: structuredClone(profile),
    async invoke(request, signal) {
      validateScriptRequest(request);
      const { output } = await client.evaluate(request, signal);
      if (typeof output !== "string") throw new Error("Invalid script result");
      return { output };
    },
  };
}
