import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { execute } from "../dist/runtime/quickjs.js";
import { guestSource } from "../dist/runtime/guest.js";
import { runInNewContext } from "node:vm";

const wasm = await WebAssembly.compile(await readFile(new URL("../vendor/quickjs/quickjs.wasm", import.meta.url)));
const utf8 = new TextEncoder();
const text = bytes => new TextDecoder().decode(bytes);
const limits = {
  memoryMiB: 16, timeoutMs: 5_000, fuel: 80_000_000, outputBytes: 4_096,
  storageBytes: 1 << 20, maxCalls: 8, maxToolBytes: 16_384,
};
function run(code, options = {}) {
  return execute(wasm, {
    code, files: options.files ?? new Map(), tools: options.tools ?? [], limits: { ...limits, ...options.limits },
  }, options.call ?? (async () => assert.fail("unexpected tool invocation")));
}

test("QuickJS keeps staged changes isolated and scripts can calculate over multiple inputs", async () => {
  const files = new Map([
    ["inputs/1", utf8.encode("region,cases\nnorth,20\nsouth,22\n")],
    ["inputs/2", Uint8Array.of(0, 255, 1)],
  ]);
  const first = await run(`
    const rows = read("inputs/1", {from: 2, lines: 2}).split("\\n").map(row => row.split(","));
    console.log(rows.reduce((sum, [, n]) => sum + Number(n), 0));
    write("table.json", {columns: ["Region", "Cases"], rows});
    const bytes = read("inputs/2", {bytes: true});
    bytes[1] = 99;
    write("data", bytes.subarray(1));
    write("data", new Uint8Array([7]).buffer, {append: true});
    remove("inputs/2");
    write("note", "hé");
    write("note", "🚞", {append: true});
    edit("note", "hé", "hello");
    globalThis.flag = 17;
  `, { files });
  assert.equal(first.output, "42");
  assert.deepEqual(JSON.parse(text(first.files.get("table.json"))).rows, [["north", "20"], ["south", "22"]]);
  assert.equal(text(first.files.get("note")), "hello🚞");
  assert.deepEqual(first.files.get("data"), Uint8Array.of(99, 1, 7));
  assert.equal(first.files.has("inputs/2"), false);
  assert.deepEqual(files.get("inputs/2"), Uint8Array.of(0, 255, 1));
  assert.equal(files.size, 2);
  assert.ok(first.fuelUsed > 0 && first.fuelUsed < limits.fuel);
  assert.equal((await run('console.log(typeof flag,typeof process,typeof require,typeof WebAssembly, list().length)')).output,
    "undefined undefined undefined undefined 0");
  await assert.rejects(run('write("inputs/1", "corrupt"); throw Error("failed")', { files }), /failed/);
  assert.match(text(files.get("inputs/1")), /north/);
});

test("Common guest source agrees across fresh QuickJS and V8 realms", async () => {
  // This comparison runs only the fixture below. node:vm is not a security boundary.
  const code = `
    write("a/1.txt", "sale\\nSale");
    write("a/b/2.txt", new TextEncoder().encode("🇮🇳"));
    write("3.txt", "");
    write("named.txt", read("a/b/2.txt"));
    console.log(list("a"), find("**/*.txt"), find("a/?.txt"), grep(/SALE/ig,"a"));
    console.log(await call("echo", {nested:[1,true,null]}));
    console.log(new TextDecoder().decode(read("a/b/2.txt",{bytes:true})));
    write("n", "these are the days");
    edit("n", "the", "$&", {all: true});
    console.log(read("n"));
  `;
  const call = async (_, v) => v;
  const files = new Map(), tools = ["echo"];
  const expected = await run(code, { tools, call });
  const result = await runInNewContext(
    "(async () => { const finish = (" + guestSource + ")(request, invoke); await (async () => {" +
      code + "})(); return finish(); })()",
    { request: { files, limits, tools }, invoke: call, TextEncoder, TextDecoder },
  );
  assert.equal(result.output, expected.output);
  assert.deepEqual([...result.files].map(([name, bytes]) => [name, Array.from(bytes)]),
    [...expected.files].map(([name, bytes]) => [name, Array.from(bytes)]));
  assert.match(result.output, /🇮🇳/);
  assert.match(result.output, /\$&se are \$& days/);
});

