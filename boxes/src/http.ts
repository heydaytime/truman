import dns from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import type { Tool } from "./capabilities.js";
import { cancellable, deadline, integer, MiB } from "./common.js";

type Headers = Record<string, string>;
export interface HttpOptions {
  /** Exact HTTPS origins. No wildcard, port override, path or URL credentials. */
  origins?: readonly string[];
  /** Grants any public HTTPS origin. Each request may disclose workspace data. */
  publicInternet?: boolean;
  /** Only injected on the initial explicitly configured origin and same-origin redirects. */
  credentials?: Readonly<Record<string, Readonly<Headers>>>;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  maxConcurrent?: number;
}

class HttpError extends Error {}

// Conservatively exclude special-purpose ranges from the IANA address registries,
// multicast, IPv6 transition addresses and the Azure platform services address.
const denied = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["168.63.129.16", 32],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.31.196.0", 24],
  ["192.52.193.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["192.175.48.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  denied.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["2620:4f:8000::", 48],
  ["3fff::", 20],
] as const)
  denied.addSubnet(net, bits, "ipv6");
const globalUnicast = new BlockList();
globalUnicast.addSubnet("2000::", 3, "ipv6");

function publicAddress(address: string): boolean {
  if (isIP(address) === 4) return !denied.check(address, "ipv4");
  return (
    !address.includes("%") &&
    isIP(address) === 6 &&
    globalUnicast.check(address, "ipv6") &&
    !denied.check(address, "ipv6")
  );
}

function checkUrl(raw: unknown, base?: URL): URL {
  if (typeof raw !== "string" || !raw || raw.length > 8192 || /[\x00-\x20\x7f\\]/.test(raw))
    throw new HttpError("Invalid request URL");
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    throw new HttpError("Invalid request URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.href.length > 8192)
    throw new HttpError("Only HTTPS on port 443 without URL credentials is allowed");
  url.hash = "";
  const host = hostname(url);
  if (isIP(host)) {
    if (!publicAddress(host)) throw new HttpError("Non-public address denied");
  } else if (
    host.length > 253 ||
    !host.includes(".") ||
    /\.(localhost|local|internal|home|arpa|onion|lan)$/.test(host) ||
    host.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  ) {
    throw new HttpError("Expected a public hostname");
  }
  return url;
}

function hostname(url: URL): string {
  return url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
}

function origin(value: string): string {
  const url = checkUrl(value);
  if (value !== url.origin && value !== url.origin + "/")
    throw new HttpError("Configure an exact canonical HTTPS origin without a path");
  return url.origin;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const guestHeaders = new Set(["accept", "accept-language", "if-none-match", "if-modified-since"]);
const credentialHeaders = new Set(["authorization", "x-api-key", "api-key", "x-auth-token"]);
function checkedHeaders(value: unknown, permitted: Set<string>): Headers {
  if (!record(value)) throw new HttpError("Invalid HTTP headers");
  const result: Headers = {};
  let bytes = 0;
  for (const [name, field] of Object.entries(value)) {
    const key = name.toLowerCase();
    if (
      !permitted.has(key) ||
      Object.hasOwn(result, key) ||
      typeof field !== "string" ||
      !field.trim() ||
      /[^\x20-\x7e]/.test(field) ||
      (bytes += key.length + field.length) > 8192
    )
      throw new HttpError("Unsupported or invalid HTTP header");
    result[key] = field.trim();
  }
  return result;
}

async function connect(url: URL, method: string, headers: Headers, signal: AbortSignal): Promise<IncomingMessage> {
  const host = hostname(url);
  const addresses = isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  signal.throwIfAborted();
  if (!addresses.length || addresses.some(({ address }) => !publicAddress(address)))
    throw new HttpError("Non-public DNS answer denied");

  // Connect directly to a checked address. Preserve the original Host, SNI and
  // certificate identity. No connection pool or second DNS lookup can change it.
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: addresses[0].address,
        servername: isIP(host) ? "" : host,
        headers: { ...headers, host: url.host, "accept-encoding": "identity" },
        path: url.pathname + url.search,
        method,
        port: 443,
        agent: false,
        rejectUnauthorized: true,
        maxHeaderSize: 16 * 1024,
        signal,
      },
      resolve,
    );
    req.once("error", reject);
    req.once("upgrade", (_res, socket) => {
      socket.destroy();
      reject(new HttpError("Protocol upgrade denied"));
    });
    req.end();
  });
}

async function text(response: IncomingMessage, maxBytes: number, signal: AbortSignal): Promise<string> {
  const encoding = response.headers["content-encoding"];
  if (encoding && encoding.toLowerCase() !== "identity") throw new HttpError("Response must be uncompressed");
  const charset = response.headers["content-type"]?.match(/;\s*charset\s*=\s*"?([^;"\s]+)/i)?.[1];
  if (charset && !/^(utf-?8|us-ascii)$/i.test(charset)) throw new HttpError("Expected UTF-8 text");
  if (Number(response.headers["content-length"]) > maxBytes) throw new HttpError("Response too large");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "",
    bytes = 0;
  for await (const chunk of response) {
    signal.throwIfAborted();
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new HttpError("Response too large");
    body += decoder.decode(chunk, { stream: true });
  }
  if (!response.complete) throw new HttpError("Incomplete response");
  return body + decoder.decode();
}

