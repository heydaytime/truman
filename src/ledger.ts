import { MB, type Sql } from "./sql.js";
import type { Counters, Hour, Report, RequestRecord, RunRecord, RunResult } from "./types.js";

const KEPT_HOURS = 32 * 24;
const KEPT_RUNS = 500;
const KEPT_CODE = 64 * 1024;
const KEPT_REQUESTS = 200;

export const none = (): Counters => ({
  runs: 0,
  failures: 0,
  stoppedCompute: 0,
  stoppedTime: 0,
  stoppedMemory: 0,
  stoppedByUser: 0,
  lost: 0,
  computeSeconds: 0,
  seconds: 0,
  requests: 0,
  bytesIn: 0,
  bytesOut: 0,
});
export function add(to: Counters, from: Partial<Counters>, sign = 1): Counters {
  const result = { ...to };
  for (const [key, value] of Object.entries(from)) result[key as keyof Counters] += sign * value;
  return result;
}
const COUNTER = {
  compute: "stoppedCompute",
  time: "stoppedTime",
  memory: "stoppedMemory",
  stopped: "stoppedByUser",
  lost: "lost",
} as const;

export class Hours {
  constructor(private readonly sql: Sql) {}

  static schema(sql: Sql): void {
    sql.all("CREATE TABLE hour(hour INTEGER PRIMARY KEY, counters TEXT NOT NULL)");
    sql.all("CREATE TABLE total(counters TEXT NOT NULL, active INTEGER)");
    sql.all("INSERT INTO total VALUES(?, NULL)", JSON.stringify(none()));
  }

  record(change: Partial<Counters>): void {
    const now = Date.now(),
      hour = Math.floor(now / 3_600_000);
    const row = this.sql.all("SELECT counters FROM hour WHERE hour = ?", hour)[0];
    this.sql.all(
      "INSERT OR REPLACE INTO hour VALUES(?, ?)",
      hour,
      JSON.stringify(add(row ? JSON.parse(row.counters) : none(), change)),
    );
    this.sql.all("UPDATE total SET counters = ?, active = ?", JSON.stringify(add(this.total(), change)), now);
    if (!row) this.sql.all("DELETE FROM hour WHERE hour < ?", hour - KEPT_HOURS);
  }

  total(): Counters {
    return JSON.parse(this.sql.all("SELECT counters FROM total")[0].counters);
  }
  active(): string | null {
    const { active } = this.sql.all("SELECT active FROM total")[0];
    return active && new Date(active).toISOString();
  }

  month(): Counters {
    const now = new Date(),
      start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth()) / 3_600_000;
    return this.sql
      .all("SELECT counters FROM hour WHERE hour >= ?", start)
      .reduce<Counters>((sum, row) => add(sum, JSON.parse(row.counters)), none());
  }

  list(): Hour[] {
    return this.sql
      .all("SELECT hour, counters FROM hour ORDER BY hour")
      .map(({ hour, counters }) => ({ hour: new Date(hour * 3_600_000).toISOString(), ...JSON.parse(counters) }));
  }
}

export class Runs {
  constructor(
    private readonly sql: Sql,
    private readonly hours: Hours,
  ) {}

  static schema(sql: Sql): void {
    sql.all(`CREATE TABLE run(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      code TEXT NOT NULL,
      running INTEGER NOT NULL,
      stopped TEXT,
      output TEXT NOT NULL DEFAULT '',
      error TEXT,
      compute REAL NOT NULL DEFAULT 0,
      seconds REAL NOT NULL DEFAULT 0,
      requests TEXT NOT NULL DEFAULT '[]'
    )`);
  }

  begin(code: string): number {
    return this.sql.transaction(() => {
      this.lost();
      const [{ id }] = this.sql.all(
        "INSERT INTO run(at, code, running) VALUES(?, ?, 1) RETURNING id",
        Date.now(),
        code.slice(0, KEPT_CODE),
      );
      this.sql.all("DELETE FROM run WHERE id <= ?", id - KEPT_RUNS);
      return id;
    });
  }

  lost(): void {
    this.sql.transaction(() => {
      for (const { id } of this.sql.all("SELECT id FROM run WHERE running = 1")) {
        this.sql.all(
          "UPDATE run SET running = 0, stopped = 'lost', error = 'The host stopped before this run finished.' WHERE id = ?",
          id,
        );
        this.hours.record({ runs: 1, failures: 1, lost: 1 });
      }
    });
  }

