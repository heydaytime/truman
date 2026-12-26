import { resolve } from "node:path";
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { readFile, copyFile, writeFile, mkdtemp, rename, rm, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const { tasks } = await readJson("../dist/catalog.json");
const name = Object.keys(tasks).sort()[0];
if (!name || !/^[a-z][a-z0-9_]*$/.test(name)) throw Error("Build a task catalog before the Box SDK");
const { routerDigest } = await readJson(`../dist/${name}/manifest.json`);
const router = await readFile(`../dist/${name}/router.wasm`);
if (hash(router) !== routerDigest) throw Error("Router does not match the release manifest");
const interpreter = await readFile("vendor/quickjs/quickjs.wasm");
const interpreterDigest = "c83c95f24e36e586da60b1bd9cec48949d772d6c2e38a4f79ea90f95fb3b205b";
if (hash(interpreter) !== interpreterDigest) throw Error("Unexpected QuickJS artifact");
await mkdir("target", { recursive: true });
const stage = await mkdtemp("target/sdk-");
const dir = stage + "/dist";
try {
  execFileSync(
    process.execPath,
    ["node_modules/typescript/bin/tsc", "--project", "tsconfig.json", "--outDir", dir],
    { stdio: "inherit" },
  );
  await Promise.all([
    writeFile(dir + "/router.wasm", router),
    writeFile(dir + "/quickjs.wasm", interpreter),
    copyFile("../web/abi.mjs", dir + "/abi.mjs"),
    copyFile("../LICENSE", dir + "/LICENSE"),
    copyFile("vendor/quickjs/LICENSE", dir + "/LICENSE-quickjs"),
    copyFile("src/abi.d.mts", dir + "/abi.d.mts"),
    copyFile("src/digests.d.mts", dir + "/digests.d.mts"),
    build({
      entryPoints: ["src/runtime/quickjs.ts"],
      bundle: true,
      platform: "browser",
      target: "es2023",
      format: "esm",
      external: ["../common.js", "../workspace/index.js", "./guest.js"],
      outfile: dir + "/runtime/quickjs.js",
    }),
  ]);
  await build({
    absWorkingDir: resolve(dir),
    entryPoints: ["browser-worker.js"],
    bundle: true,
    platform: "browser",
    target: "es2023",
    format: "esm",
    outfile: "browser-worker.js",
    allowOverwrite: true,
  });
  const workerDigest = hash(await readFile(dir + "/browser-worker.js"));
  await writeFile(
    dir + "/digests.mjs",
    Object.entries({ routerDigest, interpreterDigest, workerDigest })
      .map(([name, digest]) => `export const ${name} = "${digest}";\n`)
      .join(""),
  );

  try {
    await rename("dist", stage + "/old");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  try {
    await rename(dir, "dist");
  } catch (error) {
    if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") {
      try {
        await rename(stage + "/old", "dist");
      } catch (restore) {
        if (restore.code !== "ENOENT") throw restore;
      }
    }
    throw error;
  }
} finally {
  await rm(stage, { recursive: true, force: true });
}
