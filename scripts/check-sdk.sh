#!/usr/bin/env bash
# Smoke-test the archived SDKs and CLI in an empty application with no registry access.
set -euo pipefail
cd "$1"
dir=$2
npm install --ignore-scripts --offline --no-audit --no-fund --no-package-lock "$dir"/*.tgz
node --input-type=module - "$dir" <<'JS'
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
const native = execFileSync(process.argv[2]+"/bin/truman-box",["session.sqlite","run"],
  {input:'console.log(Number(read("answer"))+1)'});
assert.equal(JSON.parse(native).output,"43");
JS
