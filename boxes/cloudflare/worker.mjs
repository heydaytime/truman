import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { Truman, Planner, cloudflareEngine, dynamicEngine, durableWorkspace } from "@truman/box/cloudflare";
import interpreter from "@truman/box/quickjs.wasm";
import router from "@truman/box/router.wasm";
import { validateScriptRequest } from "../dist/script.js";
import { encode, MiB } from "../dist/common.js";

const limits = { storageBytes: 4 * MiB, maxCalls: 0, maxToolBytes: 0 };

function runtime(env) {
  return new Truman(new Planner(router), [cloudflareEngine(interpreter), dynamicEngine(env.LOADER)]);
}

function choice(implementation) {
  if (implementation !== undefined && implementation !== "quickjs" && implementation !== "v8")
    throw new Error("Unknown engine");
  return { implementation };
}

// Only an application with a service binding may supply this opaque, authorized ID.
function workspace(env, id) {
  if (typeof id !== "string" || !/^[a-z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid workspace ID");
  return env.BOX.getByName(id);
}

export class WorkspaceDO extends DurableObject {
  #box;
  async run(code, implementation) {
    this.#box ??= runtime(this.env).box({
      workspace: durableWorkspace(this.ctx.storage, { maxBytes: limits.storageBytes }),
      limits,
      policy: { localOnly: true },
    });
    return this.#box.run(code, choice(implementation));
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
  async evaluate(request, implementation) {
    validateScriptRequest(request);
    encode(request, MiB, "script request");
    const sandbox = runtime(this.env).sandbox({ limits, policy: { localOnly: true } });
    const { output } = await sandbox.evaluate(
      request.code,
      choice(implementation),
      new Map([["input.json", encode(request.input, MiB, "input")]]),
    );
    return { output };
  }
  run(id, code, implementation) {
    return workspace(this.env, id).run(code, implementation);
  }
  destroy(id) {
    return workspace(this.env, id).destroy();
  }
}
