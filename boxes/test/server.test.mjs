import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { BoxClient, BoxServiceError } from "../dist/client.js";
import { startBoxServer } from "../dist/server.js";

const token = () => randomBytes(32).toString("base64url");
const rejection = (status, code) => (error) =>
  error instanceof BoxServiceError && error.status === status && error.code === code;
function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), "truman-service-"));
  const credentials = { a: token(), b: token() };
  const handles = [];
  t.after(async () => {
    for (const server of handles) await server.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    credentials,
    async start(options = {}) {
      const server = await startBoxServer({ directory, credentials, ...options });
      handles.push(server);
      const client = (tenant) => new BoxClient({ url: server.url, token: credentials[tenant] });
      return { ...server, a: client("a"), b: client("b") };
    },
  };
}

test("authenticated workspaces are private, persistent, and forget failed writes", async (t) => {
  const fixture = setup(t);
  const first = await fixture.start();
  assert.match(first.url, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
  await assert.rejects(fixture.start(), /already in use/);
  await assert.rejects(
    new BoxClient({ url: first.url, token: token() }).open("demo"),
    rejection(401, "UNAUTHORIZED"),
  );
  const a = await first.a.open("demo"),
    b = await first.b.open("demo");
  await a.write("input", "42");
  await a.write("assets/raw", new Uint8Array([1, 0, 255]));
  await a.save("initial");
  const run = await a.run('write("result", Number(read("input")) * 2); console.log(read("result"));');
  assert.equal(run.output, "84");
  assert.equal(run.decision.target, "server");
  assert.equal(run.decision.local, true);
  assert.deepEqual(await a.read("assets/raw"), new Uint8Array([1, 0, 255]));
  await assert.rejects(a.run('write("result", "tampered"); throw Error("private");'), rejection(422, "RUN_FAILED"));
  assert.equal(await a.readText("result"), "84");
  await assert.rejects(a.run('await fetch("https://test.invalid")'), rejection(422, "RUN_FAILED"));
  assert.deepEqual(await b.list(), []);
  await assert.rejects(b.read("input"), rejection(404, "NOT_FOUND"));
  await b.write("input", "other tenant");
  await first.close();

  const restarted = await fixture.start();
  const old = await restarted.a.open("demo");
  assert.equal(await old.readText("result"), "84");
  await old.restore("initial");
  await old.discard("initial");
  await assert.rejects(old.restore("initial"), rejection(404, "NOT_FOUND"));
  assert.deepEqual(await old.list(), [
    { path: "assets/raw", size: 3 },
    { path: "input", size: 2 },
  ]);
  await old.destroy();
  assert.deepEqual(readdirSync(join(fixture.directory, "a")), []);
  await assert.rejects(old.run("console.log(1)"), rejection(404, "NOT_FOUND"));
  assert.deepEqual(await (await restarted.a.open("demo")).list(), []);
  assert.equal(await (await restarted.b.open("demo")).readText("input"), "other tenant");
});

test("Box service rejects overrides, malformed input, unsafe paths and quota overflow", async (t) => {
  const fixture = setup(t);
  const { a, url } = await fixture.start({
    maxBodyBytes: 120,
    maxBoxesPerTenant: 1,
    limits: { storageBytes: 4, maxFiles: 1, outputBytes: 3, fuel: 1_000_000 },
  });
  const box = await a.open("one");
  await assert.rejects(a.open("two"), rejection(429, "BOX_LIMIT"));
  await assert.rejects(a.open("../bad"), /Invalid Box name/);
  await assert.rejects(box.write("large", "hello"), rejection(413, "QUOTA"));
  await assert.rejects(box.write("/absolute", "x"), rejection(400, "INVALID"));
  await assert.rejects(box.write("too-big", "x".repeat(300)), rejection(413, "TOO_LARGE"));
  await box.write("data", "ok");
  await assert.rejects(box.write("empty", ""), rejection(413, "QUOTA"));
  await assert.rejects(box.run('console.log("abcd")'), rejection(422, "RUN_FAILED"));
  await assert.rejects(box.run("while (true) {}"), rejection(422, "RUN_FAILED"));
  const post = (action, raw, contentType = "application/json") =>
    fetch(url + "/v1/boxes/one/" + action, {
      method: "POST",
      headers: { authorization: "Bearer " + fixture.credentials.a, "content-type": contentType },
      body: raw,
    });
  for (const [action, raw, status, type] of [
    ["run", "{", 400],
    ["run", "null", 400],
    ["run", "[]", 400],
    ["run", "{}", 400],
    ["run", '{"code":"1","limits":{}}', 400],
    ["run", '{"code":"1","tools":["fetch"]}', 400],
    ["run", '{"code":"1","tenant":"b"}', 400],
    ["write", '{"path":"x","data":"!!"}', 400],
    ["run", '{"code":"1"}', 415, "text/plain"],
    ["read", Uint8Array.of(255), 400],
    ["constructor", "{}", 404],
    ["list?tenant=b", "{}", 404],
  ]) {
    const response = await post(action, raw, type);
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const text = await response.text();
    assert.ok(!text.includes(fixture.credentials.a));
    assert.ok(!text.includes(fixture.directory));
  }
  assert.equal(await box.readText("data"), "ok");
  await box.destroy();
  assert.deepEqual(await (await a.open("two")).list(), []);
});

test("all operations on a Box serialize across requests with no lost increments", async (t) => {
  const { a } = await setup(t).start({ capacity: 12 });
  const box = await a.open("counter");
  await box.write("value", "0");
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      box.run('write("value", Number(read("value")) + 1); console.log(read("value"));'),
    ),
  );
  assert.deepEqual(results.map((r) => Number(r.output)).sort(), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(await box.readText("value"), "8");
});