test("Guest validates workspace paths and folder boundaries", async () => {
  for (const path of ["", "bad/", "..", "foo/../../file", "/etc/passwd", "a//b", "a/./b", "a\\b",
    "D:/a", "bad\0path", "\ud800", "💡".repeat(257)]) {
    await assert.rejects(run('write(' + JSON.stringify(path) + ', "a")'), /canonical relative workspace path/);
  }
  await assert.rejects(run('write("a","");write("a/child","")'), /file and a folder/);
  await assert.rejects(run('write("a/child","");write("a","")'), /file and a folder/);
  await assert.rejects(run('read("none")'), /No file/);
  await assert.rejects(run('write("a","xx");edit("a","x","X")'), /occurs more than once/);
  await assert.rejects(run('write("a","x");edit("a","other","X")'), /not found/);
  const ok = await run('write("a",new Uint8Array());console.log(read("a",{bytes:true}).length)');
  assert.equal(ok.output,"0");
});

test("Meter and memory failures stop synchronous and async loops without poisoning the next run", async () => {
  for (const code of [
    "while (true) {}",
    "for (;;) { try { while (true) {} } catch {} }",
    "for (;;) await Promise.resolve()",
    'const v = new Uint8Array(20000); for (;;) v.fill(0)',
  ]) {
    await assert.rejects(run(code, { limits: { fuel: 1_000_000 } }), /Fuel exhausted/);
  }
  await assert.rejects(run("new Uint8Array(32 * 1024 * 1024)"), /memory limit/);
  await assert.rejects(run("console.log(1)", {limits: {fuel:0}}), /fuel/);
  await assert.rejects(run("console.log(1)", {limits: {timeoutMs:-1}}), /timeoutMs/);
  await assert.rejects(run("console.log(1)", {limits: {memoryMiB:NaN}}), /memoryMiB/);
  assert.equal((await run("console.log(42)")).output, "42");
});

test("Quotas count bytes and cannot be neutralized by catching a guest exception", async () => {
  const four = { limits: { storageBytes: 4, outputBytes: 4 } };
  assert.equal((await run('write("x","💡");console.log(read("x"))', four)).output, "💡");
  await assert.rejects(run('try{write("x","💡a")}catch{}', four), /Storage limit/);
  await assert.rejects(run('try{console.log("💡");console.log("")}catch{}', four), /Output limit/);
  await assert.rejects(run('write("a","aaa");write("a","bb",{append:true})', four), /Storage limit/);
  await assert.rejects(run('write("a","");write("b","")', {limits: {maxFiles:1}}), /file count limit/);
  await assert.rejects(run('write("a","")', {limits: {maxFiles:0}}), /file count limit/);
  await assert.rejects(run('', {files:new Map([["a",new Uint8Array()]]), limits:{maxFiles:0}}), /file count limit/);
  const ok = await run('write("a","1234");remove("a");write("b","1234")', four);
  assert.equal(ok.files.size, 1);
});

test("Only granted tools can run, and inputs and outputs cross as bounded JSON", async () => {
  const calls = [];
  const tools = ["add", "fetch"];
  const call = async (name, input) => {
    calls.push([name, input]);
    if (name === "fetch") return { status: 200, headers: { "Content-Type": "application/json" }, body: '{"n":42}' };
    return input.a + input.b;
  };
  await assert.rejects(run('await call("any", 2)', { tools, call }), /not granted/);
  await assert.rejects(run('await fetch("https://test.invalid")', { call }), /not granted/);
  await assert.rejects(run('await fetch("https://test.invalid",{method:"POST"})', { tools, call }), /GET and HEAD/);
  await assert.rejects(run('await call("add","long")', { tools, call, limits: {maxToolBytes:4} }), /payload limit/);
  assert.equal(calls.length, 0);
  const result = await run(`
    const res = await fetch("https://test.invalid/", {headers: { "X-Test":"A" }});
    console.log(res.ok, res.status, res.headers.get("CONTENT-Type"), (await res.json()).n);
    console.log(await call("add",{a:20,b:22}));
  `, { tools, call });
  assert.equal(result.output, "true 200 application/json 42\n42");
  assert.deepEqual(calls, [
    ["fetch", { url:"https://test.invalid/", method:"GET", headers:{"x-test":"A"} }],
    ["add", {a:20,b:22}],
  ]);
  await assert.rejects(run('await call("add", null)', {
    tools, call: async () => "too long", limits: {maxToolBytes: 4},
  }), /payload limit/);
  await assert.rejects(run('await call("add");await call("add")', {
    tools, call: async () => 1, limits: {maxCalls:1},
  }), /call limit/);
  const failed = await run('try{await call("add")}catch(e){console.log(e.message)}',
    {tools, call: async () => { throw new Error("host credential"); }});
  assert.equal(failed.output, "Tool call failed");
});

