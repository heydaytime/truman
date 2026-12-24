import { MB, type Sql } from "./sql.js";
import { type CopyInfo, type FileInfo, type ReadOptions, TrumanError } from "./types.js";

const CHUNK = 64 * 1024;
const SPAN = 2 ** 20;
const FILE_BYTES = 256;
const BATCH = 8 * MB;
const LIVE = "";
export const roughMB = (bytes: number) => Math.floor((bytes / MB) * 10) / 10;

export interface Piece {
  path: string;
  size: number;
  modified: number;
  n: number;
  bytes: Uint8Array | null;
}
export interface Cursor {
  path: string;
  n: number;
}

const problem = (message: string) => new TrumanError("FILE", message);
const blob = (value: unknown) => (value instanceof ArrayBuffer ? new Uint8Array(value) : (value as Uint8Array));

export function clean(path: unknown): string {
  if (typeof path !== "string") throw problem(`a path must be text, not ${path === null ? "null" : typeof path}`);
  const names: string[] = [];
  for (const name of path.split("/")) {
    if (name === "..") names.pop();
    else if (name && name !== ".") names.push(name);
  }
  const result = names.join("/");
  if (result.includes("\0") || result.length > 1024) throw problem("a path has at most 1024 characters and no NUL");
  return result;
}

export class Files {
  constructor(private readonly sql: Sql) {}

  static schema(sql: Sql): void {
    sql.all(
      "CREATE TABLE file(copy TEXT NOT NULL, path TEXT NOT NULL, content INTEGER NOT NULL, PRIMARY KEY(copy, path)) WITHOUT ROWID",
    );
    sql.all("CREATE INDEX file_content ON file(content)");
    sql.all("CREATE TABLE content(id INTEGER PRIMARY KEY, size INTEGER NOT NULL, modified INTEGER NOT NULL)");
    sql.all("CREATE TABLE chunk(id INTEGER PRIMARY KEY, bytes BLOB NOT NULL)");
    sql.all("CREATE TABLE copy(name TEXT PRIMARY KEY, created INTEGER NOT NULL)");
    sql.all("CREATE TABLE used(bytes INTEGER NOT NULL)");
    sql.all("INSERT INTO used VALUES(0)");
  }

  get usedBytes(): number {
    return this.sql.all("SELECT bytes FROM used")[0].bytes;
  }
  get count(): number {
    return this.sql.all("SELECT COUNT(*) AS n FROM file WHERE copy = ?", LIVE)[0].n;
  }

  private charge(bytes: number, limit: number): void {
    const [{ bytes: used }] = this.sql.all("UPDATE used SET bytes = bytes + ? RETURNING bytes", bytes);
    if (bytes > 0 && used > limit)
      throw problem(`the box is full: it holds ${Math.round(limit / MB)} MB. Remove files you no longer need`);
  }

  private under(folder: string, copy = LIVE): Record<string, any>[] {
    const query =
      "SELECT path, size, modified, content FROM file JOIN content ON content.id = file.content WHERE copy = ?";
    if (!folder) return this.sql.all(`${query} ORDER BY path`, copy);
    return this.sql.all(`${query} AND path > ? AND path < ? ORDER BY path`, copy, `${folder}/`, `${folder}0`);
  }

  private at(path: string, copy = LIVE): Record<string, any> | undefined {
    return this.sql.all(
      "SELECT path, size, modified, content FROM file JOIN content ON content.id = file.content WHERE copy = ? AND path = ?",
      copy,
      path,
    )[0];
  }

  private existing(path: string): Record<string, any> {
    const file = this.at(path);
    if (file) return file;
    const folder = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    if (!path || this.under(path).length) throw problem(`"${path || "/"}" is a folder; use list()`);
    const near = this.entries(folder)
      .found.slice(0, 20)
      .map(({ name }) => name);
    throw problem(
      `there is no file "${path}". ${near.length ? `In "${folder || "/"}": ${near.join(", ")}` : `"${folder || "/"}" is empty`}`,
    );
  }