test("stateless evaluation gets only input.json and leaves no durable data or interpreter state", async (t) => {
  const fixture = setup(t);
  const { a, b, url } = await fixture.start({ maxBoxesPerTenant: 1 });
  const box = await a.open("private");
  await box.write("input.json", "persistent data");
  await box.write("secret", "tenant-owned");
  const input = { z: 7, a: [true, null, "日"] };
  const code = 'write("secret", "ephemeral"); globalThis.leak = true; console.log(read("input.json"));';
  await assert.rejects(
    new BoxClient({ url, token: token() }).evaluate({ code, input }),
    rejection(401, "UNAUTHORIZED"),
  );
  assert.deepEqual(await a.evaluate({ code, input }), { output: JSON.stringify(input) });
  assert.deepEqual(
    await a.evaluate({
      code: 'console.log(typeof globalThis.leak, list(), read("input.json"))',
      input: null,
    }),
    { output: 'undefined [{"path":"input.json","size":4}] null' },
  );
  for (const code of ['read("secret")', 'await fetch("https://api.example.org")', 'await call("other", {})'])
    await assert.rejects(a.evaluate({ code, input }), rejection(422, "RUN_FAILED"));
  assert.equal(await box.readText("secret"), "tenant-owned");
  assert.equal(await box.readText("input.json"), "persistent data");
  assert.deepEqual(await b.evaluate({ code, input: 42 }), { output: "42" });
  assert.deepEqual(readdirSync(join(fixture.directory, "b")), []);
  const response = await fetch(url + "/v1/evaluate", {
    method: "POST",
    headers: { authorization: "Bearer " + fixture.credentials.a, "content-type": "application/json" },
    body: JSON.stringify({ code: 'throw Error(read("input.json"))', input: "do not disclose" }),
  });
  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), { error: "RUN_FAILED" });
});

