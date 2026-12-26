import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import https from "node:https";
import { Readable } from "node:stream";
import { test } from "node:test";
import { httpTool } from "../dist/http.js";
import { createTruman } from "../dist/node.js";

const api = "https://api.example.org";
const other = "https://files.example.org";
const get = (tool, request, signal = new AbortController().signal) =>
  tool.invoke({ url: api + "/data", method: "GET", headers: {}, ...request }, { runId: "test", signal });

// Capture resolved addresses, TLS identities and actual outgoing headers without sockets.
function transport(t, responses = [], resolve = async () => [{ address: "1.1.1.1", family: 4 }]) {
  const calls = [],
    lookups = [];
  t.mock.method(dns, "lookup", (hostname, options) => {
    lookups.push(hostname);
    assert.equal(options.all, true);
    return resolve(hostname);
  });
  t.mock.method(https, "request", (options, receive) => {
    calls.push(options);
    const req = new EventEmitter();
    req.end = () =>
      queueMicrotask(() => {
        const next = responses.shift();
        if (!next) return req.emit("error", new Error("unexpected HTTPS request"));
        if (next instanceof Error) return req.emit("error", next);
        const response = Object.assign(
          next.stream ?? Readable.from(next.chunks ?? [Buffer.from(next.body ?? "")]),
          {
            headers: next.headers ?? {},
            statusCode: next.status ?? 200,
            complete: next.complete ?? true,
          },
        );
        options.signal.addEventListener("abort", () => response.destroy(), { once: true });
        receive(response);
      });
    return req;
  });
  return { calls, lookups };
}

test("HTTP tools require explicit, exact HTTPS origins and safe credential headers", () => {
  for (const options of [
    {},
    { origins: [] },
    { origins: ["*"] },
    { origins: [api + "/docs"] },
    { origins: ["http://api.example.org"] },
    { origins: [api + ":8443"] },
    { origins: ["https://n:p@api.example.org"] },
    { origins: ["https://192.168.0.1"] },
    { origins: ["https://*.example.org"] },
    { publicInternet: "true" },
    { origins: [api], allowRedirects: true },
    { publicInternet: true, credentials: { [api]: { "api-key": "private" } } },
    { origins: [api], credentials: { [api]: { host: "elsewhere" } } },
    { origins: [api], credentials: { [api]: { authorization: "line\r\nbreak" } } },
    { origins: [api], timeoutMs: 0 },
    { origins: [api], maxConcurrent: 0 },
    { origins: [api], maxBytes: Infinity },
    { origins: [api], maxBytes: null },
  ])
    assert.throws(() => httpTool(options));
});

test("normal GET connects to the reviewed IP with the origin certificate identity", async (t) => {
  const data = Buffer.from("data 🐈");
  const { calls, lookups } = transport(t, [
    {
      chunks: [data.subarray(0, 6), data.subarray(6)],
      headers: { "content-type": "text/plain", "set-cookie": ["private"], "x-secret": "private" },
    },
  ]);
  const origins = [api];
  const tool = httpTool({ origins });
  origins.push(other);
  const answer = await get(tool, { url: api + "/report?id=1#private", headers: { Accept: "text/plain" } });
  assert.deepEqual(answer, {
    status: 200,
    url: api + "/report?id=1",
    headers: { "content-type": "text/plain" },
    body: "data 🐈",
  });
  await assert.rejects(get(tool, { url: other }), /Origin not allowed/);
  assert.deepEqual(lookups, ["api.example.org"]);
  assert.equal(calls.length, 1);
  const [req] = calls;
  assert.equal(req.hostname, "1.1.1.1");
  assert.equal(req.servername, "api.example.org");
  assert.equal(req.headers.host, "api.example.org");
  assert.equal(req.headers.accept, "text/plain");
  assert.equal(req.path, "/report?id=1");
  assert.equal(req.port, 443);
  assert.equal(req.agent, false);
  assert.equal(req.rejectUnauthorized, true);
});

