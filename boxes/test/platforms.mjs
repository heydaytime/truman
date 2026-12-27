import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
const requireWeb = createRequire(new URL("../../web/package.json", import.meta.url));

/** A synthetic origin served entirely by Playwright. No listening web server or public endpoint. */
export async function browserSession() {
  const { chromium } = requireWeb("playwright");
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  const page = await browser.newPage();
  const unexpected = [];
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === "https://truman.invalid") {
      if (url.pathname === "/") return route.fulfill({ body: "<!doctype html>", contentType: "text/html" });
      const task = /^\/(invoices|triage)\.(wasm|json)$/.exec(url.pathname);
      if (task) {
        const wasm = task[2] === "wasm";
        const path = new URL(
          `../../dist/${task[1]}/` + (wasm ? task[1] + ".wasm" : "manifest.json"),
          import.meta.url,
        );
        return route.fulfill({
          body: await readFile(path),
          contentType: wasm ? "application/wasm" : "application/json",
        });
      }
      if (/^\/[a-zA-Z0-9_/-]+\.(?:m?js|wasm)$/.test(url.pathname)) {
        const path = new URL("../dist" + url.pathname, import.meta.url);
        const body = await readFile(path);
        return route.fulfill({
          body,
          contentType: url.pathname.endsWith(".wasm") ? "application/wasm" : "text/javascript",
        });
      }
    }
    unexpected.push(url.href);
    await route.abort();
  });
  try {
    await page.goto("https://truman.invalid/");
    return { browser, page, unexpected };
  } catch (e) {
    await browser.close();
    throw e;
  }
}

export async function localWorker(main, extraWasm = {}) {
  const { Miniflare, convertV4MiniflareOptions } = requireWeb("miniflare");
  const folder = fileURLToPath(new URL("../dist/", import.meta.url));
  const bundle = await build({
    plugins: [
      {
        name: "assets",
        setup(b) {
          b.onResolve({ filter: /^@truman\/box\/(quickjs|router)\.wasm$/ }, ({ path }) => ({
            path: "./" + path.split("/").pop(),
            external: true,
          }));
        },
      },
    ],
    stdin: { contents: main, resolveDir: folder, loader: "js" },
    write: false,
    bundle: true,
    format: "esm",
    platform: "browser",
    external: [
      "cloudflare:workers", "./quickjs.wasm", "./router.wasm",
      ...Object.keys(extraWasm).map((name) => "./" + name),
    ],
    target: "es2023",
  });
  const modules = [{ type: "ESModule", path: "entry.js", contents: bundle.outputFiles[0].text }];
  for (const name of ["quickjs.wasm", "router.wasm"])
    modules.push({ type: "CompiledWasm", path: name, contents: await readFile(folder + name) });
  for (const [path, contents] of Object.entries(extraWasm))
    modules.push({ type: "CompiledWasm", path, contents });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      host: "127.0.0.1",
      port: 0,
      workers: [
        {
          compatibilityDate: "2026-09-01",
          bindings: { PARENT_ONLY: "fixture-secret" },
          outboundService: (request) => {
            // The residency benchmark reads challenges from a loopback observer.
            const url = new URL(request.url);
            if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || request.method !== "GET")
              throw Error("Local Worker fixtures only support loopback GETs");
            return fetch(url, { redirect: "error" });
          },
          workerLoaders: { LOADER: {} },
          durableObjects: { BOX: { className: "WorkspaceDO", useSQLite: true } },
          modules,
        },
      ],
    }),
  );
  try {
    await mf.ready;
    return mf;
  } catch (e) {
    await mf.dispose();
    throw e;
  }
}
