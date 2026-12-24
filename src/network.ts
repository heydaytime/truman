import { covers } from "./settings.js";
import { MB } from "./sql.js";
import type { Network, RequestRecord, Secrets } from "./types.js";

const REQUEST_BYTES = 10 * MB;
const RESPONSE_BYTES = 16 * MB;
const TIMEOUT_MS = 60_000;
const REDIRECTS = 5;
export const REQUESTS = 1000;
const AT_ONCE = 4;

export interface TransportRequest {
  url: URL;
  method: string;
  headers: Headers;
  body?: Uint8Array<ArrayBuffer>;
  signal: AbortSignal;
}
export interface TransportResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: AsyncIterable<Uint8Array> | null;
}
export type Transport = (request: TransportRequest) => Promise<TransportResponse>;
export interface WireRequest {
  url: string;
  method?: string;
  headers?: [string, string][];
  redirect?: string;
}
export interface WireResponse {
  status: number;
  statusText: string;
  url: string;
  redirected: boolean;
  headers: Record<string, string>;
  body: Uint8Array;
}

export class NetworkRefusal extends Error {}

const V4: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];
const number = (address: string) => address.split(".").reduce((value, part) => value * 256 + Number(part), 0);
const isV4 = (address: string) => /^\d+\.\d+\.\d+\.\d+$/.test(address);

export function isPublicAddress(address: string): boolean {
  if (isV4(address))
    return !V4.some(
      ([base, bits]) => Math.floor(number(address) / 2 ** (32 - bits)) === Math.floor(number(base) / 2 ** (32 - bits)),
    );
  if (!address.includes(":") || address.includes("%")) return false;
  const [first, second] = new URL(`http://[${address}]/`).hostname
    .slice(1, -1)
    .split(":")
    .map((part) => Number.parseInt(part || "0", 16));
  if ((first & 0xe000) !== 0x2000 || first === 0x2002) return false;
  if (first === 0x2001 && (second < 0x200 || second === 0xdb8)) return false;
  return !(first === 0x3fff && second < 0x1000);
}

function review(raw: string | URL, network: Network): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new NetworkRefusal(`"${raw}" is not a full URL, such as https://example.com/data`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new NetworkRefusal("only http and https URLs work here");
  if (url.username || url.password)
    throw new NetworkRefusal("a URL cannot carry a password; send an Authorization header");
  if (url.port) throw new NetworkRefusal("only the standard ports work here");
  url.hostname = url.hostname.replace(/\.$/, "");
  const host = url.hostname,
    literal = host.startsWith("[") ? host.slice(1, -1) : isV4(host) ? host : null;
  if (!network.allow.some((rule) => covers(rule, host)))
    throw new NetworkRefusal(`this box may not reach ${host}; it may reach ${network.allow.join(", ")}`);
  if (/(^|\.)(localhost|local|internal)$/.test(host) || (literal !== null && !isPublicAddress(literal)))
    throw new NetworkRefusal(`${host} is not on the public internet`);
  return url;
}

const RESERVED =
  /^(host|connection|transfer-encoding|content-length|accept-encoding|upgrade|te|trailer|expect|forwarded|proxy-.*|x-forwarded-.*|x-real-ip|cf-.*)$/;

async function collect(body: AsyncIterable<Uint8Array> | null): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.byteLength;
    if (size > RESPONSE_BYTES) throw new NetworkRefusal(`the response is larger than ${RESPONSE_BYTES / MB} MB`);
    chunks.push(chunk);
  }
  const result = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    result.set(chunk, at);
    at += chunk.byteLength;
  }
  return result;
}

function mask(bytes: Uint8Array, secret: string): void {
  const sought = new TextEncoder().encode(secret);
  for (let at = bytes.indexOf(sought[0]); at >= 0; at = bytes.indexOf(sought[0], at + 1)) {
    if (sought.every((byte, i) => bytes[at + i] === byte)) bytes.fill(42, at, at + sought.length);
  }
}
const spoken = (value: string) => [value, value.split(" ").at(-1)!].filter((part) => part.length >= 6);

