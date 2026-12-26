import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentTool, createTruman, memoryWorkspace, scriptHandler, taskTool } from "@truman/box/node";
import { BoxClient } from "@truman/box/client";
import { startBoxServer } from "@truman/box/server";
import { pathToFileURL } from "node:url";

// The host supplies the program. The agent can request only this operation.
export const summarize =
  'const records = JSON.parse(read("input.json")); console.log(records.reduce((a,b)=>a+b,0));';

export function application(truman, client, policy = { maxRemoteBytes: 16384 }) {
  const local = scriptHandler(
    {
      target: "device",
      implementation: "quickjs",
      local: true,
      memoryMiB: 64,
      slots: 2,
      cpus: 2,
      baseMs: 1,
      msPerUnit: 0.5,
    },
    { sandbox: truman.sandbox() },
  );
  const remote = scriptHandler(
    {
      target: "home",
      implementation: "quickjs",
      local: false,
      memoryMiB: 128,
      slots: 2,
      cpus: 2,
      baseMs: 10,
      msPerUnit: 0.01,
      uploadMbps: 20,
    },
    { client },
  );
  // Timings illustrate a device with a slower CPU. Production hosts supply measured profiles.
  const task = truman.task([local, remote], { policy, workUnits: ({ input }) => Math.max(1, input.length) });
  const total = taskTool(task, "Total a list of up to 512 unsigned counts", (input) => {
    if (
      !Array.isArray(input) ||
      input.length > 512 ||
      !input.every((i) => Number.isSafeInteger(i) && i >= 0 && i < 1e6)
    )
      throw Error("Expected unsigned counts");
    return { code: summarize, input };
  });
  const box = truman.box({ workspace: memoryWorkspace(), tools: { total } });
  return { task, box, agent: agentTool(box) };
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "truman-example-"));
  const truman = await createTruman();
  const token = randomBytes(32).toString("hex");
  let service;
  try {
    service = await startBoxServer({ credentials: { example: token }, directory: dir });
    const { task, box, agent } = application(truman, new BoxClient({ url: service.url, token }));
    try {
      for (const input of [[20, 22], Array(100).fill(1)]) {
        const item = await task.run({ code: summarize, input });
        console.log({ target: item.decision.target, bytesSent: item.sentBytes, output: item.value.output });
      }
      await box.workspace.write(
        "customer.json",
        JSON.stringify({ name: "Private customer", counts: [20, 22] }),
      );
      const result = await agent.execute({
        code: 'const x=JSON.parse(read("customer.json")); const total=await call("total",x.counts); write("answer",total.output); console.log(total.output)',
      });
      console.log("Agent total", result.output);
    } finally {
      await box.close();
    }
  } finally {
    await service?.close();
    await truman.close();
    await rm(dir, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
