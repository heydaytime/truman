import { Worker } from "node:worker_threads";
import type { Maximums } from "../settings.js";
import { type Report, type RunResult, TrumanError, unwrap } from "../types.js";
import type { ThreadData, ThreadReply, ThreadTask } from "./thread.js";
import { Turns } from "./turns.js";

const QUEUE = 100;
const IDLE_MS = 60_000;

interface Job {
  order: number;
  code: string;
  memoryMB: number;
  done(result: RunResult): void;
  fail(error: Error): void;
}
interface Lane {
  id: string;
  file: string;
  share: number;
  served: number;
  queue: Job[];
  closing: boolean;
  thread?: Thread;
  idle: (() => void)[];
}
interface Thread {
  slot: number;
  worker: Worker;
  lane?: Lane;
  job?: Job;
  last?: string;
  timer?: NodeJS.Timeout;
}

export interface SchedulerOptions {
  cores: number;
  memoryMB: number;
  slots: number;
  wasm: WebAssembly.Module;
  maximums: Maximums;
  hosts: Record<string, string>;
  finished(id: string, report: Report | null): void;
}

export class Scheduler {
  private readonly turns: Turns;
  private readonly lanes = new Map<string, Lane>();
  private readonly threads = new Map<number, Thread>();
  private usedMB = 0;
  private order = 0;
  private closed = false;

  constructor(private readonly options: SchedulerOptions) {
    this.turns = Turns.make(options.slots, options.cores);
  }

  run(id: string, file: string, share: number, memoryMB: number, code: string): Promise<RunResult> {
    if (this.closed) throw new TrumanError("CLOSED", "truman is closed");
    if (memoryMB > this.options.memoryMB)
      throw new TrumanError(
        "INVALID",
        `a run of this box needs ${memoryMB} MB and truman may use ${this.options.memoryMB} MB`,
      );
    let lane = this.lanes.get(id);
    if (!lane) this.lanes.set(id, (lane = { id, file, share, served: 0, queue: [], closing: false, idle: [] }));
    if (lane.closing) throw new TrumanError("NOT_FOUND", "this box is being destroyed");
    if (lane.queue.length >= QUEUE) throw new TrumanError("BUSY", `this box already has ${QUEUE} runs waiting`);
    return new Promise((done, fail) => {
      lane.queue.push({ order: this.order++, code, memoryMB, done, fail });
      this.pump();
    });
  }

  state(id: string) {
    const lane = this.lanes.get(id);
    return { running: lane?.thread !== undefined, queued: lane?.queue.length ?? 0 };
  }

  share(id: string, share: number): void {
    const lane = this.lanes.get(id);
    if (!lane) return;
    lane.share = share;
    if (lane.thread) this.turns.share(lane.thread.slot, share);
  }

  async stop(id: string): Promise<void> {
    const lane = this.lanes.get(id);
    if (!lane) return;
    for (const job of lane.queue.splice(0)) job.fail(new TrumanError("CLOSED", "stopped before it started"));
    if (!lane.thread) return;
    this.turns.stop(lane.thread.slot);
    lane.thread.worker.postMessage("stop" satisfies ThreadTask);
    await new Promise<void>((resolve) => lane.idle.push(resolve));
  }

  async forget(id: string): Promise<void> {
    const lane = this.lanes.get(id);
    if (lane) lane.closing = true;
    await this.stop(id);
    this.lanes.delete(id);
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.lanes.keys()].map((id) => this.stop(id)));
    await Promise.all(
      [...this.threads.values()].map(({ worker, timer }) => {
        clearTimeout(timer);
        return worker.terminate();
      }),
    );
  }

  private pump(): void {
    for (;;) {
      let lane: Lane | undefined;
      for (const each of this.lanes.values())
        if (each.queue.length && !each.thread && (!lane || each.queue[0].order < lane.queue[0].order)) lane = each;
      if (!lane || this.usedMB + lane.queue[0].memoryMB > this.options.memoryMB) return;
      const thread = this.thread(lane.id);
      if (!thread) return;
      const job = lane.queue.shift()!;
      this.usedMB += job.memoryMB;
      clearTimeout(thread.timer);
      Object.assign(thread, { lane, job, last: lane.id });
      lane.thread = thread;
      this.turns.prepare(thread.slot, lane.served, lane.share);
      thread.worker.ref();
      thread.worker.postMessage({ file: lane.file, code: job.code } satisfies ThreadTask);
    }
  }

  private thread(id: string): Thread | undefined {
    const free = [...this.threads.values()].filter((thread) => !thread.job);
    if (free.length) return free.find((thread) => thread.last === id) ?? free[0];
    let slot = 0;
    while (this.threads.has(slot)) slot++;
    if (slot >= this.options.slots) return undefined;
    const { slots, wasm, maximums, hosts } = this.options;
    const worker = new Worker(new URL("./thread.js", import.meta.url), {
      execArgv: ["--disable-warning=ExperimentalWarning"],
      workerData: { memory: this.turns.memory, slots, slot, wasm, maximums, hosts } satisfies ThreadData,
    });
    const thread: Thread = { slot, worker };
    worker.on("message", ({ reply, report }: ThreadReply) =>
      this.finish(thread, report, (job) => job.done(unwrap(reply))),
    );
    worker.on("error", (error) => {
      console.error("truman: a thread failed:", error);
    });
    worker.on("exit", () => {
      this.threads.delete(slot);
      clearTimeout(thread.timer);
      if (!thread.job) return;
      this.turns.release(slot);
      this.finish(thread, null, () => {
        throw new TrumanError("LOST", "the thread running this script failed");
      });
    });
    this.threads.set(slot, thread);
    return thread;
  }

  private finish(thread: Thread, report: Report | null, settle: (job: Job) => void): void {
    const lane = thread.lane!,
      job = thread.job!;
    this.usedMB -= job.memoryMB;
    lane.served = this.turns.total(thread.slot);
    lane.thread = thread.lane = thread.job = undefined;
    this.options.finished(lane.id, report);
    try {
      settle(job);
    } catch (error) {
      job.fail(error as Error);
    }
    for (const resolve of lane.idle.splice(0)) resolve();
    if (this.threads.has(thread.slot)) {
      thread.worker.unref();
      thread.timer = setTimeout(() => {
        if (!thread.job) {
          this.threads.delete(thread.slot);
          void thread.worker.terminate();
        }
      }, IDLE_MS).unref();
    }
    if (!this.closed) this.pump();
  }
}