test("guest origin, method and header violations fail before DNS or dispatch", async (t) => {
  const { calls, lookups } = transport(t);
  const tool = httpTool({ origins: [api] });
  for (const fields of [
    { url: "http://api.example.org" },
    { url: api + ".example.org" },
    { url: api + ":9000" },
    { url: "https://u:p@api.example.org" },
    { url: "/relative" },
    { url: "https://other.example.org" },
    { method: "POST" },
    { method: "TRACE" },
    { method: null },
    { headers: null },
    { body: "bad" },
    { headers: { accept: "bad\r\nnews" } },
    { headers: { accept: "a", Accept: "b" } },
    { headers: { accept: "a".repeat(9000) } },
    ...[
      "host",
      "authorization",
      "x-api-key",
      "cookie",
      "connection",
      "transfer-encoding",
      "content-length",
      "x-forwarded-for",
    ].map((name) => ({ headers: { [name]: "not permitted" } })),
  ])
    await assert.rejects(get(tool, fields));
  assert.deepEqual([calls, lookups], [[], []]);
});

test("public internet mode still denies private, transition, special-purpose and local addresses", async (t) => {
  const { calls, lookups } = transport(t);
  const tool = httpTool({ publicInternet: true });
  for (const host of [
    "localhost",
    "x.localhost",
    "x.local",
    "x.home.arpa",
    "intranet",
    "x.internal",
    "api.example.org.",
    "0.0.0.0",
    "127.0.0.1",
    "127.1",
    "10.0.0.1",
    "100.65.0.1",
    "168.63.129.16",
    "169.254.169.254",
    "172.31.255.255",
    "192.168.1.1",
    "198.18.0.1",
    "192.0.2.10",
    "224.0.0.1",
    "255.255.255.255",
    "[::1]",
    "[::]",
    "[fe80::1]",
    "[fc00::1]",
    "[::ffff:127.0.0.1]",
    "[64:ff9b::1]",
    "[2001:db8::1]",
    "[2002::1]",
    "[3fff::1]",
    "[ff02::1]",
  ])
    await assert.rejects(get(tool, { url: "https://" + host }), /Non-public|public hostname/);
  assert.deepEqual([calls, lookups], [[], []]);
});

test("credentials are scoped, obvious echoes redacted, all headers dropped across origins", async (t) => {
  const secret = "fixture-credential";
  const trace = transport(t, [
    { status: 302, headers: { location: "/page" } },
    { status: 301, headers: { location: other + "/page" } },
    { status: 307, headers: { location: api + "/page" } },
    { body: "done" },
    { headers: { etag: secret, "set-cookie": secret }, body: "Bearer " + secret + " abc " + secret },
  ]);
  const credentials = { [api]: { Authorization: "Bearer " + secret }, [other]: { "x-api-key": "other" } };
  const tool = httpTool({ origins: [api, other], credentials });
  assert.ok(!tool.description.includes(secret));
  credentials[api].Authorization = "changed";
  assert.equal((await get(tool, { headers: { accept: "text/plain" } })).body, "done");
  const [first, same, cross, back] = trace.calls;
  for (const req of [first, same]) {
    assert.equal(req.headers.authorization, "Bearer " + secret);
    assert.equal(req.headers.accept, "text/plain");
  }
  for (const req of [cross, back]) {
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.accept, undefined);
    assert.equal(req.headers["x-api-key"], undefined);
  }
  const echo = await get(tool);
  assert.deepEqual(echo.headers, { etag: "*" });
  assert.equal(echo.body, "* abc *");
});

test("all DNS answers must be public and redirects are reauthorized and resolved again", async (t) => {
  let i = 0;
  const { calls, lookups } = transport(
    t,
    [
      { status: 302, headers: { location: "/second" } },
      { status: 302, headers: { location: other } },
      { status: 302, headers: { location: "https://127.0.0.1" } },
      { status: 302, headers: { location: "/?token=fixture-key" } },
    ],
    async () => {
      i++;
      const safe = { address: "2606:4700:4700::1111", family: 6 };
      if (i === 1) return [];
      if (i === 2) return [safe, { address: "192.168.1.1", family: 4 }];
      if (i === 4) return [{ address: "::1", family: 6 }];
      return [safe];
    },
  );
  const tool = httpTool({ origins: [api], credentials: { [api]: { "api-key": "fixture-key" } } });
  for (let n = 0; n < 3; n++) await assert.rejects(get(tool), /DNS answer denied/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].hostname, "2606:4700:4700::1111");
  await assert.rejects(get(tool), /Origin not allowed/);
  await assert.rejects(get(tool), /Non-public address/);
  await assert.rejects(get(tool), /Protected credential/);
  assert.equal(calls.length, 4);
  assert.equal(lookups.length, 7);
});

