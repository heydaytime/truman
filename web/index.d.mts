export interface Profile {
  available?: boolean | (() => boolean);
  baseMs?: number;
  msPerKiB?: number;
  msPerUnit?: number;
  uploadMbps?: number;
}
export interface Remote extends Profile {
  name: string;
  url: string;
  token: (signal: AbortSignal) => string | Promise<string>;
}
export interface Policy {
  allowed?: string[];
  maxRemoteBytes?: number;
  localBudgetMs?: number;
}
export interface Decision {
  target: string;
  estimatedMs: number;
  reason: string;
}
export interface Context {
  bytes: number;
  workUnits?: number;
  targets: (Omit<Profile, "available"> & { name: string; available: boolean })[];
}
export type Placement = string | ((context: Context) => string);
export interface Adaptive {
  enabled?: boolean;
  sampleDevice?: boolean;
  ttlMs?: number;
  cooldownMs?: number;
}
export interface Observation {
  target: string;
  bytes: number;
  workUnits?: number;
  finishedMs: number;
  elapsedMs: number | null;
}
export interface Config<Input = unknown> {
  workUnits?: (input: Input, bytes: number) => number;
  adaptive?: Adaptive;
  assets: string | URL;
  policy?: Policy;
  device?: Profile;
  remotes?: Remote[];
  timeoutMs?: number;
  localWorkers?: number;
  maxInFlight?: number;
  trustedManifest?: { digest: string; routerDigest: string };
  reuseInstance?: boolean;
}
export class TrumanBusyError extends Error {}
export interface Truman<Input, Output> {
  run(
    input: Input,
    placement?: Placement,
    options?: { signal?: AbortSignal },
  ): Promise<{ value: Output; decision: Decision }>;
  decide(bytes: number, placement?: Placement, workUnits?: number): Decision;
  diagnostics(): Observation[];
  resetHistory(): void;
  close(): void;
}
export function createTruman<Input = unknown, Output = unknown>(
  config: Config<Input>,
): Promise<Truman<Input, Output>>;
