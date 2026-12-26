import type { EngineRequest, EngineResult } from "./protocol.js";
import { bind } from "./abi.mjs";
import { execute } from "./runtime/quickjs.js";

export type Job = EngineRequest | { input: Uint8Array; limits: { memoryMiB: number } };
export type Reply = EngineResult | Uint8Array;
export type ParentMessage =
  | { type: "run"; id: number; request: Job; module?: WebAssembly.Module }
  | { type: "tool"; id: number; seq: number; ok: boolean; value?: unknown };
export type ChildMessage =
  | { type: "result"; id: number; result: Reply }
  | { type: "error"; id: number; message: string }
  | { type: "call"; id: number; seq: number; name: string; input: unknown };

export function workerLoop(send: (msg: ChildMessage) => void) {
  let compiled: WebAssembly.Module | undefined;
  let running: number | undefined;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  return async (msg: ParentMessage) => {
    const { id } = msg;
    if (msg.type === "tool") {
      if (running !== id) return;
      const entry = pending.get(msg.seq);
      pending.delete(msg.seq);
      if (msg.ok) entry?.resolve(msg.value);
      else entry?.reject(new Error("Tool call failed"));
      return;
    }
    if (running !== undefined) throw new Error("Worker already executing");
    running = id;
    let seq = 0;
    try {
      compiled ??= msg.module;
      if (!compiled) throw new Error("Missing script engine");
      const result =
        "input" in msg.request
          ? bind(compiled)(msg.request.input).slice()
          : await execute(
              compiled,
              msg.request,
              (name, input) =>
                new Promise((resolve, reject) => {
                  pending.set(++seq, { resolve, reject });
                  send({ type: "call", id, seq, name, input });
                }),
            );
      send({ type: "result", id, result });
    } catch (e) {
      send({
        type: "error",
        id,
        message: e instanceof Error ? e.message.slice(0, 1024) : "Guest execution failed",
      });
    } finally {
      pending.clear();
      running = undefined;
    }
  };
}
