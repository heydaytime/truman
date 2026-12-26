/** Inputs to a single disposable script instance. No credentials cross this boundary. */
export interface EngineRequest {
  code: string;
  files: Map<string, Uint8Array>;
  limits: {
    memoryMiB: number;
    timeoutMs: number;
    fuel: number;
    outputBytes: number;
    storageBytes: number;
    maxFiles?: number;
    maxCalls: number;
    maxToolBytes: number;
  };
  tools: string[];
}

export type ToolCall = (name: string, input: unknown) => Promise<unknown>;
export interface EngineResult {
  files: Map<string, Uint8Array>;
  output: string;
  fuelUsed?: number;
}