test("evaluation enforces the exact wire shape, request cap, file, output and fuel budgets", async (t) => {
  const fixture = setup(t);
  const { a, url } = await fixture.start({
    maxBodyBytes: 128,
    limits: { outputBytes: 2, storageBytes: 8, maxFiles: 1, fuel: 1_000_000 },
  });
  const code = "console.log(42)";
  assert.deepEqual(await a.evaluate({ code, input: "123456" }), { output: "42" });
  await assert.rejects(a.evaluate({ code, input: "1234567" }), rejection(413, "QUOTA"));
  await assert.rejects(a.evaluate({ code, input: "x".repeat(100) }), rejection(413, "TOO_LARGE"));
  await assert.rejects(a.evaluate({ code, input: "x".repeat(1024 * 1024) }), RangeError);
  for (const code of ['write("other", "x")', 'console.log("abc")', "for (;;) {}"])
    await assert.rejects(a.evaluate({ code, input: null }), rejection(422, "RUN_FAILED"));
  for (const body of [
    "null",
    "{}",
    '{"code":"x"}',
    '{"code":" ","input":null}',
    '{"code":"x","input":1e999}',
    ...[{ box: "private" }, { tools: ["fetch"] }, { tenant: "other" }, { limits: {} }, { files: [] }].map((extra) =>
      JSON.stringify({ code, input: null, ...extra }),
    ),
  ]) {
    const response = await fetch(url + "/v1/evaluate", {
      method: "POST",
      headers: { authorization: "Bearer " + fixture.credentials.a, "content-type": "application/json" },
      body,
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "INVALID" });
  }
});

test("stateless service caps the full JSON request at 1 MiB even when the Box API permits more", async (t) => {
  const fixture = setup(t);
  const { url } = await fixture.start({ maxBodyBytes: 4 * 1024 * 1024 });
  const req = request(url + "/v1/evaluate", {
    method: "POST",
    headers: {
      authorization: "Bearer " + fixture.credentials.a,
      "content-type": "application/json",
      "content-length": 1024 * 1024 + 1,
    },
  });
  const response = once(req, "response");
  req.flushHeaders();
  const [res] = await response;
  res.resume();
  assert.equal(res.statusCode, 413);
  req.destroy();
});

test("evaluation cancellation works before dispatch and while running", async (t) => {
  const { a } = await setup(t).start();
  const script = { code: "for (;;) {}", input: null };
  await assert.rejects(a.evaluate(script, AbortSignal.abort()), { name: "AbortError" });
  const stop = new AbortController();
  const pending = a.evaluate(script, stop.signal);
  setTimeout(() => stop.abort(), 10);
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(await a.evaluate({ code: "console.log(1)", input: false }), { output: "1" });
});

test("in-flight limit covers slow request bodies and shutdown closes incomplete callers", async (t) => {
  const fixture = setup(t);
  const service = await fixture.start({ capacity: 1 });
  const slow = request(service.url + "/v1/boxes/slow/open", {
    method: "POST",
    headers: {
      authorization: "Bearer " + fixture.credentials.a,
      "content-type": "application/json",
      "content-length": 2,
      expect: "100-continue",
    },
  });
  slow.on("error", () => {});
  const ready = once(slow, "continue");
  slow.flushHeaders();
  await ready;
  await assert.rejects(service.a.open("wontrun"), rejection(503, "BUSY"));
  await service.close();
  slow.destroy();
  const next = await fixture.start();
  assert.equal((await (await next.a.open("works")).run("console.log(42)")).output, "42");
});

