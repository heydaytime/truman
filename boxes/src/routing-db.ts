import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync } from "node:fs";
import { link, open, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { integer, observedMs } from "./common.js";
import type { ProfileStore } from "./regression.js";
import type { RoutingRecord } from "./learning.js";

/** Export one source's ordinary decisions for training. Never replace a prior session.
 * Training sees each pre-decision menu and the executed route's time, without model scores. */
export async function writeRoutingSession(path: string, session: string, records: readonly RoutingRecord[]) {
  if (typeof session !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(session))
    throw new Error("Invalid routing session name");
  const jobs = records.filter((r) => !r.selection.probe);
  if (!jobs.length) throw new Error("No ordinary jobs in routing session");
  if (jobs.some((r) => r.schema !== 1 || r.context.source !== jobs[0].context.source))
    throw new Error("Expected v1 records from a single source");
  const temporary = join(dirname(path), ".routing-" + randomUUID());
  const file = await open(temporary, "wx", 0o600);
  try {
    let chunk = "";
    try {
      for (const [seq, { context, selection, outcome }] of jobs.entries()) {
        const { target, implementation, parallelism } =
          context.options[integer("selected option", selection.index, 0, context.options.length - 1)];
        const { status, sentBytes } = outcome;
        const elapsedMs = observedMs(outcome);
        if (status === "ok" && elapsedMs === 0)
          throw new RangeError("Invalid training time for routing observation " + seq);
        const row = {
          schema: 1,
          session,
          sessionRows: jobs.length,
          seq,
          phase: "trial",
          condition: "observed",
          context,
          measurements: [],
          auto: { target, implementation, parallelism, status, sentBytes, elapsedMs },
        };
        chunk += JSON.stringify(row) + "\n";
        if (chunk.length >= 64 * 1024) {
          await file.writeFile(chunk);
          chunk = "";
        }
      }
      if (chunk) await file.writeFile(chunk);
    } finally {
      await file.close();
    }
    // Publish only a complete session. A hard link fails if another writer already won.
    await link(temporary, path);
  } finally {
    await unlink(temporary);
  }
}

/** One dedicated file in an application-private directory. Event logging is opt-in. */
export class RoutingDatabase implements ProfileStore {
  readonly #db: DatabaseSync;
  readonly #limit: number;
  constructor(path: string, options: { maxRecords?: number } = {}) {
    this.#limit = integer("maxRecords", options.maxRecords ?? 2048, 1, 100_000);
    if (!path) throw new Error("Supply a dedicated routing database path");
    if (path !== ":memory:") {
      const fd = openSync(path, "a", 0o600);
      try {
        if (process.platform !== "win32" && fstatSync(fd).mode & 0o077)
          throw new Error("Use a private routing database with mode 0600");
      } finally {
        closeSync(fd);
      }
    }
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec("PRAGMA busy_timeout=1000; PRAGMA trusted_schema=OFF;");
      this.#write(() => {
        const id = this.#db.prepare("PRAGMA application_id").get()!.application_id;
        const version = this.#db.prepare("PRAGMA user_version").get()!.user_version;
        if (id === 0 && version === 0 && !this.#db.prepare("SELECT name FROM sqlite_schema LIMIT 1").get()) {
          this.#db.exec(`
            PRAGMA application_id=1414681938;
            PRAGMA user_version=1;
            CREATE TABLE profiles (id TEXT UNIQUE NOT NULL, model TEXT NOT NULL) STRICT;
            CREATE TABLE observations (record TEXT NOT NULL) STRICT;
          `);
        } else if (id !== 1414681938 || version !== 1)
          throw new Error("Expected a Truman routing database v1");
      });
      this.#db.exec("PRAGMA journal_mode=WAL;");
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  #write(change: () => void) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      change();
      this.#db.exec("COMMIT");
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  read(key: string): ReturnType<ProfileStore["read"]> {
    const row = this.#db.prepare("SELECT model FROM profiles WHERE id=?").get(key);
    return row && JSON.parse(row.model as string);
  }

  update(key: string, change: Parameters<ProfileStore["update"]>[1]) {
    this.#write(() => {
      const value = change(this.read(key));
      this.#db
        .prepare("INSERT OR REPLACE INTO profiles(id,model) VALUES(?,?)")
        .run(key, JSON.stringify(value));
      this.#db.exec(
        "DELETE FROM profiles WHERE rowid < (SELECT rowid FROM profiles ORDER BY rowid DESC LIMIT 1 OFFSET 511)",
      );
    });
  }

  /** Supply directly as LearnedRouter.onRecord. Trials and verified probes are distinguished. */
  readonly record = (event: RoutingRecord) => {
    this.#write(() => {
      this.#db.prepare("INSERT INTO observations VALUES(?)").run(JSON.stringify(event));
      this.#db.prepare("DELETE FROM observations WHERE rowid <= last_insert_rowid() - ?").run(this.#limit);
    });
  };

  recent(limit = 100): RoutingRecord[] {
    integer("record limit", limit, 1, 100_000);
    return this.#db
      .prepare("SELECT record FROM observations ORDER BY rowid DESC LIMIT ?")
      .all(limit)
      .reverse()
      .map((row) => JSON.parse(row.record as string));
  }

  clear() {
    this.#write(() => this.#db.exec("DELETE FROM profiles; DELETE FROM observations;"));
  }
  close() {
    this.#db.close();
  }
}