  finish(result: RunResult, requests: RequestRecord[]): void {
    const { id, ok, output, error, stopped, computeSeconds, seconds } = result;
    this.sql.transaction(() => {
      this.sql.all(
        "UPDATE run SET running = 0, stopped = ?, output = ?, error = ?, compute = ?, seconds = ?, requests = ? WHERE id = ?",
        stopped,
        output,
        error,
        computeSeconds,
        seconds,
        JSON.stringify(requests.slice(0, KEPT_REQUESTS)),
        id,
      );
      this.hours.record({
        runs: 1,
        failures: ok ? 0 : 1,
        computeSeconds,
        seconds,
        requests: requests.length,
        ...(stopped ? { [COUNTER[stopped]]: 1 } : {}),
        bytesIn: requests.reduce((sum, request) => sum + request.bytesIn, 0),
        bytesOut: requests.reduce((sum, request) => sum + request.bytesOut, 0),
      });
    });
  }

  list({ limit = 50, before = Number.MAX_SAFE_INTEGER }: { limit?: number; before?: number } = {}): RunRecord[] {
    return this.sql
      .all("SELECT * FROM run WHERE id < ? ORDER BY id DESC LIMIT ?", before, Math.min(limit, KEPT_RUNS))
      .map((row) => ({
        id: row.id,
        at: new Date(row.at).toISOString(),
        code: row.code,
        running: row.running === 1,
        ok: row.running === 0 && row.error === null,
        output: row.output,
        error: row.error,
        stopped: row.stopped,
        computeSeconds: row.compute,
        seconds: row.seconds,
        requests: JSON.parse(row.requests),
      }));
  }
}

export class Registry {
  private readonly hours: Hours;
  constructor(private readonly sql: Sql) {
    this.hours = new Hours(sql);
  }

  static schema(sql: Sql): void {
    Hours.schema(sql);
    sql.all(
      "CREATE TABLE box(name TEXT PRIMARY KEY, id TEXT NOT NULL, created INTEGER NOT NULL, settings TEXT NOT NULL, report TEXT NOT NULL)",
    );
  }

  private row(name: string) {
    return this.sql.all("SELECT * FROM box WHERE name = ?", name)[0];
  }

  add(name: string, id: string): boolean {
    if (this.row(name)) return false;
    const report: Report = { total: none(), storageMB: 0, files: 0, lastActive: null };
    this.sql.all("INSERT INTO box VALUES(?, ?, ?, '{}', ?)", name, id, Date.now(), JSON.stringify(report));
    return true;
  }

  get(name: string): { id: string; settings: any } | undefined {
    const row = this.row(name);
    return row && { id: row.id, settings: JSON.parse(row.settings) };
  }
  settings(name: string, settings: object): void {
    this.sql.all("UPDATE box SET settings = ? WHERE name = ?", JSON.stringify(settings), name);
  }
  remove(name: string): void {
    this.sql.all("DELETE FROM box WHERE name = ?", name);
  }

  report(name: string, report: Report): void {
    this.sql.transaction(() => {
      const row = this.row(name);
      if (!row) return;
      const change = add(report.total, (JSON.parse(row.report) as Report).total, -1);
      this.sql.all("UPDATE box SET report = ? WHERE name = ?", JSON.stringify(report), name);
      if (change.runs) this.hours.record(change);
    });
  }

  list() {
    return this.sql.all("SELECT * FROM box ORDER BY name").map(({ name, created, settings, report }) => ({
      name,
      created: new Date(created).toISOString(),
      settings: JSON.parse(settings),
      ...JSON.parse(report),
    }));
  }

  usage() {
    const boxes = this.list();
    return {
      boxes: boxes.length,
      storageMB: boxes.reduce((sum, box) => sum + box.storageMB, 0),
      files: boxes.reduce((sum, box) => sum + box.files, 0),
      total: this.hours.total(),
      month: this.hours.month(),
      hours: this.hours.list(),
    };
  }
}

export const megabytes = (bytes: number) => Math.round((bytes / MB) * 1000) / 1000;
