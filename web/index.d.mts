export interface Profile {
  available?: boolean | (() => boolean);
  baseMs?: number;
  msPerKiB?: number;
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
  targets: (Omit<Profile, "available"> & { name: string; available: boolean })[];
}
export type Placement = string | ((context: Context) => string);
export interface Config {
  assets: string | URL;
  policy?: Policy;
  device?: Profile;
  remotes?: Remote[];
  timeoutMs?: number;
}
export interface Truman<Input, Output> {
  run(input: Input, placement?: Placement): Promise<{value: Output; decision: Decision}>;
  close(): void;
}
export function createTruman<Input = unknown, Output = unknown>(
  config: Config,
): Promise<Truman<Input, Output>>;
