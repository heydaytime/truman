import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Truman, TrumanError } from "../dist/index.js";

const dist = new URL("../dist/", import.meta.url);

const seen = {};
export function site(where, { method, url, headers, body }) {
  const { pathname, hostname } = url;
  if (pathname === "/echo" && headers.authorization) seen[where] ??= headers.authorization;
  if (pathname === "/echo")
    return {
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        method,
        host: hostname,
        auth: headers.authorization ?? null,
        type: headers["content-type"] ?? null,
        body: body.toString(),
      }),
    };
  if (pathname === "/away") return { status: 302, headers: { location: "https://other.test/echo" }, body: "" };
  if (pathname === "/inside") return { status: 302, headers: { location: "http://169.254.169.254/latest" }, body: "" };
  if (pathname === "/large") return { status: 200, headers: {}, body: Buffer.alloc(17 * 1024 ** 2) };
  if (pathname === "/bytes") return { status: 200, headers: {}, body: Buffer.from([0, 255, 1, 254]) };
  return { status: 404, headers: {}, body: "nothing here" };
}

export async function onNode(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "truman-test-"));
  const server = http
    .createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { status, headers, body } = site("node", {
        method: request.method,
        url: new URL(request.url, `https://${request.headers.host}`),
        headers: request.headers,
        body: Buffer.concat(chunks),
      });
      response.writeHead(status, headers).end(body);
    })
    .listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const make = () => new Truman({ dir, cores: 2, hosts: { "api.test": origin, "other.test": origin }, ...options });
  const host = {
    truman: make(),
    dir,
    seen: () => seen.node,
    async reopen() {
      await host.truman.close();
      host.truman = make();
    },
    async close() {
      await host.truman.close();
      server.close();
      server.closeAllConnections();
      await rm(dir, { recursive: true, force: true });
    },
  };
  return host;
}

const pack = (_, value) => (value instanceof Uint8Array ? { $bytes: Buffer.from(value).toString("base64") } : value);
const unpack = (_, value) =>
  value?.$bytes !== undefined ? new Uint8Array(Buffer.from(value.$bytes, "base64")) : value;
const relay = `
  import { Buffer } from "node:buffer";
  import { Truman, TrumanError } from "./cloudflare.js";
  export { TrumanObject } from "./cloudflare.js";
  const pack = ${pack}, unpack = ${unpack};
  export default { async fetch(request, env) {
    const { target, args } = JSON.parse(await request.text(), unpack);
    try { return new Response(JSON.stringify({ value: await new Truman(env.TRUMAN).host[target](...args) }, pack)); }
    catch (error) { return new Response(JSON.stringify({ code: error.code, message: error.message, stack: error.stack })); }
  } };`;
const Fleet = Object.getPrototypeOf(Truman);
function through(url) {
  const call =
    (target) =>
    async (...args) => {
      const response = await fetch(url, { method: "POST", body: JSON.stringify({ target, args }, pack) }),
        text = await response.text();
      if (!response.ok) throw new Error(`${response.status} ${text.slice(0, 500)}`);
      const { value, code, message, stack } = JSON.parse(text, unpack);
      if (message !== undefined) throw code ? new TrumanError(code, message) : new Error(stack);
      return value;
    };
  return new Fleet({ registry: call("registry"), box: call("box") });
}

export async function onWorkerd() {
  const { Miniflare, Response } = await import("miniflare");
  const mf = new Miniflare({
    modules: [
      { type: "ESModule", path: "worker.js", contents: relay },
      { type: "ESModule", path: "cloudflare.js", contents: await readFile(new URL("cloudflare.js", dist), "utf8") },
      { type: "CompiledWasm", path: "quickjs.wasm", contents: await readFile(new URL("quickjs.wasm", dist)) },
    ],
    compatibilityDate: "2026-07-01",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: { TRUMAN: { className: "TrumanObject", useSQLite: true } },
    async outboundService(request) {
      const { status, headers, body } = site("workerd", {
        method: request.method,
        url: new URL(request.url),
        headers: Object.fromEntries(request.headers),
        body: Buffer.from(await request.arrayBuffer()),
      });
      return new Response(body, { status, headers });
    },
  });
  const url = await mf.ready;
  return { truman: through(url), seen: () => seen.workerd, close: () => mf.dispose() };
}