test("client cancellation does not commit staged state or leave a poisoned worker", async (t) => {
  const { a } = await setup(t).start();
  const box = await a.open("cancel");
  const controller = new AbortController();
  const pending = box.run('write("never","committed");for (;;) {}', { signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(await box.list(), []);
  assert.equal((await box.run("console.log(42)")).output, "42");
});

test("private service validates credentials and origins before access", async (t) => {
  const fixture = setup(t);
  for (const credentials of [
    {},
    { a: "" },
    { a: "short" },
    { "not-valid!": token() },
    { a: fixture.credentials.a, b: fixture.credentials.a },
  ]) {
    await assert.rejects(fixture.start({ credentials }), /tenant/);
  }
  await assert.rejects(fixture.start({ tools: { fetch: {} } }), /Unknown/);
  await assert.rejects(fixture.start({ limits: { maxCalls: 2 } }), /tools/);
  for (const url of [
    "http://example.org",
    "https://api.example.org/subpath",
    "https://u:p@api.example.org",
    "http://127.0.0.1.example.org",
    "https://api.example.org?key=x",
    "http://localhost",
  ]) {
    assert.throws(() => new BoxClient({ url, token: token() }), /Box URL/);
  }
  const realToken = token();
  const client = new BoxClient({ url: "https://api.example.org", token: realToken });
  assert.ok(!JSON.stringify(client).includes(realToken));
  let seen;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    seen = { url, opts };
    return Response.json({ value: null });
  });
  await client.open("demo");
  assert.ok(!seen.url.includes(realToken));
  assert.equal(seen.opts.redirect, "error");
  assert.equal(seen.opts.credentials, "omit");
  assert.equal(seen.opts.headers.authorization, "Bearer " + realToken);
});

test("evaluation client posts exactly the request and rejects unexpected response fields", async (t) => {
  const url = "https://api.example.org",
    key = token();
  const client = new BoxClient({ url, token: key });
  const job = { code: "console.log(42)", input: ["é", true, null] };
  let value = { output: "42" };
  t.mock.method(globalThis, "fetch", async (path, options) => {
    assert.equal(path, url + "/v1/evaluate");
    assert.equal(options.method, "POST");
    assert.equal(options.headers.authorization, "Bearer " + key);
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    assert.equal(new TextDecoder().decode(options.body), JSON.stringify(job));
    return Response.json({ value });
  });
  assert.deepEqual(await client.evaluate(job), { output: "42" });
  value = { output: "42", files: [] };
  await assert.rejects(client.evaluate(job), /Invalid Box evaluation response/);
});

test("standalone service fails without printing invalid credential material", async () => {
  const confidential = token();
  const script = fileURLToPath(new URL("../dist/serve.js", import.meta.url));
  const child = spawn(process.execPath, [script], {
    env: { TRUMAN_BOX_DIR: "unused", TRUMAN_BOX_CREDENTIALS: confidential },
  });
  let messages = "";
  child.stderr.on("data", (chunk) => {
    messages += chunk;
  });
  child.stdout.on("data", (chunk) => {
    messages += chunk;
  });
  const [code] = await once(child, "close");
  assert.equal(code, 1);
  assert.match(messages, /TRUMAN_BOX_CREDENTIALS/);
  assert.ok(!messages.includes(confidential));
});

test(
  "standalone service releases its lease on SIGTERM and preserves committed files",
  { timeout: 20_000 },
  async (t) => {
    const fixture = setup(t);
    const script = fileURLToPath(new URL("../dist/serve.js", import.meta.url));
    const child = spawn(process.execPath, [script], {
      env: {
        TRUMAN_BOX_DIR: fixture.directory,
        TRUMAN_BOX_PORT: "0",
        TRUMAN_BOX_CREDENTIALS: JSON.stringify(fixture.credentials),
      },
      signal: t.signal,
    });
    let messages = "";
    child.stdout.on("data", (chunk) => {
      messages += chunk;
    });
    child.stderr.on("data", (chunk) => {
      messages += chunk;
    });
    const closed = once(child, "close");
    try {
      const lines = createInterface({ input: child.stdout });
      const first = await lines[Symbol.asyncIterator]().next();
      const url = first.value?.match(/http:\/\/127\.0\.0\.1:\d+$/)?.[0];
      assert.ok(url);
      const box = await new BoxClient({ url, token: fixture.credentials.a }).open("cli");
      await box.run('write("answer", "42")');
    } finally {
      child.kill("SIGTERM");
      const [code] = await closed;
      assert.equal(code, 0);
    }
    assert.ok(!messages.includes(fixture.credentials.a));
    assert.ok(!messages.includes(fixture.credentials.b));
    const reopened = await fixture.start();
    assert.equal(await (await reopened.a.open("cli")).readText("answer"), "42");
  },
);
