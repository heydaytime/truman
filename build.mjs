import { spawnSync } from "node:child_process";
import { copyFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";

const root = import.meta.dirname,
  at = (...names) => resolve(root, ...names);
const text = {
  name: "text",
  setup(b) {
    b.onResolve({ filter: /\?text$/ }, ({ path, resolveDir }) => ({
      path: resolve(resolveDir, path.slice(0, -5)),
      namespace: "text",
    }));
    b.onLoad({ filter: /.*/, namespace: "text" }, async ({ path }) => ({
      contents: (
        await build({ entryPoints: [path], write: false, minifyWhitespace: true, minifySyntax: true, target: "es2024" })
      ).outputFiles[0].text,
      loader: "text",
    }));
  },
};
const engine = {
  name: "engine",
  setup(b) {
    b.onResolve({ filter: /quickjs\.wasm$/ }, () => ({ path: "./quickjs.wasm", external: true }));
  },
};
const shared = {
  absWorkingDir: root,
  bundle: true,
  format: "esm",
  target: "es2024",
  outdir: "dist",
  logLevel: "warning",
  external: ["node:*", "cloudflare:*"],
  plugins: [text, engine],
};

await rm(at("dist"), { recursive: true, force: true });
await Promise.all([
  build({ ...shared, platform: "node", entryPoints: { index: "src/node/index.ts", thread: "src/node/thread.ts" } }),
  build({
    ...shared,
    platform: "neutral",
    mainFields: ["module", "main"],
    entryPoints: { cloudflare: "src/cloudflare.ts" },
  }),
]);
await copyFile(at("vendor/quickjs/quickjs.wasm"), at("dist/quickjs.wasm"));
await copyFile(at("vendor/quickjs/LICENSE"), at("dist/LICENSE-quickjs"));
const { status } = spawnSync(
  process.execPath,
  [at("node_modules/typescript/bin/tsc"), "-p", root, "--noEmit", "false", "--declaration", "--emitDeclarationOnly"],
  { stdio: "inherit" },
);
process.exit(status);
