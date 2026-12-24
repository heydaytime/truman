import type { Cursor, Piece } from "./files.js";
import {
  type BoxInfo,
  type BoxUsage,
  type Changes,
  type CopyInfo,
  type CreateOptions,
  type FileInfo,
  type FleetUsage,
  invalid,
  type ReadOptions,
  type RunRecord,
  type RunResult,
  TrumanError,
  type VisibleSettings,
} from "./types.js";

export interface Host {
  registry(operation: string, ...args: unknown[]): Promise<any>;
  box(name: string, operation: string, ...args: unknown[]): Promise<any>;
}

export class BoxHandle {
  constructor(
    readonly name: string,
    private readonly host: Host,
  ) {}
  private call(operation: string, ...args: unknown[]) {
    return this.host.box(this.name, operation, ...args);
  }

  manual(): Promise<string> {
    return this.call("manual");
  }
  run(code: string): Promise<RunResult> {
    return this.call("run", code);
  }
  stop(): Promise<void> {
    return this.call("stop");
  }

  read(path: string, options: { bytes: true }): Promise<Uint8Array>;
  read(path: string, options?: ReadOptions): Promise<string>;
  read(path: string, options: ReadOptions & { bytes?: boolean } = {}): Promise<string | Uint8Array> {
    const { bytes, ...range } = options;
    return bytes ? this.call("bytes", path) : this.call("read", path, range);
  }
  write(path: string, data: string | Uint8Array): Promise<void> {
    return this.call("write", path, data);
  }
  remove(path: string): Promise<void> {
    return this.call("remove", path);
  }
  list(folder = ""): Promise<FileInfo[]> {
    return this.call("list", folder);
  }

  save(copy: string): Promise<void> {
    return this.call("save", copy);
  }
  restore(copy: string): Promise<void> {
    return this.call("restore", copy);
  }
  discard(copy: string): Promise<void> {
    return this.call("discard", copy);
  }
  copies(): Promise<CopyInfo[]> {
    return this.call("copies");
  }

  settings(): Promise<VisibleSettings> {
    return this.call("settings");
  }
  async update(changes: Changes): Promise<VisibleSettings> {
    const settings = await this.call("update", changes);
    await this.host.registry("settings", this.name, settings);
    return settings;
  }
  usage(): Promise<BoxUsage> {
    return this.call("usage");
  }
  history(options: { limit?: number; before?: number } = {}): Promise<RunRecord[]> {
    return this.call("history", options);
  }
  async destroy(): Promise<void> {
    await this.call("destroy");
    await this.host.registry("remove", this.name);
  }
}

export class Fleet {
  constructor(protected readonly host: Host) {}

  box(name: string): BoxHandle {
    if (typeof name !== "string" || !name || name.length > 200) throw invalid("a box's name has 1 to 200 characters");
    return new BoxHandle(name, this.host);
  }

  async create(name: string, { from, ...changes }: CreateOptions = {}): Promise<BoxHandle> {
    const box = this.box(name);
    if (!(await this.host.registry("add", name, crypto.randomUUID())))
      throw new TrumanError("EXISTS", `there is already a box "${name}"`);
    try {
      await this.host.registry("settings", name, await this.host.box(name, "create", changes));
      if (from !== undefined) await this.fill(name, typeof from === "string" ? { box: from } : from);
    } catch (error) {
      await box.destroy();
      throw error;
    }
    return box;
  }

  private async fill(name: string, from: { box: string; copy?: string }): Promise<void> {
    const copy = from.copy ?? `new-${crypto.randomUUID()}`,
      source = this.box(from.box);
    if (!from.copy) await source.save(copy);
    try {
      let next: Cursor | null = null;
      do {
        const batch: { pieces: Piece[]; next: Cursor | null } = await this.host.box(from.box, "export", copy, next);
        await this.host.box(name, "import", batch.pieces);
        next = batch.next;
      } while (next);
    } finally {
      if (!from.copy) await source.discard(copy);
    }
  }

  list(): Promise<BoxInfo[]> {
    return this.host.registry("list");
  }
  usage(): Promise<FleetUsage> {
    return this.host.registry("usage");
  }
}
