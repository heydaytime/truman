#!/usr/bin/env bash
# Smoke-test the archived SDKs and CLI in an empty application with no registry access.
set -euo pipefail
compiler="$(cd "$(dirname "$0")/.." && pwd)/boxes/node_modules/typescript/bin/tsc"
mkdir "$1"
cd "$1"
portable=$2
box_cli=$3
npm install --ignore-scripts --offline --no-audit --no-fund --no-package-lock "$portable"/*.tgz
cat >consumer.mts <<'TS'
import { createTruman, sqliteWorkspace, agentTool } from "@truman/box/node";
import { createTruman as createBrowser } from "@truman/box/browser";
import { bindingClient, scriptHandler, type ServiceBinding } from "@truman/box/cloudflare";
import { BoxClient } from "@truman/box/client";
import { type BoxServer } from "@truman/box/server";
import { type Handler, type ScriptService } from "@truman/box";
declare const service: ServiceBinding, server: BoxServer, module: WebAssembly.Module;
const host = await createTruman();
const box = host.box({workspace: sqliteWorkspace(":memory:")});
const output: string = (await agentTool(box).execute({code: "console.log(42)"})).output;
const home: ScriptService = new BoxClient({url: server.url, token:"example"});
const browser = await createBrowser();
const local: Handler = browser.workerHandler(
  {target:"device",implementation:"wasm",local:true,memoryMiB:64}, module);
const remote: Handler = scriptHandler(
  {target:"cloudflare",implementation:"v8",local:false,memoryMiB:128},
  {client:bindingClient(service, "v8")});
TS
node "$compiler" --noEmit --strict --target es2023 --lib es2024,dom,dom.iterable --module nodenext consumer.mts
node --input-type=module - "$box_cli" <<'JS'
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createTruman as web, TrumanBusyError } from "@truman/web";
import { createTruman, sqliteWorkspace, agentTool } from "@truman/box/node";
import { BoxClient } from "@truman/box/client";
import { startBoxServer } from "@truman/box/server";
import { dynamicEngine } from "@truman/box/cloudflare";
import { workerHandler } from "@truman/box/browser";
for (const fn of [web, BoxClient, startBoxServer, dynamicEngine, workerHandler]) assert.equal(typeof fn, "function");
assert.equal(new TrumanBusyError().name, "TrumanBusyError");
const t=await createTruman();
const box=t.box({workspace:sqliteWorkspace("session.sqlite")});
try {
  const result=await agentTool(box).execute({code:'write("answer","42"); console.log(read("answer"))'});
  assert.equal(result.output,"42");
} finally {
  await box.close();
  await t.close();
}
const native = execFileSync(process.argv[2],["session.sqlite","run"],
  {input:'console.log(Number(read("answer"))+1)'});
assert.equal(JSON.parse(native).output,"43");
JS
