import { DurableObject } from "cloudflare:workers";
import wasm from "../vendor/quickjs/quickjs.wasm";
import { Box, operate } from "./box.js";
import { Fleet, type Host } from "./fleet.js";
import { Registry } from "./ledger.js";
import type { Transport } from "./network.js";
import type { Maximums } from "./settings.js";
import type { Sql } from "./sql.js";
import { type Changes, invalid, type Reply, reply, TrumanError, unwrap } from "./types.js";

export * from "./types.js";
export type { BoxHandle } from "./fleet.js";

const MAXIMUMS: Maximums = {
  computeSeconds: 20,
  seconds: 900,
  memoryMB: 64,
  storageMB: 9 * 1024,
  outputChars: 1_000_000,
};
const QUEUE = 100;
const REPORT_MS = 60_000;
const REGISTRY = "registry";

const transport: Transport = async ({ url, method, headers, body, signal }) => {
  const response = await fetch(url, { method, headers, body, signal, redirect: "manual" });
  return {
    status: response.status,
    statusText: response.statusText,
    headers: Object.fromEntries(response.headers),
    body: response.body as unknown as AsyncIterable<Uint8Array> | null,
  };
};

export interface Namespace {
  idFromName(name: string): any;
  get(id: any): any;
}
export interface TrumanEnv {
  TRUMAN: Namespace;
}

export class TrumanObject extends DurableObject<TrumanEnv> {
  private opened?: Box;
  private line: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private running = false;
  private stopping = 0;
  private interrupt = () => {};

  constructor(ctx: any, env: TrumanEnv) {
    super(ctx, env);
    if (!env.TRUMAN) throw new Error('truman: name the Durable Object binding "TRUMAN" in the Worker\'s configuration');
  }

  private get sql(): Sql {
    const { storage } = this.ctx;
    return {
      all: (query, ...params) => storage.sql.exec(query, ...params).toArray(),
      transaction: (run) => storage.transactionSync(run),
    };
  }
  private get box(): Box {
    if (this.opened) return this.opened;
    if (!Box.exists(this.sql)) throw new TrumanError("NOT_FOUND", "there is no such box; make it with create()");
    return (this.opened = new Box(this.sql, MAXIMUMS));
  }

  onRegistry(operation: string, args: unknown[]): Promise<Reply> {
    return reply(() => {
      if (!this.sql.all("SELECT 1 FROM sqlite_master WHERE name = 'box'").length)
        this.sql.transaction(() => Registry.schema(this.sql));
      return (new Registry(this.sql) as any)[operation](...args);
    });
  }

  onBox(name: string, operation: string, args: any[]): Promise<Reply> {
    return reply(async () => {
      if (operation === "create" || operation === "update") {
        const { share, ...changes } = args[0] as Changes;
        if (share !== undefined)
          throw invalid("share works only on your own machine; Cloudflare decides where boxes run");
        if (operation === "update") return this.box.update(changes);
        return (this.opened = Box.create(this.sql, name, changes, MAXIMUMS)).settings();
      }
      if (operation === "destroy") {
        do await this.stop();
        while (this.running || this.queued);
        return this.ctx.blockConcurrencyWhile(async () => {
          await this.ctx.storage.deleteAlarm();
          await this.ctx.storage.deleteAll();
          this.opened = undefined;
        });
      }
      if (operation === "run") return this.run(args[0]);
      if (operation === "stop") {
        void this.box;
        return this.stop();
      }
      const value = operate(this.box, operation, args);
      if (operation === "usage") return { ...(value as object), running: this.running, queued: this.queued };
      if (["write", "remove", "save", "restore", "discard", "import"].includes(operation)) await this.schedule();
      return value;
    });
  }

  private run(code: string) {
    const { box } = this;
    if (this.queued >= QUEUE) throw new TrumanError("BUSY", `this box already has ${QUEUE} runs waiting`);
    this.queued++;
    const round = this.stopping;
    const result = this.line.then(async () => {
      this.queued--;
      if (round !== this.stopping) throw new TrumanError("CLOSED", "stopped before it started");
      this.running = true;
      const stopped = () => round !== this.stopping,
        halt = new Promise<void>((resolve) => {
          this.interrupt = resolve;
        });
      try {
        return await box.run(code, {
          wasm,
          transport,
          flush: () => this.ctx.storage.sync(),
          turn: {
            check: () => (stopped() ? "stopped" : null),
            rest: (wait) => Promise.race([wait, halt]),
            idleMs: () => 0,
          },
        });
      } finally {
        this.running = false;
        await this.schedule();
      }
    });
    this.line = result.catch(() => {});
    return result;
  }

  private async stop(): Promise<void> {
    this.stopping++;
    this.interrupt();
    await this.line;
  }

  private async schedule(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + REPORT_MS);
  }
  async alarm(): Promise<void> {
    if (!Box.exists(this.sql)) return;
    const { box } = this;
    unwrap(
      await this.env.TRUMAN.get(this.env.TRUMAN.idFromName(REGISTRY)).onRegistry("report", [box.name, box.report()]),
    );
  }
}

class CloudflareHost implements Host {
  constructor(private readonly namespace: Namespace) {}
  private object(name: string) {
    return this.namespace.get(this.namespace.idFromName(name));
  }
  async registry(operation: string, ...args: unknown[]): Promise<any> {
    return unwrap(await this.object(REGISTRY).onRegistry(operation, args));
  }
  async box(name: string, operation: string, ...args: unknown[]): Promise<any> {
    const answer = this.object(`box:${name}`).onBox(name, operation, args) as Promise<Reply>;
    return unwrap(
      await (operation === "run"
        ? answer.catch((error: Error) => {
            throw new TrumanError("LOST", `Cloudflare ended this run: ${error.message}`);
          })
        : answer),
    );
  }
}

export class Truman extends Fleet {
  constructor(namespace: Namespace) {
    super(new CloudflareHost(namespace));
  }
}
