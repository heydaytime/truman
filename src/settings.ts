import { type Changes, invalid, type Limits, type Settings, type VisibleSettings } from "./types.js";

export type Maximums = Limits;
const DEFAULT_LIMITS: Limits = { computeSeconds: 10, seconds: 120, memoryMB: 64, storageMB: 1024, outputChars: 20_000 };
const HOST = /^(\*|(\*\.)?([a-z0-9_-]+\.)*[a-z0-9_-]+|\[[0-9a-f:]+\])$/;
const HEADER = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;

function known(what: string, given: object, keys: string[]): void {
  if (typeof given !== "object" || given === null || Array.isArray(given)) throw invalid(`${what} must be an object`);
  for (const key of Object.keys(given))
    if (!keys.includes(key)) throw invalid(`${what} has no setting "${key}"; it has ${keys.join(", ")}`);
}
function positive(what: string, value: unknown, maximum = Number.MAX_SAFE_INTEGER): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    throw invalid(`${what} must be a number above 0`);
  if (value > maximum) throw invalid(`${what} can be at most ${maximum} on this host`);
}
function host(name: string): string {
  const lower = String(name).toLowerCase();
  if (!HOST.test(lower)) throw invalid(`"${name}" is not a host name; use "api.example.com", "*.example.com" or "*"`);
  return lower;
}

export const covers = (rule: string, name: string) =>
  rule === "*" || rule === name || (rule.startsWith("*.") && name.endsWith(rule.slice(1)));

export function starting(maximums: Maximums): Settings {
  const limits = Object.fromEntries(
    Object.entries(DEFAULT_LIMITS).map(([key, value]) => [key, Math.min(value, maximums[key as keyof Limits])]),
  ) as unknown as Limits;
  return { network: null, secrets: {}, limits, budget: {} };
}

export function change(settings: Settings, changes: Changes, maximums: Maximums): Settings {
  known("settings", changes, ["network", "secrets", "limits", "budget"]);
  const next = structuredClone(settings);
  if (changes.network === null) next.network = null;
  else if (changes.network) {
    known("network", changes.network, ["allow", "methods"]);
    const { allow, methods } = { ...(next.network ?? { allow: [], methods: ["GET", "HEAD"] }), ...changes.network };
    if (!Array.isArray(allow) || !allow.length)
      throw invalid('network.allow must list host names; use ["*"] for any public host, or network: null for none');
    if (!Array.isArray(methods) || !methods.length)
      throw invalid('network.methods must list methods, such as ["GET", "POST"]');
    next.network = { allow: allow.map(host), methods: methods.map((method) => String(method).toUpperCase()) };
  }
  if (changes.secrets === null) next.secrets = {};
  else if (changes.secrets) {
    known("secrets", changes.secrets, Object.keys(changes.secrets));
    for (const [name, headers] of Object.entries(changes.secrets)) {
      if (headers === null) {
        delete next.secrets[host(name)];
        continue;
      }
      if (host(name) === "*") throw invalid("a secret must name its host");
      known(`secrets["${name}"]`, headers, Object.keys(headers));
      next.secrets[host(name)] = Object.fromEntries(
        Object.entries(headers).map(([header, value]) => {
          if (!HEADER.test(header.toLowerCase()) || typeof value !== "string" || !value || /[\r\n\0]/.test(value))
            throw invalid(`secrets["${name}"] must map header names to text`);
          return [header.toLowerCase(), value];
        }),
      );
    }
  }
  if (changes.limits === null) next.limits = starting(maximums).limits;
  else if (changes.limits) {
    known("limits", changes.limits, Object.keys(DEFAULT_LIMITS));
    for (const [key, value] of Object.entries(changes.limits))
      positive(`limits.${key}`, value, maximums[key as keyof Limits]);
    if (changes.limits.memoryMB !== undefined && changes.limits.memoryMB < 8)
      throw invalid("limits.memoryMB must be at least 8");
    Object.assign(next.limits, changes.limits);
  }
  if (changes.budget === null) next.budget = {};
  else if (changes.budget) {
    known("budget", changes.budget, ["computeSeconds", "runs", "requests"]);
    for (const [key, value] of Object.entries(changes.budget)) positive(`budget.${key}`, value);
    Object.assign(next.budget, changes.budget);
  }
  for (const name of Object.keys(next.secrets)) {
    if (!next.network?.allow.some((rule) => covers(rule, name)))
      throw invalid(`secrets["${name}"] is for a host that network.allow does not include`);
  }
  return next;
}

export const visible = (settings: Settings): VisibleSettings => ({
  ...settings,
  secrets: Object.fromEntries(Object.entries(settings.secrets).map(([name, headers]) => [name, Object.keys(headers)])),
});
