import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTruman, memoryWorkspace, sqliteWorkspace, agentTool, Truman } from "@truman/box/node";

async function setup(t, options = {}) {
  const host = await createTruman({ workers: 1, ...options });
  t.after(() => host.close());
  return host;
}

test("SQLite box persists files only after a complete run, and keeps metadata separate", async (t) => {
  const host = await setup(t);
  const tmp = await mkdtemp(join(tmpdir(), "truman-application-"));
  t.after(() => rm(tmp, { force: true, recursive: true }));
  const file = join(tmp, "a.db");
  const box = host.box({ workspace: sqliteWorkspace(file) });
  const r = await box.run(
    'write("private","sensitive datum");globalThis.flag=123;console.log(read("private"));',
  );
  assert.equal(r.output, "sensitive datum");
  assert.ok(r.fuelUsed > 0);
  assert.equal(r.revision, 1);
  assert.equal(r.decision.implementation, "quickjs");
  await assert.rejects(
    box.run('write("private","bad");throw Error("private-error-message")'),
    /private-error-message/,
  );
  assert.equal((await box.workspace.load()).revision, 1);
  assert.equal((await box.run("console.log(typeof flag)")).output, "undefined");
  assert.deepEqual(
    box.history().map((v) => v.status),
    ["committed", "failed", "committed"],
  );
  assert.doesNotMatch(JSON.stringify(box.history()), /private|sensitive datum|flag/);
  await box.close();
  const check = host.box({ workspace: sqliteWorkspace(file) });
  assert.equal((await check.run('console.log(read("private"))')).output, "sensitive datum");
  await check.destroy();
});

test("a model tool has a static grant set and can't acquire authority through arguments", async (t) => {
  const host = await setup(t);
  let calls = 0;
  const box = host.box({
    workspace: memoryWorkspace(),
    tools: {
      public: {
        description: "Say hi",
        invoke: (x) => {
          calls++;
          return "Hello " + x;
        },
      },
      private: { description: "Admin function", invoke: () => assert.fail("not granted") },
      crash: {
        description: "Throws",
        invoke() {
          throw Error("application-secret");
        },
      },
    },
  });
  t.after(() => box.close());
  const names = ["public"];
  const tool = agentTool(box, names);
  names.push("private");
  assert.match(tool.description, /Say hi/);
  assert.doesNotMatch(tool.description, /Admin function/);
  await assert.rejects(tool.execute({ code: "console.log(1)", tools: ["private"] }), /only a code/);
  assert.deepEqual(await tool.execute({ code: 'console.log(await call("public","reader"))' }), {
    output: "Hello reader",
  });
  assert.equal(calls, 1);
  await assert.rejects(tool.execute({ code: 'await call("private")' }), /not granted/);
  await assert.rejects(box.run('await call("public","ok")', { tools: ["missing"] }), /Unknown tool/);
  const clean = await box.run('try { await call("crash"); } catch(e) { console.log(String(e)) }');
  assert.match(clean.output, /Tool call failed/);
  assert.doesNotMatch(clean.output, /application-secret/);
  assert.equal(clean.calls[0].ok, false);
  assert.doesNotMatch(JSON.stringify(box.history()), /application-secret|reader/);
  await assert.rejects(box.run('await fetch("https://invalid.example")'), /not granted|unavailable/);
  assert.throws(
    () =>
      host.sandbox({ policy: { localOnly: true }, tools: { f: { description: "f", invoke: () => true } } }),
    /nonlocal/,
  );
});

test("one box serializes its own queue and drops a cancelled waiter immediately", async (t) => {
  const host = await setup(t);
  const entered = Promise.withResolvers(),
    waiting = Promise.withResolvers();
  const box = host.box({
    capacity: 2,
    workspace: memoryWorkspace(),
    tools: {
      pause: {
        description: "Wait",
        invoke() {
          entered.resolve();
          return waiting.promise;
        },
      },
    },
  });
  t.after(() => box.close());
  const first = box.run('write("message","first");await call("pause")');
  await entered.promise;
  const abort = new AbortController();
  const cancelled = box.run('write("message","cancelled")', { signal: abort.signal });
  await assert.rejects(box.run("console.log(1)"), /queue full/);
  abort.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(box.pending, 1);
  const last = box.run('console.log(read("message"));write("message","last")');
  waiting.resolve(true);
  assert.equal((await first).revision, 1);
  assert.equal((await last).output, "first");
  assert.equal(await box.workspace.readText("message"), "last");
  assert.equal(box.pending, 0);
});