test("bounded HTTP bodies, errors and HEAD responses", async (t) => {
  const { calls } = transport(t, [
    { status: 303, headers: { location: "/second" } },
    { status: 308, headers: { location: "/third" } },
    { headers: { "content-length": "99999" } },
    { chunks: [Buffer.from("ab"), Buffer.from("cde")] },
    { chunks: [Buffer.from([255])] },
    { headers: { "content-encoding": "gzip" } },
    { headers: { "content-type": "text/plain; charset=iso-8859-1" } },
    { complete: false },
    new Error("internal private info"),
    { status: 200, headers: { "content-length": "1000000" } },
    { status: 404, body: "abcd" },
  ]);
  const tool = httpTool({ origins: [api], maxRedirects: 1, maxBytes: 4 });
  for (const reason of [
    /Too many redirects/,
    /too large/,
    /too large/,
    /UTF-8/,
    /uncompressed/,
    /UTF-8/,
    /Incomplete/,
  ])
    await assert.rejects(get(tool), reason);
  await assert.rejects(
    get(tool),
    (e) => /HTTPS request failed/.test(e.message) && !e.message.includes("private info"),
  );
  const head = await get(tool, { method: "HEAD" });
  assert.equal(calls.at(-1).method, "HEAD");
  assert.equal(head.body, "");
  assert.equal(head.headers["content-length"], "1000000");
  const missing = await get(tool);
  assert.equal(missing.status, 404);
  assert.equal(missing.body, "abcd");
});

test("a cancelled DNS lookup cannot dispatch later and the concurrency budget is released", async (t) => {
  const pending = Promise.withResolvers();
  const transportStarted = Promise.withResolvers();
  const { calls } = transport(t, [], async () => {
    transportStarted.resolve();
    return pending.promise;
  });
  const tool = httpTool({ origins: [api], maxConcurrent: 1 });
  const controller = new AbortController();
  const running = get(tool, {}, controller.signal);
  await transportStarted.promise;
  await assert.rejects(get(tool), /Too many concurrent/);
  controller.abort();
  await assert.rejects(running, { name: "AbortError" });
  await assert.rejects(get(tool, {}, controller.signal), { name: "AbortError" });
  pending.resolve([{ address: "1.1.1.1", family: 4 }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, []);
});

test("a stalled response stream is aborted when the request deadline expires", async (t) => {
  const stream = new Readable({ read() {} });
  const { calls } = transport(t, [{ stream }]);
  const tool = httpTool({ origins: [api], timeoutMs: 20 });
  await assert.rejects(get(tool), { name: "TimeoutError" });
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(stream.destroyed, true);
});

test("the real script engine sees only a redacted response and cannot widen its network grant", async (t) => {
  const secret = "private-bearer-value";
  const { calls } = transport(t, [{ body: JSON.stringify({ secret, count: 42 }) }]);
  const tools = {
    fetch: httpTool({ origins: [api], credentials: { [api]: { authorization: "Bearer " + secret } } }),
  };
  const host = await createTruman({ workers: 1 });
  t.after(() => host.close());
  assert.throws(() => host.sandbox({ tools, policy: { localOnly: true } }), /nonlocal/);
  const sandbox = host.sandbox({ tools });
  assert.ok(!sandbox.manual().includes(secret));
  const result = await sandbox.evaluate(
    'const r = await fetch("https://api.example.org/data"); console.log(await r.json())',
  );
  assert.deepEqual(JSON.parse(result.output), { secret: "*", count: 42 });
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0].ok, true);
  assert.ok(!JSON.stringify(result).includes(secret));
  await assert.rejects(sandbox.evaluate('await fetch("https://elsewhere.example.org")'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.authorization, "Bearer " + secret);
});