export class Door {
  readonly records: RequestRecord[] = [];
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly network: Network | null,
    private readonly secrets: Secrets,
    private readonly transport: Transport,
    private readonly signal: AbortSignal,
    private readonly maximum = Infinity,
  ) {}

  async fetch(request: WireRequest, body?: Uint8Array): Promise<WireResponse> {
    if (!this.network) throw new NetworkRefusal("this box has no network");
    if (this.active >= AT_ONCE) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active++;
    try {
      return await this.send(this.network, request, body);
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  private async send(network: Network, request: WireRequest, body?: Uint8Array): Promise<WireResponse> {
    let method = (request.method ?? "GET").toUpperCase(),
      url = review(request.url, network);
    const headers = new Headers(request.headers);
    for (const name of headers.keys()) if (RESERVED.test(name)) headers.delete(name);
    if (body && body.byteLength > REQUEST_BYTES)
      throw new NetworkRefusal(`the request is larger than ${REQUEST_BYTES / MB} MB`);
    const timeout = AbortSignal.timeout(TIMEOUT_MS),
      signal = AbortSignal.any([timeout, this.signal]);
    for (let hop = 0; ; hop++) {
      if (!network.methods.includes(method))
        throw new NetworkRefusal(`this box may not send ${method}; it may send ${network.methods.join(", ")}`);
      if (this.records.length >= Math.min(REQUESTS, this.maximum))
        throw new NetworkRefusal(
          `this run already made its ${Math.min(REQUESTS, this.maximum)} requests, so this one was not sent; go on in another run`,
        );
      const record: RequestRecord = {
        method,
        url: url.href.slice(0, 2000),
        status: null,
        bytesIn: 0,
        bytesOut: body?.byteLength ?? 0,
      };
      this.records.push(record);
      try {
        const sent = new Headers(headers),
          hidden: string[] = [];
        if (url.protocol === "https:")
          for (const [rule, values] of Object.entries(this.secrets))
            if (covers(rule, url.hostname))
              for (const [name, value] of Object.entries(values)) {
                sent.set(name, value);
                hidden.push(...spoken(value));
              }
        const response = await this.transport({
          url,
          method,
          headers: sent,
          body: body as Uint8Array<ArrayBuffer> | undefined,
          signal,
        });
        record.status = response.status;
        const { location } = response.headers;
        const redirect =
          location !== undefined &&
          [301, 302, 303, 307, 308].includes(response.status) &&
          request.redirect !== "manual";
        const received = await collect(response.body);
        record.bytesIn = received.byteLength;
        for (const secret of hidden) {
          mask(received, secret);
          for (const [name, value] of Object.entries(response.headers))
            response.headers[name] = value.replaceAll(secret, "*".repeat(secret.length));
        }
        if (!redirect)
          return {
            status: response.status,
            statusText: response.statusText,
            url: url.href,
            redirected: hop > 0,
            headers: response.headers,
            body: received,
          };
        if (hop >= REDIRECTS || request.redirect === "error")
          throw new NetworkRefusal(`${url.host} redirected too many times`);
        const next = review(new URL(location, url), network);
        if (next.origin !== url.origin) for (const name of ["authorization", "cookie"]) headers.delete(name);
        if (response.status === 303 ? method !== "HEAD" : response.status < 303 && method === "POST") {
          method = "GET";
          body = undefined;
          headers.delete("content-type");
        }
        url = next;
      } catch (error) {
        record.error = timeout.aborted
          ? `${url.host} did not answer within ${TIMEOUT_MS / 1000} seconds`
          : error instanceof NetworkRefusal
            ? error.message
            : `${url.host}: ${(error as Error).message}`;
        throw new NetworkRefusal(record.error);
      }
    }
  }
}
