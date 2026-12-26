import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoxClient } from "@truman/box/client";
import { startBoxServer } from "@truman/box/server";
import { createTruman, scriptHandler } from "@truman/box/node";
import { application, summarize } from "../examples/application.mjs";

test("stateless placement offloads only the app's explicit projection, with no implicit retry", async (t) => {
  const token = randomBytes(32).toString("hex");
  const directory = await mkdtemp(join(tmpdir(), "truman-test-"));
  const service = await startBoxServer({ directory, credentials: { customer: token } });
  const host = await createTruman();
  const remote = new BoxClient({ url: service.url, token });
  const sent = [];
  const client = {
    implementation: remote.implementation,
    evaluate(req, signal) {
      sent.push(structuredClone(req));
      return remote.evaluate(req, signal);
    },
  };
  assert.throws(
    () =>
      scriptHandler(
        { target: "home", implementation: "v8", memoryMiB: 128, local: false },
        { client: remote },
      ),
    /must agree/,
  );
  const { box, task, agent } = application(host, client);
  const privateApp = application(host, client, { localOnly: true });
  t.after(async () => {
    await box.close();
    await privateApp.box.close();
    await host.close();
    await service.close();
    await rm(directory, { recursive: true, force: true });
  });
  const small = { code: summarize, input: [20, 22] };
  const large = { code: summarize, input: Array(60).fill(1) };
  const onDevice = await task.run(small);
  assert.equal(onDevice.decision.target, "device");
  assert.equal(onDevice.value.output, "42");
  assert.equal(onDevice.sentBytes, 0);
  assert.equal(sent.length, 0);
  const onServer = await task.run(large);
  assert.equal(onServer.decision.target, "home");
  assert.equal(onServer.value.output, "60");
  assert.equal(onServer.sentBytes, Buffer.byteLength(JSON.stringify(large)));
  assert.deepEqual(sent, [large]);
  assert.equal((await task.run(large, { target: "device" })).value.output, "60");
  assert.equal((await task.run(small, { target: "home" })).value.output, "42");
  assert.deepEqual(sent, [large, small]);
  await assert.rejects(privateApp.task.run(large, { target: "home" }), /local execution/);
  assert.equal((await privateApp.task.run(large)).sentBytes, 0);
  await assert.rejects(
    task.run({ code: summarize, input: Array(20000).fill(1) }, { target: "home" }),
    /maxRemoteBytes/,
  );
  await assert.rejects(task.run({ ...large, extra: "denied" }, { target: "home" }), /Expected only/);
  assert.equal(sent.length, 2);
  await box.workspace.write("local", JSON.stringify({ name: "never-uploaded", counts: large.input }));
  const result = await agent.execute({
    code: 'const {counts}=JSON.parse(read("local")); const total=await call("total",counts); write("total",total.output); console.log(total.output)',
  });
  assert.equal(result.output, "60");
  assert.equal(await box.workspace.readText("total"), "60");
  assert.deepEqual(sent, [large, small, large]);
  const receipt = box.history().at(-1).calls[0].task;
  assert.equal(receipt.target, "home");
  assert.equal(receipt.sentBytes, onServer.sentBytes);
  assert.doesNotMatch(JSON.stringify(box.history()), /never-uploaded|input.json/);
  await assert.rejects(agent.execute({ code: 'await call("total",["never-uploaded"])' }));
  assert.equal(sent.length, 3);
  await service.close();
  await assert.rejects(task.run(large, { target: "home" }));
  assert.equal(sent.length, 4);
  assert.equal((await task.run(small, { target: "device" })).value.output, "42");
});
