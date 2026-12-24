import { execute, type Turn } from "./engine.js";
import { Files, type Cursor, type Piece } from "./files.js";
import { Hours, megabytes, Runs } from "./ledger.js";
import { manual } from "./manual.js";
import { Door, type Transport } from "./network.js";
import { change, type Maximums, starting, visible } from "./settings.js";
import { MB, type Sql } from "./sql.js";
import {
  type Budget,
  type Changes,
  invalid,
  type ReadOptions,
  type Report,
  type RunResult,
  type Settings,
  TrumanError,
} from "./types.js";

const CODE_CHARS = 2 * MB;
const VERSION = 1;

export interface RunHost {
  wasm: WebAssembly.Module;
  transport: Transport;
  turn: Turn;
  flush(): Promise<void>;
}

export class Box {
  private readonly files: Files;
  private readonly hours: Hours;
  private readonly runs: Runs;

  constructor(
    private readonly sql: Sql,
    private readonly maximums: Maximums,
  ) {
    this.files = new Files(sql);
    this.hours = new Hours(sql);
    this.runs = new Runs(sql, this.hours);
  }

  static exists(sql: Sql): boolean {
    if (!sql.all("SELECT 1 FROM sqlite_master WHERE name = 'box'").length) return false;
    const [{ version }] = sql.all("SELECT version FROM box");
    if (version !== VERSION)
      throw new Error(`this box was made by another version of truman (${version}, not ${VERSION})`);
    return true;
  }

  static create(sql: Sql, name: string, changes: Changes, maximums: Maximums): Box {
    const settings = change(starting(maximums), changes, maximums);
    sql.transaction(() => {
      if (Box.exists(sql)) throw new TrumanError("EXISTS", `there is already a box "${name}"`);
      sql.all("CREATE TABLE box(version INTEGER NOT NULL, name TEXT NOT NULL, settings TEXT NOT NULL)");
      sql.all("INSERT INTO box VALUES(?, ?, ?)", VERSION, name, JSON.stringify(settings));
      Files.schema(sql);
      Hours.schema(sql);
      Runs.schema(sql);
    });
    return new Box(sql, maximums);
  }

  private get current(): Settings {
    return JSON.parse(this.sql.all("SELECT settings FROM box")[0].settings);
  }
  private get storage(): number {
    return this.current.limits.storageMB * MB;
  }
  get name(): string {
    return this.sql.all("SELECT name FROM box")[0].name;
  }

  settings() {
    return visible(this.current);
  }
  update(changes: Changes) {
    const next = change(this.current, changes, this.maximums);
    this.sql.all("UPDATE box SET settings = ?", JSON.stringify(next));
    return visible(next);
  }
  manual(): string {
    return manual(this.settings());
  }

  read(path: string, options?: ReadOptions): string {
    return this.files.text(path, options);
  }
  bytes(path: string): Uint8Array {
    return this.files.bytes(path);
  }
  write(path: string, data: string | Uint8Array): void {
    this.files.write(path, data, this.storage);
  }
  remove(path: string): void {
    this.files.remove(path);
  }
  list(folder?: string) {
    return this.files.list(folder);
  }

  save(copy: string): void {
    this.files.save(copy, this.storage);
  }
  restore(copy: string): void {
    this.files.restore(copy, this.storage);
  }
  discard(copy: string): void {
    this.files.discard(copy);
  }
  copies() {
    return this.files.copies();
  }
  export(copy: string, after: Cursor | null) {
    return this.files.export(copy, after);
  }
  import(pieces: Piece[]): void {
    this.files.import(pieces, this.storage);
  }

  report(): Report {
    return {
      total: this.hours.total(),
      storageMB: megabytes(this.files.usedBytes),
      files: this.files.count,
      lastActive: this.hours.active(),
    };
  }
  usage() {
    const { budget, limits } = this.current;
    return {
      ...this.report(),
      month: this.hours.month(),
      hours: this.hours.list(),
      budget,
      storageLimitMB: limits.storageMB,
    };
  }
  history(options?: { limit?: number; before?: number }) {
    return this.runs.list(options);
  }
  lost(): void {
    this.runs.lost();
  }

  private remaining(budget: Budget): Required<Budget> {
    const month = this.hours.month(),
      left = { computeSeconds: Infinity, runs: Infinity, requests: Infinity };
    for (const [key, value] of Object.entries(budget) as [keyof Budget, number][]) {
      left[key] = value - month[key];
      if (left[key] <= 0 && key !== "requests")
        throw new TrumanError(
          "BUDGET",
          `this box has used its ${value} ${key === "runs" ? "runs" : "compute seconds"} for this month`,
        );
    }
    return left;
  }

  async run(code: string, host: RunHost): Promise<RunResult> {
    if (typeof code !== "string") throw invalid("run() takes JavaScript as text");
    if (code.length > CODE_CHARS) throw invalid(`the code is longer than ${CODE_CHARS} characters`);
    const { limits, network, secrets, budget } = this.current,
      left = this.remaining(budget);
    const id = this.runs.begin(code),
      cancel = new AbortController(),
      door = new Door(network, secrets, host.transport, cancel.signal, left.requests);
    await host.flush();
    const started = Date.now();
    const { output, error, stopped, computeSeconds } = await execute(host.wasm, {
      code,
      limits,
      computeSeconds: left.computeSeconds,
      files: this.files,
      door,
      turn: host.turn,
      started,
      cancel: () => cancel.abort(),
    });
    const seconds = (Date.now() - started) / 1000;
    const result: RunResult = {
      id,
      ok: error === null,
      output,
      error,
      stopped,
      computeSeconds,
      seconds,
      requests: door.records.length,
    };
    this.runs.finish(result, door.records);
    return result;
  }
}

const OPERATIONS = [
  "settings",
  "update",
  "manual",
  "read",
  "bytes",
  "write",
  "remove",
  "list",
  "save",
  "restore",
  "discard",
  "copies",
  "export",
  "import",
  "usage",
  "history",
] as const;
export type Operation = (typeof OPERATIONS)[number];
export function operate(box: Box, operation: string, args: unknown[]): unknown {
  if (!OPERATIONS.includes(operation as Operation)) throw invalid(`there is no operation "${operation}"`);
  return (box[operation as Operation] as (...args: unknown[]) => unknown).apply(box, args);
}