  has(path: string): boolean {
    return this.at(clean(path)) !== undefined;
  }

  bytes(path: string, most = Infinity): Uint8Array {
    const { content, size } = this.existing(clean(path));
    if (size > most)
      throw problem(`"${path}" is ${roughMB(size)} MB and at most ${roughMB(most)} MB fits in memory at once`);
    const result = new Uint8Array(size);
    this.sql
      .all("SELECT bytes FROM chunk WHERE id >= ? AND id < ? ORDER BY id", content * SPAN, (content + 1) * SPAN)
      .forEach((row, n) => result.set(blob(row.bytes), n * CHUNK));
    return result;
  }

  private piece(content: number, n: number): Uint8Array {
    return blob(this.sql.all("SELECT bytes FROM chunk WHERE id = ?", content * SPAN + n)[0].bytes);
  }

  text(path: string, { from, lines }: ReadOptions = {}, most = Infinity, scanned = (_bytes: number) => {}): string {
    const { content, size } = this.existing(clean(path));
    if (from === undefined && lines === undefined) {
      if (size > most)
        throw problem(
          `"${path}" is ${roughMB(size)} MB and at most ${roughMB(most)} MB fits in memory at once; read it in parts with read(path, { from, lines })`,
        );
      return new TextDecoder().decode(this.bytes(path));
    }
    const first = from ?? 1,
      last = lines === undefined ? Infinity : first + lines - 1;
    if (!(Number.isInteger(first) && first > 0 && last >= first && (lines === undefined || Number.isInteger(lines))))
      throw problem("`from` and `lines` count from 1");
    const decoder = new TextDecoder();
    let line = 1,
      result = "";
    for (let n = 0; n * CHUNK < size && line <= last; n++) {
      scanned(CHUNK);
      const text = decoder.decode(this.piece(content, n), { stream: (n + 1) * CHUNK < size });
      for (let start = 0; start < text.length && line <= last; ) {
        const end = text.indexOf("\n", start),
          stop = end < 0 ? text.length : end + 1;
        if (line >= first) result += text.slice(start, stop);
        if (end >= 0) line++;
        start = stop;
      }
      if (result.length > most)
        throw problem(
          `those lines of "${path}" are more than the ${roughMB(most)} MB that fits in memory at once; ask for fewer lines`,
        );
    }
    return result.replace(/\n$/, "");
  }

  block(path: string, at: number, most: number): { bytes: Uint8Array; next: number } {
    const { content, size } = this.existing(clean(path)),
      first = Math.floor(at / CHUNK),
      count = Math.max(2, Math.floor(most / CHUNK));
    const parts: Uint8Array[] = [];
    for (let n = first; n < first + count && n * CHUNK < size; n++) parts.push(this.piece(content, n));
    const all = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
    parts.forEach((part, i) => all.set(part, i * CHUNK));
    const end = first * CHUNK + all.byteLength,
      whole = all.subarray(at - first * CHUNK);
    const newline = end < size ? whole.lastIndexOf(10) : -1,
      bytes = newline < 0 ? whole : whole.subarray(0, newline + 1);
    return { bytes, next: at + bytes.byteLength };
  }

  private add(path: string, size: number, modified: number, limit: number): number {
    const parts = path.split("/");
    if (!path) throw problem("a file needs a name");
    for (let i = 1; i < parts.length; i++)
      if (this.at(parts.slice(0, i).join("/")))
        throw problem(`"${parts.slice(0, i).join("/")}" is a file, not a folder`);
    if (
      this.sql.all("SELECT 1 FROM file WHERE copy = ? AND path > ? AND path < ? LIMIT 1", LIVE, `${path}/`, `${path}0`)
        .length
    )
      throw problem(`"${path}" is a folder`);
    if (size > SPAN * CHUNK) throw problem("the file is too large");
    const before = this.at(path);
    const [{ id }] = this.sql.all("INSERT INTO content(size, modified) VALUES(?, ?) RETURNING id", size, modified);
    this.sql.all("INSERT OR REPLACE INTO file(copy, path, content) VALUES(?, ?, ?)", LIVE, path, id);
    if (before) this.release(before);
    this.charge(size + (before ? 0 : FILE_BYTES), limit);
    return id;
  }

