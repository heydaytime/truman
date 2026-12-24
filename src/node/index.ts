import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import { Box, operate } from "../box.js";
import { Fleet, type Host } from "../fleet.js";
import { Registry } from "../ledger.js";
import type { Maximums } from "../settings.js";
import { MB } from "../sql.js";
import { type Changes, invalid, TrumanError, type VisibleSettings } from "../types.js";
import { Scheduler } from "./scheduler.js";
import { type Database, open } from "./sql.js";

export * from "../types.js";
export type { BoxHandle } from "../fleet.js";

const MAXIMUMS: Maximums = {
  computeSeconds: 3600,
  seconds: 24 * 3600,
  memoryMB: 900,
  storageMB: 1024 ** 2,
  outputChars: 1_000_000,
};
const OPEN = 64;

export interface TrumanOptions {
  dir: string;
  cores?: number;
  memoryMB?: number;
  hosts?: Record<string, string>;
}

function share(value: unknown): number {
  if (typeof value !== "number" || !(value > 0 && value <= 1000))
    throw invalid("share must be a number above 0 and up to 1000");
  return value;
}

class NodeHost implements Host {
  private readonly database: Database;
  private readonly entries: Registry;
  private readonly scheduler: Scheduler;
  private readonly opened = new Map<string, { database: Database; box: Box }>();
  private readonly boxes: string;
  private readonly names = new Map<string, string>();

  constructor({
    dir,
    cores = availableParallelism(),
    memoryMB = Math.floor(totalmem() / MB / 2),
    hosts = {},
  }: TrumanOptions) {
    this.boxes = join(dir, "boxes");
    mkdirSync(this.boxes, { recursive: true, mode: 0o700 });
    try {
      this.database = open(join(dir, "truman.db"), { alone: true });
    } catch (error) {
      throw /locked/.test((error as Error).message) ? new Error(`truman: another process is using ${dir}`) : error;
    }
    if (!this.database.all("SELECT 1 FROM sqlite_master WHERE name = 'box'").length)
      this.database.transaction(() => Registry.schema(this.database));
    this.entries = new Registry(this.database);
    const wasm = new WebAssembly.Module(readFileSync(new URL("./quickjs.wasm", import.meta.url)));
    this.scheduler = new Scheduler({
      cores,
      memoryMB,
      slots: Math.min(256, cores * 8),
      wasm,
      maximums: MAXIMUMS,
      hosts,
      finished: (id, report) => {
        const box = report ? null : this.open(id);
        box?.lost();
        this.entries.report(this.names.get(id)!, report ?? box!.report());
      },
    });
  }

  private file(id: string): string {
    return join(this.boxes, `${id}.db`);
  }

  private open(id: string): Box {
    const kept = this.opened.get(id);
    this.opened.delete(id);
    if (this.opened.size >= OPEN) this.close(this.opened.keys().next().value!);
    const entry =
      kept ??
      (() => {
        const database = open(this.file(id));
        return { database, box: new Box(database, MAXIMUMS) };
      })();
    this.opened.set(id, entry);
    return entry.box;
  }
  private close(id: string): void {
    this.opened.get(id)?.database.close();
    this.opened.delete(id);
  }

  async registry(operation: string, ...args: any[]): Promise<any> {
    return (this.entries as any)[operation](...args);
  }

  async box(name: string, operation: string, ...args: any[]): Promise<any> {
    const row = this.entries.get(name);
    if (!row) throw new TrumanError("NOT_FOUND", `there is no box "${name}"; make it with create()`);
    const { id, settings } = row;
    if (operation === "create") {
      const { share: given = 1, ...changes } = args[0] as Changes,
        chosen = share(given),
        database = open(this.file(id));
      try {
        return { ...Box.create(database, name, changes, MAXIMUMS).settings(), share: chosen };
      } finally {
        database.close();
      }
    }
    if (operation === "destroy") {
      await this.scheduler.forget(id);
      this.close(id);
      for (const suffix of ["", "-wal", "-shm"]) rmSync(this.file(id) + suffix, { force: true });
      this.names.delete(id);
      return;
    }
    if (!existsSync(this.file(id)))
      throw new TrumanError("NOT_FOUND", `the box "${name}" was never finished; destroy() it and create it again`);
    const current = (settings as VisibleSettings).share ?? 1;
    if (operation === "run") {
      this.names.set(id, name);
      return this.scheduler.run(id, this.file(id), current, settings.limits.memoryMB, args[0]);
    }
    if (operation === "stop") return this.scheduler.stop(id);
    if (operation === "update") {
      const { share: given = current, ...changes } = args[0] as Changes,
        chosen = share(given),
        next = this.open(id).update(changes);
      this.scheduler.share(id, chosen);
      return { ...next, share: chosen };
    }
    const value = operate(this.open(id), operation, args);
    if (operation === "settings") return { ...(value as object), share: current };
    if (operation === "usage") return { ...(value as object), ...this.scheduler.state(id) };
    if (["write", "remove", "save", "restore", "discard", "import"].includes(operation))
      this.entries.report(name, this.open(id).report());
    return value;
  }

  async shutdown(): Promise<void> {
    await this.scheduler.close();
    for (const id of [...this.opened.keys()]) this.close(id);
    this.database.close();
  }
}

export class Truman extends Fleet {
  constructor(options: TrumanOptions) {
    super(new NodeHost(options));
  }
  close(): Promise<void> {
    return (this.host as NodeHost).shutdown();
  }
}
