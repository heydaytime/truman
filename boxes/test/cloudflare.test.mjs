import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { localWorker } from "./platforms.mjs";
import { bindingClient } from "@truman/box/cloudflare";
import { createTruman, scriptHandler } from "@truman/box/node";

test("Box deployment has only private bindings and no web or preview targets", async () => {
  const config = JSON.parse(await readFile(new URL("../cloudflare/wrangler.jsonc", import.meta.url), "utf8"));
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  for (const key of ["route", "routes", "assets", "triggers", "env"])
    assert.ok(!Object.hasOwn(config, key), `Unexpected deployment target: ${key}`);
  assert.equal(config.observability.enabled, false);
  assert.equal(config.name, "truman-boxes");
});

const entry = `
import { DurableObject } from "cloudflare:workers";
import { Truman,Planner,durableWorkspace,dynamicEngine,cloudflareEngine } from "./cloudflare.js";
import wasm from "./quickjs.wasm";
import router from "./router.wasm";
export class WorkspaceDO extends DurableObject {
  async fetch(req) {
    const t=new Truman(new Planner(router),[
      dynamicEngine(this.env.LOADER,{profile:{baseMs:4,msPerUnit:0.01}}),
      cloudflareEngine(wasm,{profile:{baseMs:1,msPerUnit:0.5}}),
    ]);
    const {code, options,limits}=await req.json();
    const box=t.box({workspace:durableWorkspace(this.ctx.storage),limits,tools:{
      double:{description:"Double a number",invoke:v=>2*v},
      privateFailure:{description:"Fails",invoke:()=>{throw Error("host-private-value")}}
    }});
    try {
      const result=await box.run(code,options);
      return Response.json({ok:true,result});
    } catch(e) {return Response.json({ok:false,error:e.message});}
    finally{await box.close();await t.close();}
  }
}
export default {fetch(req,env){return env.BOX.getByName("fixture").fetch(req)}};
`;

test("Durable Object shares one workspace between fresh Dynamic Workers and metered QuickJS", async (t) => {
  const mf = await localWorker(entry);
  t.after(() => mf.dispose());
  async function run(code, options = {}, limits) {
    const r = await mf.dispatchFetch("http://localhost/", {
      method: "POST",
      body: JSON.stringify({ code, options, limits }),
    });
    const body = await r.text();
    assert.equal(r.status, 200, body.slice(0, 500));
    return JSON.parse(body);
  }
  for (const implementation of ["v8", "quickjs"]) {
    const first = await run(
      'write("sales","21");globalThis.flag=true;console.log(await call("double",21));',
      { implementation },
    );
    assert.ok(first.ok, first.error);
    assert.equal(first.result.output, "42");
    assert.equal(first.result.calls[0].name, "double");
    assert.equal(first.result.decision.implementation, implementation);
    const failed = await run('write("sales","0");throw Error("stop")', { implementation });
    assert.equal(failed.ok, false);
    const next = await run(
      'console.log(typeof flag,read("sales"),typeof globalThis.process?.env?.PARENT_ONLY)',
      { implementation },
    );
    assert.ok(next.ok, next.error);
    assert.equal(next.result.output, "undefined 21 undefined");
    const denied = await run('await fetch("https://example.invalid/")', { implementation });
    assert.equal(denied.ok, false);
    const toolError = await run('await call("privateFailure")', { implementation });
    assert.equal(toolError.ok, false);
    assert.doesNotMatch(toolError.error, /host-private-value/);
  }
  const dynamic = await run('console.log(read("sales"));write("numbers",new Uint8Array([1,255]));', {
    workUnits: 500,
  });
  assert.ok(dynamic.ok, dynamic.error);
  assert.equal(dynamic.result.decision.implementation, "v8");
  const metered = await run(
    'console.log(read("numbers",{bytes:true})[1])',
    { workUnits: 500 },
    { memoryMiB: 32 },
  );
  assert.ok(metered.ok, metered.error);
  assert.equal(metered.result.output, "255");
  assert.equal(metered.result.decision.implementation, "quickjs");
  const pinned = await run("console.log(1)", { implementation: "v8" }, { fuel: 1e6 });
  assert.match(pinned.error, /metered/);
});

