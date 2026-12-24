export interface Limits {
  computeSeconds: number;
  seconds: number;
  memoryMB: number;
  storageMB: number;
  outputChars: number;
}
export interface Network {
  allow: string[];
  methods: string[];
}
export interface Budget {
  computeSeconds?: number;
  runs?: number;
  requests?: number;
}
export type Secrets = Record<string, Record<string, string>>;

export interface Settings {
  network: Network | null;
  secrets: Secrets;
  limits: Limits;
  budget: Budget;
}
export interface VisibleSettings extends Omit<Settings, "secrets"> {
  secrets: Record<string, string[]>;
  share?: number;
}
export interface Changes {
  network?: Partial<Network> | null;
  secrets?: Record<string, Record<string, string> | null> | null;
  limits?: Partial<Limits> | null;
  budget?: Budget | null;
  share?: number;
}
export interface CreateOptions extends Changes {
  from?: string | { box: string; copy: string };
}

export type Stop = "compute" | "time" | "memory" | "stopped" | "lost";
export interface RequestRecord {
  method: string;
  url: string;
  status: number | null;
  error?: string;
  bytesIn: number;
  bytesOut: number;
}
export interface RunResult {
  id: number;
  ok: boolean;
  output: string;
  error: string | null;
  stopped: Stop | null;
  computeSeconds: number;
  seconds: number;
  requests: number;
}
export interface RunRecord extends Omit<RunResult, "requests"> {
  at: string;
  code: string;
  running: boolean;
  requests: RequestRecord[];
}

export interface Counters {
  runs: number;
  failures: number;
  stoppedCompute: number;
  stoppedTime: number;
  stoppedMemory: number;
  stoppedByUser: number;
  lost: number;
  computeSeconds: number;
  seconds: number;
  requests: number;
  bytesIn: number;
  bytesOut: number;
}
export interface Hour extends Counters {
  hour: string;
}
export interface Report {
  total: Counters;
  storageMB: number;
  files: number;
  lastActive: string | null;
}
export interface BoxUsage extends Report {
  month: Counters;
  hours: Hour[];
  budget: Budget;
  storageLimitMB: number;
  running: boolean;
  queued: number;
}
export interface FleetUsage {
  boxes: number;
  storageMB: number;
  files: number;
  total: Counters;
  month: Counters;
  hours: Hour[];
}

export interface FileInfo {
  name: string;
  size: number;
}
export interface ReadOptions {
  from?: number;
  lines?: number;
}
export interface BoxInfo extends Report {
  name: string;
  created: string;
  settings: VisibleSettings;
}
export interface CopyInfo {
  name: string;
  files: number;
  sizeMB: number;
  created: string;
}

export type ErrorCode = "NOT_FOUND" | "EXISTS" | "INVALID" | "BUDGET" | "BUSY" | "FILE" | "LOST" | "CLOSED";
export class TrumanError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TrumanError";
  }
}
export const invalid = (message: string) => new TrumanError("INVALID", message);

export type Reply = { value: unknown } | { error: { code: ErrorCode; message: string } };
export async function reply(run: () => unknown): Promise<Reply> {
  try {
    return { value: await run() };
  } catch (error) {
    if (error instanceof TrumanError) return { error: { code: error.code, message: error.message } };
    throw error;
  }
}
export function unwrap(reply: Reply): any {
  if ("error" in reply) throw new TrumanError(reply.error.code, reply.error.message);
  return reply.value;
}
