import { cancellable, decode, encode } from "./common.js";
import type { Task, Decision } from "./planner.js";
import type { EngineRequest, ToolCall } from "./protocol.js";

const taskReceipt = Symbol("taskReceipt");
type TaskReceipt = Pick<Decision, "target" | "implementation" | "local" | "parallelism"> & {
  sentBytes: number;
  elapsedMs: number;
};

export interface ToolContext {
  signal: AbortSignal;
  runId: string;
  [taskReceipt]?(receipt: TaskReceipt): void;
}
export interface Tool {
  /** Public description included in the agent's instructions. Never put credentials here. */
  description: string;
  /** Only set when the host can guarantee that this tool keeps data local. */
  local?: boolean;
  invoke(input: unknown, context: ToolContext): unknown | Promise<unknown>;
}
export type Grants = Readonly<Record<string, Tool>>;
export interface CallRecord {
  name: string;
  inputBytes: number;
  outputBytes: number;
  ok: boolean;
  task?: TaskReceipt;
}

/** The application owns disclosure. The script cannot choose the destination, token, or operation. */
export function taskTool(task: Task, description: string, project: (input: unknown) => unknown): Tool {
  return {
    description,
    local: task.localOnly,
    async invoke(input, context) {
      const projected = project(input);
      const { value, decision, sentBytes, elapsedMs } = await task.run(projected, { signal: context.signal });
      const { target, implementation, local, parallelism } = decision;
      context[taskReceipt]?.({ target, implementation, local, parallelism, sentBytes, elapsedMs });
      return value;
    },
  };
}

export function grants(tools: Grants, localOnly: boolean): Map<string, Tool> {
  const result = new Map<string, Tool>();
  for (const [name, tool] of Object.entries(tools)) {
    if (
      !/^[a-zA-Z][a-zA-Z0-9_.-]{0,95}$/.test(name) ||
      typeof tool?.description !== "string" ||
      !tool.description.trim() ||
      typeof tool.invoke !== "function" ||
      tool.description.length > 4096
    )
      throw new Error("Tools require a valid name, public description and invoke function");
    if (localOnly && tool.local !== true)
      throw new Error(`Cannot grant nonlocal tool '${name}' in local-only mode`);
    result.set(name, { description: tool.description, local: tool.local, invoke: tool.invoke.bind(tool) });
  }
  if (result.size > 128) throw new Error("Grant at most 128 tools");
  return result;
}

/** Per-run authority. Even a guest that discards its entire standard library is subject to these checks. */
export function broker(
  tools: ReadonlyMap<string, Tool>,
  limits: EngineRequest["limits"],
  context: ToolContext,
) {
  const calls: CallRecord[] = [];
  let active = 0;
  let revoked = false;
  let violation: Error | undefined;
  const deny = (reason: string): never => {
    throw (violation = new Error(reason));
  };
  const call: ToolCall = async (name, input) => {
    context.signal.throwIfAborted();
    if (revoked || violation) throw new Error("Run ended");
    const tool = tools.get(name);
    if (!tool) return deny("Tool not granted");
    if (calls.length >= limits.maxCalls) return deny("Tool call quota exhausted");
    const record: CallRecord = { name, inputBytes: 0, outputBytes: 0, ok: false };
    calls.push(record);
    active++;
    try {
      const request = encode(input, limits.maxToolBytes, "tool input");
      record.inputBytes = request.length;
      const result = await cancellable(context.signal, async () => {
        if (revoked) throw new Error("Run ended");
        return tool.invoke(decode(request), {
          ...context,
          [taskReceipt](v) {
            record.task = v;
          },
        });
      });
      const response = encode(result, limits.maxToolBytes, "tool output");
      record.outputBytes = response.length;
      record.ok = true;
      return decode(response);
    } catch {
      // Host errors can contain credentials, private URLs or a full stack.
      throw new Error("Tool call failed");
    } finally {
      active--;
    }
  };
  return {
    call,
    calls,
    finish() {
      revoked = true;
      if (violation) throw violation;
      if (active) throw new Error("Outstanding tool calls at end of run");
    },
    revoke() {
      revoked = true;
    },
  };
}
