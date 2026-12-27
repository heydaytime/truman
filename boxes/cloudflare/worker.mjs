import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { Truman, Planner, cloudflareEngine, dynamicEngine, durableWorkspace } from "@truman/box/cloudflare";
import interpreter from "@truman/box/quickjs.wasm";
import router from "@truman/box/router.wasm";
import { validateScriptRequest } from "../dist/script.js";
import { encode, integer, MiB } from "../dist/common.js";

const limits = { storageBytes: 4 * MiB, maxCalls: 0, maxToolBytes: 0 };

function runtime(env) {
  // Latency estimates for the integer fixture. They never authorize a Worker creation.
  return new Truman(new Planner(router), [
    cloudflareEngine(interpreter, { profile: { baseMs: 5.7, msPerUnit: 0.000274 } }),
    dynamicEngine(env.LOADER, { profile: { baseMs: 19.81, msPerUnit: 0.0000177 } }),
  ]);
}

function choice(options = {}) {
  if (
    !options ||
    typeof options !== "object" ||
    Array.isArray(options) ||
    Object.keys(options).some((key) => !["implementation", "workUnits", "metered", "allowDynamicWorker"].includes(key))
  )
    throw new Error("Invalid execution options");
  const { implementation = "quickjs", workUnits = 1, metered = false, allowDynamicWorker = false } = options;
  if (implementation !== "quickjs" && implementation !== "v8")
    throw new Error("Unknown engine");
  // A legacy client can send a V8 pin after making an automatic routing decision.
  if (allowDynamicWorker !== (implementation === "v8"))
    throw new Error("A paid Dynamic Worker requires implementation v8 and allowDynamicWorker: true together");
  if (typeof metered !== "boolean") throw new Error("Expected a boolean metered constraint");
  return {
    implementation,
    workUnits: integer("workUnits", workUnits, 1, 0xffffffff),
    requiredCapabilities: metered ? ["metered"] : [],
  };
}

// Only an application with a service binding may supply this opaque, authorized ID.
function workspace(env, id) {
  if (typeof id !== "string" || !/^[a-z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid workspace ID");
  return env.BOX.getByName(id);
}

export class WorkspaceDO extends DurableObject {
  #box;
  async run(code, options) {
    this.#box ??= runtime(this.env).box({
      workspace: durableWorkspace(this.ctx.storage, { maxBytes: limits.storageBytes }),
      limits,
      policy: { localOnly: true },
    });
    return this.#box.run(code, choice(options));
  }
  async destroy() {
    if (this.#box) {
      await this.#box.destroy();
      this.#box = undefined;
    } else {
      await durableWorkspace(this.ctx.storage, { maxBytes: limits.storageBytes }).destroy();
    }
  }
}

// No HTTP handler. The application owns customer authentication and account scoping.
export default class TrumanService extends WorkerEntrypoint {
  async evaluate(request, options) {
    validateScriptRequest(request);
    encode(request, MiB, "script request");
    const sandbox = runtime(this.env).sandbox({ limits, policy: { localOnly: true } });
    const { output, decision } = await sandbox.evaluate(
      request.code,
      choice(options),
      new Map([["input.json", encode(request.input, MiB, "input")]]),
    );
    return { output, decision };
  }
  run(id, code, options) {
    return workspace(this.env, id).run(code, options);
  }
  destroy(id) {
    return workspace(this.env, id).destroy();
  }
}
