import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { onNode, onWorkerd } from "./hosts.mjs";

const MB = 1024 ** 2;
const fails = (code, pattern) => (error) => {
  assert.equal(error.code, code, error.stack);
  assert.match(error.message, pattern);
  return true;
};

for (const [where, start] of [
  ["node", onNode],
  ["workerd", onWorkerd],
])
  describe(where, { concurrency: 8 }, () => {
    let host,
      serial = 0;
    before(async () => {
      host = await start();
    });
    after(() => host?.close());
    const make = (options) => host.truman.create(`box ${++serial}`, options);
    const run = async (box, code) => {
      const result = await box.run(code);
      assert.ok(result.ok, result.output);
      return result.output;
    };

    test("prints values the way a reader wants them", async () => {
      const box = await make();
      const cases = {
        "console.log(1, 'a', null, undefined, true, 2n, Symbol('s'))": "1 a null undefined true 2n Symbol(s)",
        "console.log({ a: 1, b: 'x', 'c-d': [1, 'y'] }, [], {})": "{ a: 1, b: 'x', 'c-d': [1, 'y'] } [] {}",
        "console.log(new Map([['a', 1]]), new Set([1]), new Uint8Array(2), new Date(0), /x/g)":
          "Map(1) { 'a' => 1 } Set(1) { 1 } Uint8Array(2) [0, 0] 1970-01-01T00:00:00.000Z /x/g",
        "const a = {}; a.a = a; console.log(a)": "{ a: [circular] }",
        "console.log('%s is %d %j', 'x', 3, 1, 2)": "x is 3 1 2",
        "console.log('100% sure', 1)": "100% sure 1",
        "console.table([{ a: 1, b: 2 }, { a: 3 }])": " | a | b\n0 | 1 | 2\n1 | 3 |",
        "console.log('a\\0b', '\\ud800'.length, '😀')": "a\0b 1 😀",
        "console.log(Array.from({ length: 1000 }, (_, i) => i).slice(0, 3), new Error('x').message)": "[0, 1, 2] x",
        "[1, 2].map((x) => x * 2)": "[2, 4]",
        "1 + 1; undefined": "(nothing was printed)",
        "class P { x = 1 } console.log(new P())": "P { x: 1 }",
        "console.log(new Date(2020, 0, 1).toISOString())": "2020-01-01T00:00:00.000Z",
      };
      for (const [code, expected] of Object.entries(cases)) assert.equal(await run(box, code), expected, code);
    });

    test("files last between runs and variables do not", async () => {
      const box = await make();
      await run(
        box,
        "globalThis.kept = 1; write('a/b.txt', 'one\\ntwo\\nthree\\n'); write('/a/./c/../d.json', { x: [1] })",
      );
      assert.equal(
        await run(box, "console.log(typeof kept, find(), list('a'), read('a/b.txt'))"),
        "undefined ['a/b.txt', 'a/d.json'] [{ name: 'b.txt', size: 14 }, { name: 'd.json', size: 23 }] one\ntwo\nthree",
      );
      assert.equal(await box.read("a/d.json"), '{\n  "x": [\n    1\n  ]\n}\n');
      await box.write("in.bin", new Uint8Array([0, 255, 128]));
      assert.equal(
        await run(box, "const b = read('in.bin', { bytes: true }); write('out.bin', b.subarray(1)); console.log(b)"),
        "Uint8Array(3) [0, 255, 128]",
      );
      assert.deepEqual([...(await box.read("out.bin", { bytes: true }))], [255, 128]);
      await run(box, "remove('a')");
      assert.deepEqual(
        (await box.list()).map(({ name }) => name),
        ["in.bin", "out.bin"],
      );
    });

    test("reads parts of large files", async () => {
      const box = await make();
      const lines = Array.from({ length: 40_000 }, (_, i) => `line ${i + 1} é😀`);
      await box.write("big.txt", lines.join("\n"));
      for (const [from, count] of [
        [1, 2],
        [20_000, 3],
        [39_999, 10],
        [50_000, 1],
      ])
        assert.equal(
          await box.read("big.txt", { from, lines: count }),
          lines.slice(from - 1, from - 1 + count).join("\n"),
        );
      assert.equal(
        await run(box, "console.log(read('big.txt').length, read('big.txt', { from: 40000 }))"),
        `${lines.join("\n").length} line 40000 é😀`,
      );
      await assert.rejects(box.read("big.txt", { from: 0 }), fails("FILE", /count from 1/));
    });

    test("edits text that occurs once", async () => {
      const box = await make();
      await box.write("f.js", "a b a $& c");
      await run(box, "edit('f.js', 'b', '$&$1'); edit('f.js', 'a', 'z', { all: true })");
      assert.equal(await box.read("f.js"), "z $&$1 z $& c");
      assert.match((await box.run("edit('f.js', 'z', 'y')")).output, /found that text 2 times/);
      assert.match((await box.run("edit('f.js', 'q', 'y')")).output, /did not find that text/);
    });

    test("finds files and lines", async () => {
      const box = await make();
      await run(
        box,
        "for (const p of ['a.js', 'src/b.js', 'src/deep/c.ts', 'src/deep/d.test.js', 'x[1].md']) write(p, `// ${p}\\nlet Total = 1;\\r\\nend`)",
      );
      const cases = {
        "find('*.js')": ["a.js", "src/b.js", "src/deep/d.test.js"],
        "find('src/*.js')": ["src/b.js"],
        "find('src/**/*.{js,ts}')": ["src/b.js", "src/deep/c.ts", "src/deep/d.test.js"],
        "find('./src/deep')": ["src/deep/c.ts", "src/deep/d.test.js"],
        "find('**/?.ts')": ["src/deep/c.ts"],
        "find('[!a].js')": ["src/b.js"],
        "find('nope')": [],
        "find('nope/*')": [],
        "grep('total', '*.ts')": [],
        "grep(/total/i, '*.ts')": [{ path: "src/deep/c.ts", line: 2, text: "let Total = 1;" }],
        "grep('^end$', 'a.js')": [{ path: "a.js", line: 3, text: "end" }],
        "grep('js[^x]*Total', 'a.js')": [],
        "grep('a.js', 'a.js')": [{ path: "a.js", line: 1, text: "// a.js" }],
        "grep('', 'a.js').length": 3,
        "grep('Total').length": 5,
      };
      for (const [code, expected] of Object.entries(cases))
        assert.deepEqual(JSON.parse(await run(box, `console.log(JSON.stringify(${code}))`)), expected, code);
    });

    test("explains mistakes", async () => {
      const box = await make();
      await box.write("data.csv", "x");
      const cases = {
        "const a = 1;\nmissing.call()":
          /^ReferenceError: missing is not defined\n {2}2 \| missing.call\(\)\n {2}at run.js:2:1$/,
        "require('fs')": /This is not Node/,
        "import fs from 'fs'": /there is no package "fs"/,
        "import { a } from './nope.js'": /there is no file "nope.js" to import/,
        "await crypto.subtle.sign('HMAC', {}, new Uint8Array())": /needs a key from importKey/,
        "await decompress(new Uint8Array([1, 2, 3]))": /decompress\(\) failed/,
        "await compress('x', 'zip')": /knows "gzip"/,
        "new Intl.DateTimeFormat('en-US', { timeZone: 'Mars/Base' })": /Mars\/Base/,
        "read('dat.csv')": /there is no file "dat.csv". In "\/": data.csv/,
        "read('')": /is a folder/,
        "write('data.csv/x', '')": /"data.csv" is a file, not a folder/,
        "write('a', undefined)": /write\(\) was given undefined/,
        "await fetch('https://api.test/')": /this box has no network/,
        "const f = (": /^SyntaxError/,
        "throw 'text'": /Uncaught 'text'/,
        "Promise.reject(new Error('lost one'))": /lost one/,
        "setTimeout(() => { throw new Error('in a timer') }, 1)": /in a timer/,
        "await new Promise(() => {})": /still waiting for a promise/,
        "const f = () => f(); f()": /RangeError|call stack/,
        "read('data.csv', { bytes: true, lines: 1 })": /gives lines as text/,
        "read(5)": /path must be text/,
        "new URL('nope')": /not a valid URL/,
      };
      for (const [code, expected] of Object.entries(cases)) {
        const result = await box.run(code);
        assert.equal(result.ok, false, code);
        assert.match(result.output, expected, code);
        assert.doesNotMatch(result.output, /dist\/|file:|guest\.js|index\.js|cloudflare\.js/);
      }
      assert.match((await box.run("console.log('before'); null.x")).output, /^before\nTypeError/);
    });

    test("has the usual web tools", async () => {
      const box = await make();
      const cases = {
        "const url = new URL('/x?a=1&b=%20c', 'https://q.com'); url.searchParams.set('a', 'é'); url.pathname = '/y z'; url.href":
          "https://q.com/y%20z?a=%C3%A9&b=+c",
        "String(new URLSearchParams({ q: 'a b' }))": "q=a+b",
        "new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('abc')))[0]": "186",
        "atob(btoa('hi'))": "hi",
        "structuredClone({ a: new Map([[1, 2]]) })": "{ a: Map(1) { 1 => 2 } }",
        "Math.random() !== Math.random()": "true",
        "crypto.randomUUID().length": "36",
      };
      for (const [code, expected] of Object.entries(cases)) assert.equal(await run(box, code), expected, code);
    });

    test("decodes text that arrives in pieces", async () => {
      const box = await make();
      const code = `
        const bytes = new TextEncoder().encode("é😀"), decoder = new TextDecoder();
        console.log(decoder.decode(bytes.subarray(0, 3), { stream: true }) + decoder.decode(bytes.subarray(3)));`;
      assert.equal(await run(box, code), "é😀");
    });

    test("runs timers in order", async () => {
      const box = await make();
      const code = `
        const order = [];
        setTimeout(() => order.push("last"), 20);
        setTimeout(() => order.push("first"), 1);
        const repeat = setInterval(() => { order.push("repeat"); clearInterval(repeat); }, 5);
        clearTimeout(setTimeout(() => order.push("cancelled"), 1));
        await null;
        order.push("now");
        await new Promise((done) => setTimeout(done, 40));
        console.log(order.join());`;
      assert.equal(await run(box, code), "now,first,repeat,last");
    });

    test("has every built-in the manual names", async () => {
      const box = await make();
      const names = /and so do (.*?), crypto\.subtle/.exec(await box.manual())[1].split(", ");
      assert.equal(
        await run(box, `console.log(${names.map((name) => `typeof ${name}`).join(", ")})`),
        names.map(() => "function").join(" "),
      );
      assert.equal(
        await run(box, "console.log(atob(btoa('hi')), new URLSearchParams({ a: 'b c' }).toString())"),
        "hi a=b+c",
      );
    });

    test("stops runs at their limits and keeps their files", async () => {
      const box = await make({
        limits: { computeSeconds: 0.5, seconds: 1, memoryMB: 16, outputChars: 1000, storageMB: 1 },
      });
      for (const [code, stopped] of [
        ["write('a', 'x'); for (;;);", "compute"],
        ["try { for (;;); } catch {} finally { for (;;); }", "compute"],
        ["/(a+)+b/.test('a'.repeat(40))", "compute"],
        ["await new Promise((done) => setTimeout(done, 60000))", "time"],
        ["setInterval(() => {}, 10)", "time"],
        ["const a = []; for (;;) a.push('x'.repeat(1e5) + a.length)", "memory"],
        ["new Uint8Array(1e8)", "memory"],
      ]) {
        const result = await box.run(code);
        assert.equal(result.stopped, stopped, `${code}: ${result.output}`);
        assert.match(result.output, /^Stopped/);
      }
      assert.equal(await box.read("a"), "x");
      const flood = await run(box, "for (let i = 0; i < 1000; i++) console.log('line', i)");
      assert.ok(
        flood.length < 1200 &&
          flood.startsWith("line 0\n") &&
          flood.endsWith("line 999") &&
          /characters left out/.test(flood),
      );
      assert.match((await box.run("write('big', 'x'.repeat(2e6))")).output, /the box is full/);
      await assert.rejects(box.write("big", new Uint8Array(2 * MB)), fails("FILE", /the box is full/));
      const usage = await box.usage();
      assert.deepEqual(
        [
          usage.total.stoppedCompute,
          usage.total.stoppedTime,
          usage.total.stoppedMemory,
          usage.total.runs,
          usage.total.failures,
        ],
        [3, 2, 2, 9, 8],
      );
      assert.ok(
        usage.total.computeSeconds > 1.4 && usage.total.computeSeconds < 2.6,
        String(usage.total.computeSeconds),
      );
    });

    test("gives memory back while a run goes on", async () => {
      const box = await make({ limits: { memoryMB: 16 } });
      await box.write("big", "x".repeat(1e6));
      assert.equal(
        await run(
          box,
          "let n = 0; for (let i = 0; i < 60; i++) { n += read('big').length; new TextEncoder().encode('y'.repeat(1e6)); await new Promise((done) => setTimeout(done)); } console.log(n)",
        ),
        "60000000",
      );
    });

    test("reads files larger than its memory in parts", async () => {
      const box = await make({ limits: { memoryMB: 16 } });
      const lines = Array.from({ length: 300_000 }, (_, i) => `row ${i + 1} é ${"x".repeat(20)}`);
      await box.write("big.txt", lines.join("\n"));
      assert.match(
        (await box.run("read('big.txt')")).output,
        /at most 5.3 MB fits in memory at once; read it in parts with read\(path/,
      );
      assert.match((await box.run("read('big.txt', { from: 1, lines: 299999 })")).output, /ask for fewer lines/);
      assert.equal(
        await run(
          box,
          "let n = 0, last; for (let from = 1; ; from += 50000) { const part = read('big.txt', { from, lines: 50000 }); if (!part) break; const l = part.split('\\n'); n += l.length; last = l.at(-1); } console.log(n, last.slice(0, 12))",
        ),
        "300000 row 300000 é",
      );
      assert.equal(
        await run(
          box,
          "console.log(grep('^row (1|65000|299999|300000) ', 'big.txt').map((m) => `${m.line}:${m.text.slice(0, 12)}`).join(), grep('row 123456 ', 'big.txt')[0].line)",
        ),
        "1:row 1 é xxxx,65000:row 65000 é ,299999:row 299999 é,300000:row 300000 é 123456",
      );
    });

    test("adds to the end of a file, and leaves copies alone", async () => {
      const box = await make();
      await run(box, "for (let i = 0; i < 300; i++) write('log', `${i} ${'é'.repeat(200)}\\n`, { append: true })");
      await box.save("then");
      await run(box, "write('log', 'end', { append: true }); write('log', '', { append: true })");
      const text = Array.from({ length: 300 }, (_, i) => `${i} ${"é".repeat(200)}\n`).join("");
      assert.equal(await box.read("log"), `${text}end`);
      await box.restore("then");
      assert.equal(await box.read("log"), text);
      await box.discard("then");
      await box.remove("log");
      assert.equal((await box.usage()).storageMB, 0);
    });

    test("knows time zones and number formats", async () => {
      const box = await make();
      const cases = {
        "noon.toLocaleString()": "7/1/2026, 12:00:00 PM",
        "noon.toLocaleString('en-US', { timeZone: 'America/New_York' })": "7/1/2026, 8:00:00 AM",
        "noon.toLocaleTimeString('en-US', { timeZone: 'Asia/Tokyo' })": "9:00:00 PM",
        "noon.toLocaleDateString('en-GB')": "01/07/2026",
        "new Intl.DateTimeFormat('en-US', { hour: 'numeric', timeZone: 'Asia/Tokyo' }).formatToParts(noon)[0].value":
          "9",
        "new Date(NaN).toLocaleString()": "Invalid Date",
        "(1234567).toLocaleString()": "1,234,567",
        "(1234.5).toLocaleString('en-US', { style: 'currency', currency: 'USD' })": "$1,234.50",
      };
      for (const [code, expected] of Object.entries(cases)) {
        const output = await run(box, `const noon = new Date("2026-07-01T12:00:00Z"); ${code}`);
        assert.equal(output.replaceAll("\u202f", " "), expected, code);
      }
    });

    test("compresses and decompresses", async () => {
      const box = await make();
      await box.write("in.gz", new Uint8Array(gzipSync("hello é")));
      const code = `
        const text = (bytes) => new TextDecoder().decode(bytes);
        write("out.gz", await compress("x".repeat(1e5)));
        console.log(text(await decompress(read("in.gz", { bytes: true }))));
        console.log(text(await decompress(await compress("raw", "deflate-raw"), "deflate-raw")));`;
      assert.equal(await run(box, code), "hello é\nraw");
      assert.equal(gunzipSync(await box.read("out.gz", { bytes: true })).toString(), "x".repeat(1e5));
      await box.write("bomb.gz", new Uint8Array(gzipSync(Buffer.alloc(100 * MB))));
      const bomb = await box.run("await decompress(read('bomb.gz', { bytes: true }))");
      assert.match(bomb.output, /more than the 21 MB that fits/);
    });

    test("signs, verifies and encrypts", async () => {
      const box = await make();
      const code = `
        const bytes = (text) => new TextEncoder().encode(text), { subtle } = crypto;
        const hmac = await subtle.importKey("raw", bytes("key"), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
        const message = bytes("The quick brown fox jumps over the lazy dog");
        const signature = await subtle.sign("HMAC", hmac, message);
        console.log(new Uint8Array(signature).slice(0, 4));
        console.log(await subtle.verify("HMAC", hmac, signature, message), await subtle.verify("HMAC", hmac, signature, bytes("no")));
        const aes = await subtle.importKey("raw", new Uint8Array(16), "AES-GCM", false, ["encrypt", "decrypt"]);
        const how = { name: "AES-GCM", iv: new Uint8Array(12) };
        const sealed = await subtle.encrypt(how, aes, bytes("sealed"));
        console.log(sealed.byteLength, new TextDecoder().decode(await subtle.decrypt(how, aes, sealed)));`;
      assert.equal(await run(box, code), "Uint8Array(4) [247, 188, 131, 244]\ntrue false\n22 sealed");
    });

    test("imports the box's own files", async () => {
      const box = await make();
      await box.write(
        "src/a.js",
        `import b, { two } from "./deep/b.js";
export const sum = b + two;
export const fail = () => {
  throw new Error("inside");
};`,
      );
      await box.write(
        "src/deep/b.js",
        `import * as a from "../a.js";
export default 1;
export const two = 2;
export const late = () => a.sum;`,
      );
      const statics = `
        import { sum } from "./src/a.js";
        import * as b from "src/deep/b.js";
        console.log(sum, b.late(), await Promise.resolve(4));`;
      assert.equal(await run(box, statics), "3 3 4");
      assert.equal(await run(box, "(await import('/src/a.js')).sum"), "3");
      assert.match(
        (await box.run("(await import('./src/a.js')).fail()")).output,
        /^Error: inside\n {2}4 \| throw new Error\("inside"\);\n {2}at fail \(src\/a.js:4:/,
      );
      await box.write("bad.js", "const = 1");
      assert.match((await box.run("await import('./bad.js')")).output, /^SyntaxError.*\n {2}1 \| const = 1/);
    });

    test("loads a changed file fresh in the next run", async () => {
      const box = await make();
      await box.write("v.js", "export const v = 1");
      const code = `
        const before = await import("./v.js");
        edit("v.js", "1", "2");
        console.log(before.v, (await import("./v.js")).v);`;
      assert.equal(await run(box, code), "1 1");
      assert.equal(await run(box, "(await import('./v.js')).v"), "2");
    });

    test("charges for hashing and signing large data", async () => {
      const box = await make({ limits: { computeSeconds: 1 } });
      const setup =
        "const data = new Uint8Array(1e7), key = await crypto.subtle.importKey('raw', data.slice(0, 32), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);";
      for (const call of ["digest('SHA-256', data)", "sign('HMAC', key, data)"])
        assert.equal((await box.run(`${setup} for (;;) await crypto.subtle.${call}`)).stopped, "compute", call);
    });

    test("says how much compute is left", async () => {
      const box = await make({ limits: { computeSeconds: 1 } });
      const result = await box.run(
        "const start = computeLeft(); let i = 0; while (computeLeft() > 0.3) for (let j = 0; j < 1000; j++) i++; console.log(start > 0.9, 'saved')",
      );
      assert.equal(result.output, "true saved");
      assert.ok(result.computeSeconds > 0.6 && result.computeSeconds < 0.8, String(result.computeSeconds));
    });

    test("lets a box reach only what it may", async () => {
      const box = await make({
        network: { allow: ["api.test"] },
        secrets: { "api.test": { Authorization: "Bearer hidden" } },
      });
      assert.deepEqual(
        JSON.parse(
          await run(
            box,
            "console.log(await (await fetch('https://api.test/echo', { headers: { authorization: 'mine' } })).text())",
          ),
        ),
        { method: "GET", host: "api.test", auth: "*************", type: null, body: "" },
      );
      assert.equal(
        await run(box, "const r = await fetch('https://api.test/none'); console.log(r.ok, r.status, await r.text())"),
        "false 404 nothing here",
      );
      assert.equal(
        await run(box, "console.log(await (await fetch('https://api.test/bytes')).bytes())"),
        "Uint8Array(4) [0, 255, 1, 254]",
      );
      const refusals = {
        "https://other.test/echo": /may not reach other.test; it may reach api.test/,
        "https://api.test/away": /may not reach other.test/,
        "https://api.test/inside": /may not reach 169.254/,
        "https://api.test:8080/": /standard ports/,
        "file:///etc/passwd": /only http and https/,
        "https://me:pw@api.test/": /password/,
        "/x": /full URL/,
        "https://api.test/large": /larger than 16 MB/,
      };
      for (const [url, expected] of Object.entries(refusals))
        assert.match((await box.run(`await fetch('${url}')`)).output, expected, url);
      assert.match(
        (await box.run("await fetch('https://api.test/echo', { method: 'POST', body: 'x' })")).output,
        /may not send POST; it may send GET, HEAD/,
      );
      await box.update({ network: { allow: ["api.test", "other.test"], methods: ["GET", "POST"] } });
      assert.deepEqual(
        JSON.parse(
          await run(
            box,
            "console.log(await (await fetch('https://api.test/echo', { method: 'POST', body: JSON.stringify({ a: 'é' }), headers: { 'Content-Type': 'application/json' } })).text())",
          ),
        ),
        { method: "POST", host: "api.test", auth: "*************", type: "application/json", body: '{"a":"é"}' },
      );
      assert.equal(
        JSON.parse(
          await run(
            box,
            "console.log(await (await fetch('https://api.test/away', { headers: { authorization: 'mine' } })).text())",
          ),
        ).auth,
        null,
      );
      assert.equal(
        await run(
          box,
          "console.log((await Promise.all(Array.from({ length: 20 }, () => fetch('https://api.test/bytes')))).length)",
        ),
        "20",
      );
      assert.deepEqual(host.seen(), "Bearer hidden");
      const settings = JSON.stringify([
        await box.settings(),
        await host.truman.list(),
        await box.manual(),
        await box.history(),
      ]);
      assert.doesNotMatch(settings, /hidden/);
      assert.match(
        await box.manual(),
        /api.test, other.test \(GET, POST\), up to 1000 requests a run\. Requests to api.test are signed in/,
      );
      const [last] = await box.history({ limit: 1 });
      assert.deepEqual(last.requests[0], {
        method: "GET",
        url: "https://api.test/bytes",
        status: 200,
        bytesIn: 4,
        bytesOut: 0,
      });
      const open = await make({ network: { allow: ["*"] } });
      for (const url of [
        "http://127.0.0.1/",
        "http://localhost/",
        "http://[::1]/",
        "http://169.254.169.254/",
        "http://2130706433/",
        "http://[::ffff:10.0.0.1]/",
        "http://db.internal/",
      ])
        assert.match((await open.run(`await fetch('${url}')`)).output, /not on the public internet/, url);
    });

    test("the manual names exactly the functions there are", async () => {
      const box = await make({ network: { allow: ["*"] } });
      const named = [...(await box.manual()).matchAll(/^(?:await )?(\w+)\(/gm)].map(([, name]) => name);
      assert.deepEqual(named, [
        "read",
        "write",
        "edit",
        "remove",
        "list",
        "find",
        "grep",
        "compress",
        "decompress",
        "computeLeft",
        "fetch",
      ]);
      assert.equal(
        await run(box, `console.log(${named.map((name) => `typeof ${name}`).join(", ")})`),
        named.map(() => "function").join(" "),
      );
      assert.doesNotMatch(await (await make()).manual(), /await fetch/);
    });

    test("boxes are made, changed, listed and destroyed", async () => {
      const box = await make({ limits: { seconds: 5 } }),
        { name } = box;
      await assert.rejects(host.truman.create(name), fails("EXISTS", /already a box/));
      await assert.rejects(host.truman.box("never").run("1"), fails("NOT_FOUND", /create\(\)/));
      await assert.rejects(host.truman.create("bad", { limits: { memoryMB: 1e9 } }), fails("INVALID", /at most/));
      await assert.rejects(host.truman.create("bad", { netwrok: null }), fails("INVALID", /no setting "netwrok"/));
      await assert.rejects(
        host.truman.create("bad", { secrets: { "api.test": { a: "b" } } }),
        fails("INVALID", /does not include/),
      );
      assert.ok(!(await host.truman.list()).some((each) => each.name === "bad"));
      assert.equal((await box.update({ limits: { computeSeconds: 3 } })).limits.seconds, 5);
      assert.equal((await host.truman.list()).find((each) => each.name === name).settings.limits.computeSeconds, 3);
      await box.write("a", "b");
      await box.destroy();
      await assert.rejects(box.run("1"), fails("NOT_FOUND", /create\(\)/));
      const again = await host.truman.create(name);
      assert.deepEqual(
        [await again.list(), (await again.usage()).total.runs, (await again.settings()).limits.seconds],
        [[], 0, 120],
      );
    });

    test("copies are saved, restored and used for new boxes", async () => {
      const box = await make();
      const large = new Uint8Array(20 * MB).map((_, i) => i % 251);
      await box.write("large", large);
      await box.write("a/x", "first");
      await box.write("empty", "");
      await box.save("ready");
      const before = (await box.usage()).storageMB;
      assert.ok(before < 20.1, "a copy shares its bytes");
      await run(box, "write('a/x', 'second'); write('new', 'y'); remove('large')");
      const from = await make({ from: { box: box.name, copy: "ready" } }),
        live = await make({ from: box.name });
      assert.deepEqual(
        [await from.read("a/x"), await live.read("a/x"), await live.read("new"), await from.read("empty")],
        ["first", "second", "y", ""],
      );
      assert.ok(Buffer.from(await from.read("large", { bytes: true })).equals(Buffer.from(large)));
      assert.deepEqual(
        (await box.copies()).map(({ name, files }) => [name, files]),
        [["ready", 3]],
      );
      await box.restore("ready");
      assert.equal(await run(box, "console.log(find(), read('a/x'))"), "['a/x', 'empty', 'large'] first");
      await box.discard("ready");
      await box.remove("/");
      const { storageMB, files } = await box.usage();
      assert.deepEqual([storageMB, files, await box.copies()], [0, 0, []]);
      await assert.rejects(box.restore("ready"), fails("FILE", /no copy "ready"/));
      await assert.rejects(make({ from: "never" }), fails("NOT_FOUND", /./));
    });

    test("runs of one box take turns, in order, and can be stopped", async () => {
      const box = await make();
      const started = [];
      for (let i = 0; i < 6; i++) {
        started.push(
          box.run(
            `const seen = find('log').length ? read('log') : ''; await new Promise((done) => setTimeout(done, 120)); write('log', seen + '${i}')`,
          ),
        );
        await new Promise((done) => setTimeout(done, 50));
      }
      const results = await Promise.all(started);
      assert.ok(results.every(({ ok }) => ok));
      assert.equal(await box.read("log"), "012345");
      const running = box.run("await new Promise((done) => setTimeout(done, 60000))"),
        waiting = assert.rejects(box.run("1"), fails("CLOSED", /before it started/));
      await new Promise((done) => setTimeout(done, 200));
      assert.deepEqual(((usage) => [usage.running, usage.queued])(await box.usage()), [true, 1]);
      await box.stop();
      assert.equal((await running).stopped, "stopped");
      await waiting;
      assert.equal(await run(box, "console.log('fine')"), "fine");
    });

    test("a budget ends a box's month", async () => {
      const box = await make({ budget: { runs: 2 } });
      await run(box, "1");
      await run(box, "1");
      await assert.rejects(box.run("1"), fails("BUDGET", /its 2 runs for this month/));
      await box.update({ budget: { runs: 100, computeSeconds: 0.2 } });
      assert.equal((await box.run("for (;;);")).stopped, "compute");
      await assert.rejects(box.run("1"), fails("BUDGET", /compute seconds/));
      await box.update({ budget: null });
      await run(box, "1");
    });

    test("a run that is out of requests says the next one was not sent", async () => {
      const box = await make({ network: { allow: ["api.test"] }, budget: { requests: 2 } });
      assert.match(
        (await box.run("for (let i = 0; i < 3; i++) await fetch('https://api.test/bytes')")).output,
        /already made its 2 requests, so this one was not sent/,
      );
      assert.equal((await box.usage()).month.requests, 2);
    });

    test("keeps a history", async () => {
      const box = await make();
      await box.run("console.log('one')");
      await box.run("throw new Error('two')");
      const [second, first] = await box.history();
      assert.deepEqual(
        [first.code, first.output, first.ok, first.running, second.ok, second.error.split("\n")[0]],
        ["console.log('one')", "one", true, false, false, "Error: two"],
      );
      assert.deepEqual(await box.history({ before: second.id }), [first]);
      const usage = await box.usage();
      assert.deepEqual([usage.hours.reduce((sum, hour) => sum + hour.runs, 0), usage.month.failures], [2, 1]);
    });
  });
