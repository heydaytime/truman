import type { EngineRequest, EngineResult, ToolCall } from "./protocol.js";
import type { Candidate } from "./planner.js";

export interface ScriptEngine {
  /** Engines execute in the workspace's trust boundary. Offloads are registered tasks only. */
  profile(): Candidate;
  execute(request: EngineRequest, call: ToolCall, signal: AbortSignal): Promise<EngineResult>;
  close?(): Promise<void>;
}

export interface EngineOptions {
  target?: string;
  /** Advertised capacity available to this engine. */
  memoryMiB?: number;
  profile?: Partial<
    Pick<
      Candidate,
      | "baseMs"
      | "msPerUnit"
      | "msPerKiB"
      | "startupMs"
      | "queueMs"
      | "costMicros"
      | "microsPerMs"
      | "microsPerUnit"
    >
  >;
}