  private release({ content, size }: Record<string, any>): void {
    if (this.sql.all("SELECT 1 FROM file WHERE content = ? LIMIT 1", content).length) return;
    this.sql.all("DELETE FROM chunk WHERE id >= ? AND id < ?", content * SPAN, (content + 1) * SPAN);
    this.sql.all("DELETE FROM content WHERE id = ?", content);
    this.charge(-size, 0);
  }

  write(path: string, data: string | Uint8Array, limit: number): void {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    if (!(bytes instanceof Uint8Array)) throw problem("write() takes text or a Uint8Array");
    const name = clean(path);
    this.sql.transaction(() => {
      const id = this.add(name, bytes.byteLength, Date.now(), limit);
      for (let n = 0; n * CHUNK < bytes.byteLength; n++)
        this.sql.all(
          "INSERT INTO chunk(id, bytes) VALUES(?, ?)",
          id * SPAN + n,
          bytes.subarray(n * CHUNK, (n + 1) * CHUNK),
        );
    });
  }

  append(path: string, data: string | Uint8Array, limit: number): void {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data,
      name = clean(path);
    this.sql.transaction(() => {
      let file = name ? this.at(name) : undefined;
      if (!file) return this.write(name, bytes, limit);
      if (this.sql.all("SELECT COUNT(*) AS n FROM file WHERE content = ?", file.content)[0].n > 1) {
        const id = this.add(name, file.size, Date.now(), limit);
        this.sql.all(
          "INSERT INTO chunk(id, bytes) SELECT id + ?, bytes FROM chunk WHERE id >= ? AND id < ?",
          (id - file.content) * SPAN,
          file.content * SPAN,
          (file.content + 1) * SPAN,
        );
        file = this.at(name)!;
      }
      const { content, size } = file,
        first = Math.floor(size / CHUNK),
        kept = size % CHUNK ? this.piece(content, first) : new Uint8Array();
      if (size + bytes.byteLength > SPAN * CHUNK) throw problem("the file is too large");
      const tail = new Uint8Array(kept.byteLength + bytes.byteLength);
      tail.set(kept);
      tail.set(bytes, kept.byteLength);
      for (let n = 0; n * CHUNK < tail.byteLength; n++)
        this.sql.all(
          "INSERT OR REPLACE INTO chunk(id, bytes) VALUES(?, ?)",
          content * SPAN + first + n,
          tail.subarray(n * CHUNK, (n + 1) * CHUNK),
        );
      this.sql.all(
        "UPDATE content SET size = ?, modified = ? WHERE id = ?",
        size + bytes.byteLength,
        Date.now(),
        content,
      );
      this.charge(bytes.byteLength, limit);
    });
  }

  remove(path: string): number {
    const name = clean(path);
    return this.sql.transaction(() => {
      const file = name ? this.at(name) : undefined;
      const files = file ? [file] : this.under(name);
      if (!files.length && name) this.existing(name);
      this.drop(files, LIVE);
      return files.length;
    });
  }

  private drop(files: Record<string, any>[], copy: string): void {
    for (const file of files) {
      this.sql.all("DELETE FROM file WHERE copy = ? AND path = ?", copy, file.path);
      this.release(file);
    }
    if (files.length) this.charge(-files.length * FILE_BYTES, 0);
  }

  private entries(folder: string): { found: FileInfo[]; rows: number } {
    const found = new Map<string, number>(),
      skip = folder ? folder.length + 1 : 0,
      files = this.under(folder);
    for (const { path, size } of files) {
      const rest = path.slice(skip),
        slash = rest.indexOf("/"),
        name = slash < 0 ? rest : rest.slice(0, slash + 1);
      found.set(name, (found.get(name) ?? 0) + size);
    }
    return { found: [...found].map(([name, size]) => ({ name, size })), rows: files.length };
  }

