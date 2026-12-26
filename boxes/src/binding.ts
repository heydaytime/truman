import type { Run } from "./box.js";
import type { Decision } from "./planner.js";
import type { ScriptRequest, ScriptService } from "./script.js";

type Implementation = "quickjs" | "v8";

/** Options for the private Worker. Work units use the deployed service's calibrated scale. */
export interface ServiceOptions {
  implementation?: Implementation;
  workUnits?: number;
  metered?: boolean;
}

export interface ServiceBinding {
  evaluate(request: ScriptRequest, options?: ServiceOptions): Promise<{ output: string; decision: Decision }>;
  run(id: string, code: string, options?: ServiceOptions): Promise<Run>;
  destroy(id: string): Promise<void>;
}

/** Bind a single implementation to a Task candidate. The calling application owns authorization. */
export function bindingClient(
  binding: Pick<ServiceBinding, "evaluate">,
  implementation: Implementation,
): ScriptService {
  if (implementation !== "quickjs" && implementation !== "v8") throw new Error("Unknown engine");
  return {
    implementation,
    async evaluate(request, signal) {
      signal?.throwIfAborted();
      const { output, decision } = await binding.evaluate(request, { implementation });
      signal?.throwIfAborted();
      if (decision?.implementation !== implementation || typeof output !== "string")
        throw new Error("Unexpected script service result");
      return { output };
    },
  };
}