function redactor(headers: Headers) {
  const secrets = Object.values(headers).flatMap((value) => [value, value.replace(/^\S+ +/, "")]);
  const forms = new Set(secrets.flatMap((secret) => [secret, encodeURIComponent(secret)]));
  return (raw: string) => {
    let result = raw;
    for (const secret of forms) result = result.replaceAll(secret, "*");
    return result;
  };
}

const returnedHeaders = ["content-type", "content-length", "cache-control", "etag", "last-modified", "retry-after"];
const redirects = new Set([301, 302, 303, 307, 308]);

/** Node HTTPS tool for the fetch grant. Keep credentials and policy on the host. */
export function httpTool(options: HttpOptions): Tool {
  const settings = [
    "origins",
    "publicInternet",
    "credentials",
    "maxBytes",
    "maxRedirects",
    "timeoutMs",
    "maxConcurrent",
  ];
  if (Object.keys(options).some((name) => !settings.includes(name))) throw new HttpError("Unknown HTTP option");
  if (options.publicInternet !== undefined && typeof options.publicInternet !== "boolean")
    throw new HttpError("publicInternet must be boolean");
  const anyPublic = options.publicInternet === true;
  if (options.origins !== undefined && !Array.isArray(options.origins)) throw new HttpError("Invalid origins");
  const allowed = new Set(options.origins?.map(origin));
  if (!allowed.size && !anyPublic) throw new HttpError("Configure an origin or explicitly grant publicInternet");
  const credentials = new Map<string, Headers>();
  if (options.credentials !== undefined && !record(options.credentials)) throw new HttpError("Invalid credentials");
  for (const [raw, fields] of Object.entries(options.credentials ?? {})) {
    const key = origin(raw);
    if (!allowed.has(key) || credentials.has(key))
      throw new HttpError("Credentials require a unique approved origin");
    credentials.set(key, checkedHeaders(fields, credentialHeaders));
  }
  const { maxBytes = MiB / 2, maxRedirects = 4, timeoutMs = 10_000, maxConcurrent = 4 } = options;
  integer("maxBytes", maxBytes, 0, 16 * MiB);
  integer("maxRedirects", maxRedirects, 0, 10);
  integer("timeoutMs", timeoutMs, 1, 120_000);
  integer("maxConcurrent", maxConcurrent, 1, 128);
  let active = 0;

  async function send(input: unknown, signal: AbortSignal) {
    if (!record(input) || Object.keys(input).some((key) => !["method", "url", "headers"].includes(key)))
      throw new HttpError("Expected a URL, method and optional headers");
    const method = input.method === undefined ? "GET" : input.method;
    if (method !== "GET" && method !== "HEAD") throw new HttpError("Only GET and HEAD are allowed");
    let url = checkUrl(input.url);
    let headers = {
      ...checkedHeaders(input.headers === undefined ? {} : input.headers, guestHeaders),
      ...credentials.get(url.origin),
    };
    const redact = redactor(credentials.get(url.origin) ?? {});

    for (let hop = 0; ; hop++) {
      signal.throwIfAborted();
      if (!anyPublic && !allowed.has(url.origin)) throw new HttpError("Origin not allowed");
      const response = await connect(url, method, headers, signal);
      try {
        const status = response.statusCode!;
        const location = response.headers.location;
        if (redirects.has(status) && location !== undefined) {
          if (hop >= maxRedirects) throw new HttpError("Too many redirects");
          if (redact(location) !== location) throw new HttpError("Protected credential in redirect");
          const next = checkUrl(location, url);
          if (next.origin !== url.origin) headers = {};
          url = next;
          continue;
        }
        const body = method === "HEAD" ? "" : await text(response, maxBytes, signal);
        const fields: Headers = {};
        for (const name of returnedHeaders) {
          const field = response.headers[name];
          if (typeof field === "string") fields[name] = redact(field);
        }
        return { status, headers: fields, url: redact(url.href), body: redact(body) };
      } finally {
        response.destroy();
      }
    }
  }

  return {
    description:
      "Fetch UTF-8 text using HTTPS GET or HEAD. " +
      (anyPublic ? "Public internet access." : "Permitted origins: " + [...allowed].join(", ")),
    async invoke(input, context) {
      if (active >= maxConcurrent) throw new HttpError("Too many concurrent requests");
      const clock = deadline(timeoutMs, context.signal);
      active++;
      try {
        return await cancellable(clock.signal, () => send(input, clock.signal));
      } catch (error) {
        if (clock.signal.aborted) throw clock.signal.reason;
        if (error instanceof HttpError) throw error;
        throw new HttpError("HTTPS request failed or response was not valid UTF-8");
      } finally {
        clock.end();
        active--;
      }
    },
  };
}
