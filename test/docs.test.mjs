import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import { Truman } from "../dist/index.js";
import { onNode, onWorkerd } from "./hosts.mjs";

const root = resolve(import.meta.dirname, "..");
const names = ["README.md", ...(await readdir(join(root, "docs"))).map((name) => `docs/${name}`)];
const pages = Object.fromEntries(
  await Promise.all(names.map(async (name) => [name, await readFile(join(root, name), "utf8")])),
);
const blocks = (page, kind) =>
  [...page.matchAll(new RegExp(`^\`\`\`${kind}\n(.*?)^\`\`\``, "gms"))].map(([, text]) => text);
const section = (page, title) => page.split(`\n## ${title}\n`)[1].split("\n## ")[0];
const rows = (text) =>
  [...text.matchAll(/^\| (.*) \|$/gm)].slice(2).map(([, row]) => row.split(" | ").map((cell) => cell.trim()));

describe("docs", { concurrency: 4 }, () => {
  for (const [name, page] of Object.entries(pages)) {
    const examples = [...page.matchAll(/^```js\n((?:(?!```).*\n)*)```\n\n```text\n((?:(?!```).*\n)*)```/gm)];
    const local = blocks(page, "js").filter((code) => !code.includes("truman/cloudflare"));

    test(`every example in ${name} prints what the page says`, async () => {
      assert.equal(examples.length, local.length, "an example has no expected output");
      for (const [, code, expected] of examples) {
        const dir = await mkdtemp(join(tmpdir(), "truman-test-"));
        try {
          const example = code.replace('"./boxes"', JSON.stringify(dir));
          const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", example], {
            cwd: root,
          });
          assert.equal(stdout.trimEnd(), expected.trimEnd());
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    });

    test(`every link in ${name} leads somewhere`, () => {
      for (const [, link] of page.matchAll(/\]\((?!https?:)([^)]+)\)/g)) {
        const [path, anchor] = link.split("#");
        const target = path ? join(dirname(name), path) : name;
        assert.ok(existsSync(join(root, target)), link);
        if (!anchor) continue;
        const headings = [...pages[target].matchAll(/^#+ (.*)$/gm)].map(([, text]) =>
          text.toLowerCase().replaceAll(" ", "-"),
        );
        assert.ok(headings.includes(anchor), link);
      }
    });
  }

  test("the Cloudflare Worker works as written", async () => {
    const worker = blocks(pages["docs/hosting.md"], "js").find((code) => code.includes("truman/cloudflare"));
    const config = JSON.parse(blocks(pages["docs/hosting.md"], "json")[0]);
    const [{ name, class_name: className }] = config.durable_objects.bindings;
    const mf = new Miniflare({
      modules: [
        { type: "ESModule", path: "worker.js", contents: worker.replaceAll("truman/cloudflare", "./cloudflare.js") },
        { type: "ESModule", path: "cloudflare.js", contents: await readFile(join(root, "dist/cloudflare.js"), "utf8") },
        { type: "CompiledWasm", path: "quickjs.wasm", contents: await readFile(join(root, "dist/quickjs.wasm")) },
      ],
      compatibilityDate: config.compatibility_date,
      bindings: { KEY: "test" },
      durableObjects: { [name]: { className, useSQLite: true } },
    });
    try {
      const send = (body, key) =>
        mf.dispatchFetch("https://boxes.test/ada", {
          method: "POST",
          body,
          headers: { authorization: `Bearer ${key}` },
        });
      assert.equal((await send("1", "wrong")).status, 401);
      await send("write('hello.txt', 'hi')", "test");
      assert.equal((await (await send("read('hello.txt')", "test")).json()).output, "hi");
    } finally {
      await mf.dispose();
    }
  });

  test("the API page names every method", async () => {
    const methods = (object) =>
      Object.getOwnPropertyNames(object).filter((name) => !["constructor", "call", "fill"].includes(name));
    const listed = (title) => rows(section(pages["docs/api.md"], title)).map(([cell]) => /^`(\w+)\(/.exec(cell)[1]);
    const host = await onNode();
    try {
      const box = Object.getPrototypeOf(host.truman.box("any"));
      const fleet = [...methods(Object.getPrototypeOf(Truman.prototype)), ...methods(Truman.prototype)];
      assert.deepEqual(listed("Truman").sort(), fleet.sort());
      assert.deepEqual(listed("Box").sort(), methods(box).sort());
    } finally {
      await host.close();
    }
  });

  test("the API page has the real limits", async () => {
    const table = rows(section(pages["docs/api.md"], "Limits").split("These are fixed")[0]);
    for (const [column, start] of [
      [3, onNode],
      [4, onWorkerd],
    ]) {
      const { truman, close } = await start();
      try {
        const { limits } = await (await truman.create("limits")).settings();
        assert.deepEqual(
          table.map(([name]) => name.replaceAll("`", "")),
          Object.keys(limits),
        );
        for (const row of table) {
          const name = row[0].replaceAll("`", "");
          assert.equal(Number(row[2]), limits[name], name);
          const tooMuch = truman.box("limits").update({ limits: { [name]: 1e12 } });
          await assert.rejects(tooMuch, new RegExp(`at most ${row[column]} on this host`));
        }
      } finally {
        await close();
      }
    }
  });
});
