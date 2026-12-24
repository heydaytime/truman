import { parentPort, workerData } from "node:worker_threads";
import { Box } from "../box.js";
import type { Turn } from "../engine.js";
import type { Maximums } from "../settings.js";
import { type Report, type Reply, reply, type RunResult } from "../types.js";
import { type Database, open } from "./sql.js";
import { transport } from "./transport.js";
import { TURN_MS, Turns } from "./turns.js";

export interface ThreadData {
  memory: SharedArrayBuffer;
  slots: number;
  slot: number;
  wasm: WebAssembly.Module;
  maximums: Maximums;
  hosts: Record<string, string>;
}
export type ThreadTask = { file: string; code: string } | "stop";
export interface ThreadReply {
  reply: Reply;
  report: Report;
}

const { memory, slots, slot, wasm, maximums, hosts } = workerData as ThreadData;
const turns = new Turns(memory, slots),
  send = transport(hosts);
let current: { file: string; database: Database; box: Box } | undefined;
let interrupt = () => {};
let since = 0;

function turn(): Turn {
  let idle = 0;
  const waiting = (run: () => void) => {
    const from = performance.now();
    run();
    since = performance.now();
    idle += since - from;
  };
  waiting(() => turns.acquire(slot));
  idle = 0;
  return {
    check() {
      const used = performance.now() - since;
      if (used >= TURN_MS) waiting(() => turns.offer(slot, used));
      return turns.stopped(slot) ? "stopped" : null;
    },
    async rest(wait) {
      const stopped = new Promise<void>((resolve) => {
        interrupt = resolve;
      });
      turns.release(slot, performance.now() - since);
      if (!turns.stopped(slot)) await Promise.race([wait, stopped]);
      waiting(() => turns.acquire(slot));
    },
    idleMs: () => idle,
  };
}

parentPort!.on("message", async (task: ThreadTask) => {
  if (task === "stop") return interrupt();
  if (current?.file !== task.file) {
    current?.database.close();
    const database = open(task.file);
    current = { file: task.file, database, box: new Box(database, maximums) };
  }
  const { box } = current;
  const answer = await reply(
    () => box.run(task.code, { wasm, transport: send, turn: turn(), flush: async () => {} }) as Promise<RunResult>,
  );
  turns.release(slot, performance.now() - since);
  parentPort!.postMessage({ reply: answer, report: box.report() } satisfies ThreadReply);
});