test("stop aborts current work, close rejects the queue and successful jobs still have clean workers", async (t) => {
  const host = await setup(t);
  let entered = Promise.withResolvers();
  let signal;
  const box = host.box({
    workspace: memoryWorkspace(),
    tools: {
      pause: {
        description: "Wait",
        invoke(_, context) {
          signal = context.signal;
          entered.resolve();
          return new Promise(() => {});
        },
      },
    },
  });
  const run = box.run('write("bad","x");await call("pause")');
  await entered.promise;
  box.stop();
  await assert.rejects(run, { name: "AbortError" });
  assert.equal(signal.aborted, true);
  assert.deepEqual(await box.workspace.list(), []);
  assert.equal((await box.run("console.log(21*2)")).output, "42");
  entered = Promise.withResolvers();
  const job = box.run('await call("pause")');
  await entered.promise;
  const later = box.run("console.log(1)");
  const denied = Promise.all([job, later].map((p) => assert.rejects(p, { name: "AbortError" })));
  await box.close();
  await denied;
  await assert.rejects(box.run("console.log(2)"), /closed/);
  assert.equal(box.pending, 0);
  const fresh = host.sandbox();
  await host.close();
  await assert.rejects(fresh.evaluate("console.log(1)"), /closed/);
});

test("file counts, storage, output, host response sizes and CPU limits are enforced", async (t) => {
  const host = await setup(t);
  const box = host.box({
    workspace: memoryWorkspace(),
    limits: {
      maxFiles: 1,
      outputBytes: 6,
      maxCalls: 1,
      maxToolBytes: 16,
      storageBytes: 8,
      fuel: 20000000,
    },
    tools: {
      big: { description: "big", invoke: () => "a".repeat(100) },
      ok: { description: "small", invoke: () => 1 },
    },
  });
  t.after(() => box.close());
  for (const code of [
    'write("a","1");write("b","2")',
    'write("a","123456789")',
    'console.log("abcdefg")',
    'await call("big")',
    'await call("ok");await call("ok")',
    'write("a","1");while(true){}',
  ]) {
    await assert.rejects(box.run(code));
    assert.deepEqual(await box.workspace.list(), []);
  }
  assert.equal((await box.run('write("a","ok");console.log(await call("ok"))')).output, "1");
  assert.throws(() => host.sandbox({ limits: { typo: 1 } }), /Unknown/);
  await assert.rejects(box.run("console.log(1)", { implementation: "v8" }));
});

test("an implementation cannot bypass host validation or reuse an expired tool", async (t) => {
  const base = await setup(t);
  const profile = () => ({
    target: "local",
    implementation: "stub",
    memoryMiB: 128,
    local: true,
    capabilities: ["metered"],
  });
  let invoke,
    calls = 0;
  const engine = {
    profile,
    async execute(req, call) {
      invoke = call;
      if (req.code === "files")
        return {
          files: new Map([
            ["a", new Uint8Array()],
            ["a/b", new Uint8Array()],
          ]),
          output: "",
        };
      if (req.code === "extra") return { files: req.files, output: "a".repeat(100) };
      if (req.code === "tool") {
        await call("missing", null).catch(() => {});
      }
      return { files: req.files, output: "ok" };
    },
  };
  const runtime = new Truman(base.planner, [engine]);
  t.after(() => runtime.close());
  const sandbox = runtime.sandbox({
    limits: { outputBytes: 10 },
    tools: {
      ok: {
        description: "ok",
        invoke() {
          calls++;
          return 0;
        },
      },
    },
  });
  await assert.rejects(sandbox.evaluate("files"), /directory/);
  await assert.rejects(sandbox.evaluate("extra"), /Output/);
  await assert.rejects(sandbox.evaluate("tool"), /not granted/);
  await sandbox.evaluate("ok");
  await assert.rejects(invoke("ok", null));
  assert.equal(calls, 0);
});

test("workload timing is opt-in, scoped by workload, and skips tool waits", async (t) => {
  const host = await setup(t);
  const sandbox = host.sandbox({ tools: { echo: { description: "Echo", invoke: (x) => x } } });
  await sandbox.evaluate("console.log(0)");
  for (let i = 0; i < 2; i++) {
    const result = await sandbox.evaluate("console.log(1)", { workload: "filter" });
    assert.equal(result.decision.measured, false);
  }
  assert.equal((await sandbox.evaluate("console.log(2)", { workload: "filter" })).decision.measured, true);
  assert.equal((await sandbox.evaluate("console.log(3)", { workload: "sort" })).decision.measured, false);
  assert.equal((await sandbox.evaluate("console.log(3)")).decision.measured, false);
  for (let i = 0; i < 3; i++) {
    const result = await sandbox.evaluate('await call("echo",1)', { workload: "io" });
    assert.equal(result.decision.measured, false);
  }
});