test("Outstanding and abandoned promises fail without reporting a successful result", async () => {
  const tools = ["wait"];
  const call = async () => new Promise(() => {});
  await assert.rejects(run('await call("wait")', { tools, call, limits:{timeoutMs:100} }), /timed out/);
  await assert.rejects(run('call("wait")', {tools, call}), /Pending tool/);
  await assert.rejects(run('await new Promise(() => {})'), /Unresolved promise/);
  await assert.rejects(run('Promise.reject("stop")'), /Unhandled promise rejection/);
  await assert.rejects(run('throw new Error("script failed")'), /script failed/);
  await assert.rejects(run('const = syntax'), /unexpected|expect|invalid/i);
});

test("Concurrent runs of the same compiled module keep tools, memory and files private", async () => {
  const results = await Promise.all(Array.from({length:6}, (_, i) => run(`
    globalThis.who = ${i};
    const values = await Promise.all([call("echo","a"), call("echo","b")]);
    write("data", values.join("") + who);
    console.log(read("data"));
  `, { tools:["echo"], call: async (_, value) => {
    await new Promise(resolve => setTimeout(resolve, value === "a" ? 15 : 1));
    return value + i;
  } })));
  assert.deepEqual(results.map(r => r.output), ["a0b00", "a1b11", "a2b22", "a3b33", "a4b44", "a5b55"]);
});

test("Unmetered modules are refused before execution", async () => {
  const module = await WebAssembly.compile(Uint8Array.from([0,97,115,109,1,0,0,0]));
  await assert.rejects(execute(module, { limits, code:"", files:new Map(), tools:[] }, async () => null), /metered/);
});

test("QuickJS matches a strict async function body and restores fresh entropy", async () => {
  const code = String.raw`
    console.log(this === undefined);
    console.log(new TextDecoder().decode(new TextEncoder().encode("a\uDFFFb")));
    try { new TextDecoder("utf-8", {fatal:true}).decode(Uint8Array.of(255)); }
    catch (error) { console.log(error.message); }
    const numbers = Array.from({length: 129}, () => Math.random());
    if (!numbers.every(n => n >= 0 && n < 1)) throw Error("invalid random data");
    write("sample", numbers);
    return;
    throw Error("unreachable");
  `;
  const first = await run(code);
  const second = await run(code);
  assert.equal(first.output, "true\na�b\nInvalid UTF-8");
  assert.notDeepEqual(first.files.get("sample"), second.files.get("sample"));
});

test("QuickJS host checks file shape on entry and after guest prototype changes", async () => {
  const files = new Map([["a", new Uint8Array()], ["a/b", new Uint8Array()]]);
  await assert.rejects(run("", { files }), /file and a folder/);
  await assert.rejects(run("String.prototype.startsWith=()=>false;write('a','');write('a/b','')"), /file and a folder/);
  await assert.rejects(run("a".repeat((1 << 20) + 1)), /exceeds 1 MiB/);
  await assert.rejects(run("", {tools:["bad/name"]}), /Invalid tool grants/);
});

test("A script that fails or returns before its first yield does not dispatch queued actions", async () => {
  let calls = 0;
  const options = {tools:["action"], call:async () => { calls++; return 1; }};
  await assert.rejects(run("call('action')", options), /Pending tool/);
  await assert.rejects(run("call('action'); throw Error('stop')", options), /stop/);
  await assert.rejects(run("await call('action',Infinity)", options), /Non-finite/);
  assert.equal(calls, 0);
});

test("Node can terminate an active worker and reuse the pool after cancellation", {timeout: 10_000}, async t => {
  const { nodeEngine } = await import("../dist/node.js");
  const engine = nodeEngine(wasm, { workers:1 });
  t.after(() => engine.close());
  const controller = new AbortController();
  const request = {
    code: "globalThis.flag=1; await call('start'); for (;;) {}",
    files: new Map(), tools:["start"], limits:{...limits, fuel:Number.MAX_SAFE_INTEGER},
  };
  let started = false;
  await assert.rejects(engine.execute(request, async () => {
    started = true;
    setTimeout(() => controller.abort(new Error("cancel exercise")), 20);
    return null;
  }, controller.signal), /cancel exercise/);
  assert.equal(started, true);
  const next = await engine.execute(
    {...request,code:"console.log(typeof flag)"}, async () => null, AbortSignal.timeout(5_000),
  );
  assert.equal(next.output, "undefined");
});

test("The bridge bounds concurrent tool replies against the guest memory budget", async () => {
  let active = 0, highest = 0;
  const result = await run(`
    const replies = await Promise.all([1,2,3,4].map(n => call("work", n)));
    console.log(replies);
  `, {
    limits:{memoryMiB:8,maxToolBytes:4<<20},
    tools:["work"],
    call:async (_,value) => {
      highest = Math.max(highest, ++active);
      await new Promise(resolve => setTimeout(resolve, 2));
      active--;
      return value * 2;
    },
  });
  assert.equal(result.output,"[2,4,6,8]");
  assert.equal(highest,2);
});