test("private service binding evaluates a job and partitions durable files by application ID", async (t) => {
  const mf = await localWorker('export {default,WorkspaceDO} from "../cloudflare/worker.mjs";');
  t.after(() => mf.dispose());
  const service = await mf.getWorker();
  const host = await createTruman();
  t.after(() => host.close());
  const request = {
    code: 'console.log(JSON.parse(read("input.json")).value);write("discard","a")',
    input: { value: 42 },
  };
  for (const implementation of ["quickjs", "v8"]) {
    const out = await service.evaluate(request, { implementation });
    assert.equal(out.output, "42");
    assert.equal(out.decision.implementation, implementation);
  }
  // Identical source must not let a prior invocation retain another owner's input.
  const code = 'console.log(globalThis.previous ?? "clean"); globalThis.previous = read("input.json")';
  for (const implementation of ["quickjs", "v8"]) {
    for (const input of ["first", "second"]) {
      const result = await service.evaluate({ code, input }, { implementation });
      assert.equal(result.output, "clean");
    }
  }
  const candidates = ["quickjs", "v8"].map((implementation) =>
    scriptHandler(
      { target: "cloudflare", implementation, local: false, memoryMiB: 128 },
      { client: bindingClient(service, implementation) },
    ),
  );
  const task = host.task(candidates);
  for (const implementation of ["quickjs", "v8"]) {
    const run = await task.run(request, { implementation });
    assert.deepEqual(run.value, { output: "42" });
    assert.equal(run.sentBytes, Buffer.byteLength(JSON.stringify(request)));
    assert.equal(run.decision.implementation, implementation);
  }
  await assert.rejects(
    host.task(candidates, { policy: { localOnly: true } }).run(request),
    /local execution/,
  );
  const wrong = bindingClient(
    { evaluate: async () => ({ output: "42", decision: { implementation: "quickjs" } }) },
    "v8",
  );
  await assert.rejects(wrong.evaluate(request), /Unexpected script service result/);
  await assert.rejects(wrong.evaluate(request, AbortSignal.abort()), { name: "AbortError" });
  assert.equal((await service.evaluate(request)).decision.implementation, "quickjs");
  assert.equal((await service.evaluate(request, { workUnits: 49152 })).decision.implementation, "quickjs");
  assert.equal((await service.evaluate(request, { workUnits: 61440 })).decision.implementation, "v8");
  assert.equal(
    (await service.evaluate(request, { workUnits: 100000, metered: true })).decision.implementation,
    "quickjs",
  );
  await assert.rejects(
    async () => service.evaluate(request, { implementation: "v8", metered: true }),
    /metered/,
  );
  const first = await service.run("owner_a", 'write("word","one")', { implementation: "quickjs" });
  assert.equal(first.revision, 1);
  const again = await service.run("owner_a", 'console.log(read("word"));write("word","two")', {
    workUnits: 100000,
  });
  assert.equal(again.output, "one");
  assert.equal(again.decision.implementation, "v8");
  assert.equal((await service.run("owner_b", "console.log(list())")).output, "[]");
  await service.destroy("owner_a");
  assert.equal((await service.run("owner_a", "console.log(list())")).output, "[]");
  await assert.rejects(async () => service.run("../invalid", "console.log(1)"), /Invalid workspace/);
  await assert.rejects(
    async () => service.evaluate(request, { implementation: "unknown" }),
    /Unknown engine/,
  );
  await assert.rejects(async () => service.evaluate(request, { workUnits: 0 }), /workUnits/);
  await assert.rejects(async () => service.evaluate(request, { metered: 1 }), /boolean/);
  await assert.rejects(async () => service.evaluate(request, { tools: ["network"] }), /Invalid execution/);
});