  scan(folder: string) {
    const name = clean(folder),
      result = this.entries(name);
    if (!result.rows && name) throw problem(this.at(name) ? `"${name}" is a file` : `there is no folder "${name}"`);
    return result;
  }
  list(folder = ""): FileInfo[] {
    return this.scan(folder).found;
  }

  paths(folder = ""): string[] {
    const name = clean(folder);
    if (name && this.at(name)) return [name];
    return this.under(name).map(({ path }) => path);
  }

  save(copy: string, limit: number): void {
    if (typeof copy !== "string" || !copy || copy.length > 80) throw problem("a copy's name has 1 to 80 characters");
    this.sql.transaction(() => {
      if (this.sql.all("SELECT 1 FROM copy WHERE name = ?", copy).length) this.discard(copy);
      this.sql.all("INSERT INTO copy VALUES(?, ?)", copy, Date.now());
      this.clone(LIVE, copy, limit);
    });
  }

  private clone(from: string, to: string, limit: number): void {
    this.sql.all("INSERT INTO file(copy, path, content) SELECT ?, path, content FROM file WHERE copy = ?", to, from);
    this.charge(this.sql.all("SELECT COUNT(*) AS n FROM file WHERE copy = ?", to)[0].n * FILE_BYTES, limit);
  }

  restore(copy: string, limit: number): void {
    this.sql.transaction(() => {
      this.known(copy);
      this.drop(this.under(""), LIVE);
      this.clone(copy, LIVE, limit);
    });
  }

  discard(copy: string): void {
    this.sql.transaction(() => {
      this.known(copy);
      this.drop(this.under("", copy), copy);
      this.sql.all("DELETE FROM copy WHERE name = ?", copy);
    });
  }

  private known(copy: string): void {
    if (typeof copy !== "string" || !this.sql.all("SELECT 1 FROM copy WHERE name = ?", copy).length)
      throw problem(`there is no copy "${copy}"`);
  }

  copies(): CopyInfo[] {
    return this.sql
      .all(
        `SELECT name, created, COUNT(content.id) AS files, COALESCE(SUM(size), 0) AS size FROM copy
      LEFT JOIN file ON file.copy = copy.name LEFT JOIN content ON content.id = file.content GROUP BY name ORDER BY created, name`,
      )
      .map(({ name, created, files, size }) => ({
        name,
        files,
        sizeMB: size / MB,
        created: new Date(created).toISOString(),
      }));
  }

  export(copy: string, after: Cursor | null): { pieces: Piece[]; next: Cursor | null } {
    this.known(copy);
    const pieces: Piece[] = [];
    let bytes = 0,
      last = after?.path ?? "";
    const rows = this.sql.all(
      `SELECT path, size, modified, content FROM file JOIN content ON content.id = file.content WHERE copy = ? AND path ${after && after.n > 0 ? ">=" : ">"} ? ORDER BY path LIMIT 1000`,
      copy,
      after?.path ?? "",
    );
    for (const { path, size, modified, content } of rows) {
      for (let n = path === after?.path ? after!.n : 0; n === 0 || n * CHUNK < size; n++) {
        if (bytes >= BATCH) return { pieces, next: n ? { path, n } : { path: last, n: 0 } };
        const data = size
          ? blob(this.sql.all("SELECT bytes FROM chunk WHERE id = ?", content * SPAN + n)[0].bytes)
          : null;
        pieces.push({ path, size, modified, n, bytes: data });
        bytes += (data?.byteLength ?? 0) + FILE_BYTES;
      }
      last = path;
    }
    return { pieces, next: rows.length === 1000 ? { path: last, n: 0 } : null };
  }

  import(pieces: Piece[], limit: number): void {
    this.sql.transaction(() => {
      for (const { path, size, modified, n, bytes } of pieces) {
        const id = n ? this.at(path)!.content : this.add(path, size, modified, limit);
        if (bytes) this.sql.all("INSERT INTO chunk(id, bytes) VALUES(?, ?)", id * SPAN + n, bytes);
      }
    });
  }
}
