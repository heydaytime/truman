(() => {
  const host = globalThis.__host;
  delete globalThis.__host;
  const { parse, stringify } = JSON;
  const define = (names) => {
    for (const [name, value] of Object.entries(names))
      Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });
  };

  const call = (op, ...args) => {
    try {
      return host(op, ...args);
    } catch (error) {
      throw new Error(error.message);
    }
  };
  const waiting = new Map();
  let serial = 0;
  const later = (op, ...args) =>
    new Promise((resolve, reject) => {
      const id = ++serial;
      waiting.set(id, { resolve, reject });
      try {
        call(op, id, ...args);
      } catch (error) {
        waiting.delete(id);
        reject(error);
      }
    });

  const MAX_ITEMS = 200,
    WIDTH = 100;
  const quote = (text) =>
    text.includes("'") ? stringify(text) : `'${stringify(text).slice(1, -1).replaceAll('\\"', '"')}'`;
  const key = (name) =>
    typeof name === "symbol" ? `[${String(name)}]` : /^[A-Za-z_$][\w$]*$/.test(name) ? name : quote(name);
  function show(value, depth = 0, seen = []) {
    if (typeof value === "string") return depth ? quote(value) : value;
    if (typeof value === "bigint") return `${value}n`;
    if (typeof value === "function") return value.name ? `[function ${value.name}]` : "[function]";
    if (Object.is(value, -0)) return "-0";
    if (typeof value !== "object" || value === null) return String(value);
    if (seen.includes(value)) return "[circular]";
    if (value instanceof Error)
      return (
        describe(value) +
        (value.cause === undefined ? "" : `\n  cause: ${show(value.cause, depth + 1, [...seen, value])}`)
      );
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
    if (value instanceof RegExp || value instanceof URL) return String(value);
    if (value instanceof Promise) return "[promise: use await]";
    if (depth > 5) return Array.isArray(value) ? "[...]" : "{...}";
    const inside = [...seen, value],
      inner = (item) => show(item, depth + 1, inside);
    let open = "{",
      close = "}",
      parts,
      total,
      list = false;
    if (Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView))) {
      list = true;
      open = "[";
      close = "]";
      total = value.length;
      if (!Array.isArray(value)) open = `${value.constructor.name}(${total}) [`;
      parts = Array.from({ length: Math.min(total, MAX_ITEMS) }, (_, i) => (i in value ? inner(value[i]) : "empty"));
    } else if (value instanceof Map) {
      open = `Map(${value.size}) {`;
      total = value.size;
      parts = [...value].slice(0, MAX_ITEMS).map(([name, item]) => `${inner(name)} => ${inner(item)}`);
    } else if (value instanceof Set) {
      open = `Set(${value.size}) {`;
      total = value.size;
      parts = [...value].slice(0, MAX_ITEMS).map(inner);
    } else {
      const names = Reflect.ownKeys(value).filter((name) => Object.getOwnPropertyDescriptor(value, name).enumerable),
        type = Object.getPrototypeOf(value)?.constructor?.name;
      if (type && type !== "Object") open = `${type} {`;
      total = names.length;
      parts = names.slice(0, MAX_ITEMS).map((name) => `${key(name)}: ${inner(value[name])}`);
    }
    if (total > parts.length) parts.push(`... ${total - parts.length} more`);
    if (!parts.length) return open + close;
    const line = list ? `${open}${parts.join(", ")}${close}` : `${open} ${parts.join(", ")} ${close}`;
    if (line.length <= WIDTH && !line.includes("\n")) return line;
    return `${open}\n${parts.map((part) => `  ${part.replaceAll("\n", "\n  ")}`).join(",\n")}\n${close}`;
  }

  const HINTS = [
    [
      /^'?(require|module|exports|process|Buffer|__dirname|Deno|Bun)'? is not defined/,
      "This is not Node and there are no packages. Your own files can be imported. Use read(), write(), edit(), list(), find(), grep(), remove() and fetch().",
    ],
    [/^'?(document|window|localStorage)'? is not defined/, "This is not a browser. Files are saved with write()."],
  ];
  function describe(error) {
    if (!(error instanceof Error)) return `Uncaught ${show(error, 1)}`;
    const head = `${error.name}: ${error.message}`;
    const frames = String(error.stack ?? "")
      .split("\n")
      .filter((line) => /:\d+:\d+\)?$/.test(line) && !line.includes("box:guest"))
      .map((line) => `  ${line.trim().replace(/^at <eval> \((.*)\)$/, "at $1")}`)
      .filter((line, i, all) => line !== all[i - 1])
      .slice(0, 5);
    const hint = HINTS.find(([pattern]) => pattern.test(error.message))?.[1];
    return [head, ...frames, ...(hint ? [hint] : [])].join("\n");
  }

  let printed = false;
  const print = (...values) => {
    printed = true;
    const [first, ...rest] = values;
    if (typeof first === "string" && /%[sdifoOj]/.test(first) && rest.length) {
      const text = first.replace(/%([sdifoOj%])/g, (all, kind) => {
        if (kind === "%") return "%";
        if (!rest.length) return all;
        const value = rest.shift();
        return kind === "d" || kind === "f"
          ? String(Number(value))
          : kind === "i"
            ? String(Math.trunc(Number(value)))
            : kind === "s"
              ? show(value)
              : show(value, 1);
      });
      host("print", `${[text, ...rest.map((value) => show(value))].join(" ")}\n`);
    } else host("print", `${values.map((value) => show(value)).join(" ")}\n`);
  };
  const clocks = new Map();
  const console = {
    log: print,
    info: print,
    warn: print,
    error: print,
    debug: print,
    dir: (value) => print(value),
    trace: print,
    table: (rows) => {
      if (typeof rows !== "object" || rows === null) return print(rows);
      const entries = Array.isArray(rows) ? rows.map((row, i) => [i, row]) : Object.entries(rows);
      const columns = [
        ...new Set(
          entries.flatMap(([, row]) => (typeof row === "object" && row !== null ? Object.keys(row) : ["value"])),
        ),
      ];
      const cell = (row, name) =>
        typeof row === "object" && row !== null
          ? name in row
            ? show(row[name])
            : ""
          : name === "value"
            ? show(row)
            : "";
      print(
        [["", ...columns], ...entries.map(([name, row]) => [name, ...columns.map((column) => cell(row, column))])]
          .map((line) => line.join(" | "))
          .join("\n"),
      );
    },
    assert: (test, ...values) => {
      if (!test) print("Assertion failed:", ...values);
    },
    group: (...values) => {
      if (values.length) print(...values);
    },
    groupEnd() {},
    time: (name = "default") => {
      clocks.set(name, Date.now());
    },
    timeEnd: (name = "default") => {
      print(`${name}: ${Date.now() - clocks.get(name)} ms`);
      clocks.delete(name);
    },
  };

  const bytesOf = (data) => {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return null;
  };

  class TextEncoder {
    get encoding() {
      return "utf-8";
    }
    encode(text = "") {
      return host("encode", String(text));
    }
  }
  class TextDecoder {
    #encoding;
    #fatal;
    #held = new Uint8Array();
    constructor(encoding = "utf-8", { fatal = false } = {}) {
      this.#encoding = call("encoding", String(encoding));
      this.#fatal = fatal;
    }
    get encoding() {
      return this.#encoding;
    }
    decode(data = new Uint8Array(), { stream = false } = {}) {
      const given = bytesOf(data);
      if (!given) throw new TypeError("decode() takes bytes");
      let bytes = given;
      if (this.#held.length) {
        bytes = new Uint8Array(this.#held.length + given.length);
        bytes.set(this.#held);
        bytes.set(given, this.#held.length);
      }
      let cut = bytes.length;
      if (stream && this.#encoding === "utf-8") {
        for (let back = 1; back <= Math.min(3, bytes.length); back++) {
          const byte = bytes[bytes.length - back];
          if ((byte & 0xc0) === 0x80) continue;
          if (byte >= 0xc0 && (byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2) > back) cut = bytes.length - back;
          break;
        }
      }
      this.#held = bytes.slice(cut);
      return call("decode", bytes.subarray(0, cut), this.#encoding, this.#fatal ? "fatal" : "");
    }
  }

  class URLSearchParams {
    #list = [];
    #changed;
    constructor(from = "", changed = () => {}) {
      this.#changed = changed;
      if (typeof from === "string")
        this.#list = from
          .replace(/^\?/, "")
          .split("&")
          .filter(Boolean)
          .map((part) => {
            const at = part.indexOf("=");
            return (at < 0 ? [part, ""] : [part.slice(0, at), part.slice(at + 1)]).map((text) =>
              host("unescape", text),
            );
          });
      else
        this.#list = [...(from[Symbol.iterator] ? from : Object.entries(from))].map(([name, value]) => [
          String(name),
          String(value),
        ]);
    }
    append(name, value) {
      this.#list.push([String(name), String(value)]);
      this.#changed();
    }
    delete(name) {
      this.#list = this.#list.filter(([key]) => key !== name);
      this.#changed();
    }
    get(name) {
      return this.#list.find(([key]) => key === name)?.[1] ?? null;
    }
    getAll(name) {
      return this.#list.filter(([key]) => key === name).map(([, value]) => value);
    }
    has(name) {
      return this.#list.some(([key]) => key === name);
    }
    set(name, value) {
      const at = this.#list.findIndex(([key]) => key === name);
      if (at < 0) return this.append(name, value);
      this.#list = this.#list.filter(([key], i) => key !== name || i === at);
      this.#list[at][1] = String(value);
      this.#changed();
    }
    sort() {
      this.#list.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      this.#changed();
    }
    forEach(run) {
      for (const [name, value] of this.#list) run(value, name, this);
    }
    entries() {
      return this.#list.map((pair) => [...pair])[Symbol.iterator]();
    }
    keys() {
      return this.#list.map(([name]) => name)[Symbol.iterator]();
    }
    values() {
      return this.#list.map(([, value]) => value)[Symbol.iterator]();
    }
    get size() {
      return this.#list.length;
    }
    [Symbol.iterator]() {
      return this.entries();
    }
    toString() {
      return host("query", stringify(this.#list));
    }
  }
  const URL_PARTS = [
    "href",
    "protocol",
    "username",
    "password",
    "host",
    "hostname",
    "port",
    "pathname",
    "search",
    "hash",
  ];
  class URL {
    #parts;
    #params;
    constructor(url, base) {
      this.#parts = parse(call("url", String(url), base === undefined ? "" : String(base)));
    }
    static canParse(url, base) {
      try {
        new URL(url, base);
        return true;
      } catch {
        return false;
      }
    }
    static parse(url, base) {
      try {
        return new URL(url, base);
      } catch {
        return null;
      }
    }
    get origin() {
      return this.#parts.origin;
    }
    get searchParams() {
      return (this.#params ??= new URLSearchParams(this.#parts.search, () => {
        this.#parts = parse(call("url", this.#parts.href, "", "search", String(this.#params)));
      }));
    }
    toString() {
      return this.#parts.href;
    }
    toJSON() {
      return this.#parts.href;
    }
    static {
      for (const name of URL_PARTS)
        Object.defineProperty(URL.prototype, name, {
          configurable: true,
          get() {
            return this.#parts[name];
          },
          set(value) {
            this.#parts = parse(call("url", this.#parts.href, "", name, String(value)));
            this.#params = undefined;
          },
        });
    }
  }

  class Headers {
    #map = new Map();
    constructor(from = {}) {
      for (const [name, value] of from[Symbol.iterator] ? from : Object.entries(from)) this.append(name, value);
    }
    append(name, value) {
      const key = String(name).toLowerCase(),
        old = this.#map.get(key);
      this.#map.set(key, old === undefined ? String(value) : `${old}, ${value}`);
    }
    set(name, value) {
      this.#map.set(String(name).toLowerCase(), String(value));
    }
    get(name) {
      return this.#map.get(String(name).toLowerCase()) ?? null;
    }
    has(name) {
      return this.#map.has(String(name).toLowerCase());
    }
    delete(name) {
      this.#map.delete(String(name).toLowerCase());
    }
    forEach(run) {
      for (const [name, value] of this) run(value, name, this);
    }
    entries() {
      return [...this.#map].sort(([a], [b]) => (a < b ? -1 : 1))[Symbol.iterator]();
    }
    keys() {
      return [...this.entries()].map(([name]) => name)[Symbol.iterator]();
    }
    values() {
      return [...this.entries()].map(([, value]) => value)[Symbol.iterator]();
    }
    [Symbol.iterator]() {
      return this.entries();
    }
  }
  class Response {
    #body;
    #used = false;
    constructor(body, { status, statusText, url, redirected, headers }) {
      this.#body = body;
      Object.assign(this, {
        status,
        statusText,
        url,
        redirected,
        ok: status >= 200 && status < 300,
        headers: new Headers(headers),
      });
    }
    get bodyUsed() {
      return this.#used;
    }
    #take() {
      if (this.#used) throw new TypeError("this response has already been read; keep the result in a variable");
      this.#used = true;
      return this.#body;
    }
    async bytes() {
      return this.#take();
    }
    async arrayBuffer() {
      return this.#take().slice().buffer;
    }
    async text() {
      return host("decode", this.#take(), "utf-8", "");
    }
    async json() {
      const text = await this.text();
      try {
        return parse(text);
      } catch {
        throw new SyntaxError(`the response is not JSON (status ${this.status}): ${text.slice(0, 200)}`);
      }
    }
  }

  const fetching = async (input, { method, headers, body, redirect } = {}) => {
    let data,
      sent = new Headers(headers);
    if (body !== undefined && body !== null) {
      data = bytesOf(body);
      if (!data) {
        if (body instanceof URLSearchParams && !sent.has("content-type"))
          sent.set("content-type", "application/x-www-form-urlencoded");
        else if (typeof body === "object" && !(body instanceof URLSearchParams))
          throw new TypeError("a request body must be text or bytes; use JSON.stringify()");
        else if (!sent.has("content-type")) sent.set("content-type", "text/plain;charset=UTF-8");
        data = host("encode", String(body));
      }
    }
    let answer;
    try {
      answer = await later(
        "fetch",
        stringify({ url: String(input), method, headers: [...sent], redirect }),
        ...(data ? [data] : []),
      );
    } catch (error) {
      throw new TypeError(`fetch failed: ${error.message}`);
    }
    return new Response(answer.body, parse(answer.head));
  };

  const text = (data) => {
    if (typeof data === "string") return data;
    const bytes = bytesOf(data);
    if (bytes) return bytes;
    if (data === undefined || data === null) throw new TypeError(`write() was given ${data}`);
    if (data instanceof Promise) throw new TypeError("write() was given a promise; await it first");
    return typeof data === "object" ? `${stringify(data, null, 2)}\n` : String(data);
  };
  const write = (path, data, { append = false } = {}) => {
    call("write", path, text(data), append ? "append" : "");
  };
  const read = (path, { from, lines, bytes } = {}) => {
    if (bytes && (from !== undefined || lines !== undefined))
      throw new TypeError("read() gives lines as text; leave out bytes, or leave out from and lines");
    return bytes ? call("bytes", path) : call("read", path, stringify({ from, lines }));
  };
  const edit = (path, before, after, { all = false } = {}) => {
    if (typeof before !== "string" || !before || typeof after !== "string")
      throw new TypeError("edit() takes a path, the old text and the new text");
    const whole = read(path),
      parts = whole.split(before);
    if (parts.length === 1) throw new Error(`edit() did not find that text in "${path}"; it must match exactly`);
    if (parts.length > 2 && !all)
      throw new Error(
        `edit() found that text ${parts.length - 1} times in "${path}"; include more of the lines around it, or pass { all: true }`,
      );
    call("write", path, parts.join(after), "");
  };

  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&");
  function glob(pattern) {
    let out = "",
      depth = 0;
    for (let i = 0; i < pattern.length; i++) {
      const c = pattern[i];
      if (c === "*" && pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i++;
        }
      } else if (c === "*") out += "[^/]*";
      else if (c === "?") out += "[^/]";
      else if (c === "{") {
        out += "(?:";
        depth++;
      } else if (c === "}" && depth) {
        out += ")";
        depth--;
      } else if (c === "," && depth) out += "|";
      else if (c === "[" && pattern.indexOf("]", i) > i + 1) {
        const end = pattern.indexOf("]", i);
        out += `[${pattern
          .slice(i + 1, end)
          .replace(/^!/, "^")
          .replaceAll("\\", "\\\\")}]`;
        i = end;
      } else out += escape(c);
    }
    return new RegExp(`^${out}${depth ? ")".repeat(depth) : ""}$`);
  }
  const find = (pattern = "") => {
    const clean = String(pattern)
      .replace(/^(\.?\/)+/, "")
      .replace(/\/+$/, "");
    if (!/[*?{[]/.test(clean)) return parse(call("paths", clean));
    const fixed = clean.slice(0, clean.search(/[*?{[]/)),
      folder = fixed.slice(0, Math.max(0, fixed.lastIndexOf("/"))),
      test = glob(clean.includes("/") ? clean : `**/${clean}`);
    return parse(call("paths", folder)).filter((path) => test.test(path));
  };
  const grep = (pattern, where = "") => {
    const regex = pattern instanceof RegExp ? pattern : new RegExp(pattern);
    const flags = regex.flags.replace(/[gmy]/g, ""),
      line = new RegExp(regex.source, flags),
      scan = new RegExp(regex.source, `${flags}gm`);
    const literal = !regex.ignoreCase && !/[\\^$.*+?()[\]{}|]/.test(regex.source) ? regex.source : "";
    const found = [],
      paths = find(where);
    if (!paths.length && where && !/[*?{[]/.test(where)) throw new Error(`grep() found no file or folder "${where}"`);
    for (const path of paths) {
      let number = 1;
      for (let offset = 0; ; ) {
        const answer = call("search", path, offset, literal);
        if (!answer) break;
        const split = answer.indexOf("\n"),
          [next, skipped] = answer.slice(0, split).split(" ").map(Number),
          whole = answer.slice(split + 1);
        offset = next;
        number += skipped;
        let counted = 0;
        const count = (end) => {
          for (let at = whole.indexOf("\n", counted); at >= 0 && at < end; at = whole.indexOf("\n", counted)) {
            number++;
            counted = at + 1;
          }
        };
        for (let at = 0; at < whole.length; ) {
          scan.lastIndex = at;
          const match = scan.exec(whole);
          if (!match) break;
          const begin = Math.max(match.index === 0 ? 0 : whole.lastIndexOf("\n", match.index - 1) + 1, at),
            end = whole.indexOf("\n", match.index),
            stop = end < 0 ? whole.length : end;
          const content = whole.slice(begin, stop);
          if (line.test(content)) {
            count(begin);
            found.push({ path, line: number, text: content.replace(/\r$/, "") });
          }
          at = stop + 1;
        }
        count(whole.length);
      }
    }
    return found;
  };

  const timers = new Map();
  const timer =
    (repeat) =>
    (run, ms = 0, ...args) => {
      if (typeof run !== "function") throw new TypeError("a timer needs a function");
      const id = timers.size ? Math.max(...timers.keys()) + 1 : 1;
      const start = () => {
        timers.set(id, serial + 1);
        later("sleep", Math.max(0, Number(ms) || 0)).then(() => {
          if (!timers.has(id)) return;
          if (repeat) start();
          else timers.delete(id);
          run(...args);
        });
      };
      start();
      return id;
    };
  const clear = (id) => {
    if (timers.has(id)) {
      host("wake", timers.get(id));
      waiting.delete(timers.get(id));
      timers.delete(id);
    }
  };

  function structuredClone(value) {
    const seen = new Map();
    const copy = (from) => {
      if (typeof from === "function" || typeof from === "symbol")
        throw new DOMException(`${show(from)} could not be cloned`, "DataCloneError");
      if (typeof from !== "object" || from === null) return from;
      if (seen.has(from)) return seen.get(from);
      const keep = (to) => {
        seen.set(from, to);
        return to;
      };
      if (from instanceof Date) return keep(new Date(from));
      if (from instanceof RegExp) return keep(new RegExp(from.source, from.flags));
      if (from instanceof ArrayBuffer) return keep(from.slice(0));
      if (ArrayBuffer.isView(from))
        return keep(new from.constructor(from.buffer.slice(from.byteOffset, from.byteOffset + from.byteLength)));
      if (from instanceof Map) {
        const to = keep(new Map());
        for (const [name, item] of from) to.set(copy(name), copy(item));
        return to;
      }
      if (from instanceof Set) {
        const to = keep(new Set());
        for (const item of from) to.add(copy(item));
        return to;
      }
      const to = keep(
        Array.isArray(from) ? new Array(from.length) : from instanceof Error ? new from.constructor(from.message) : {},
      );
      for (const name of Object.keys(from)) to[name] = copy(from[name]);
      return to;
    };
    return copy(value);
  }

  let pool = new Float64Array(),
    next = 0;
  Math.random = () => {
    if (next === pool.length) {
      pool = new Float64Array(host("random", 4096).buffer);
      next = 0;
      const raw = new BigUint64Array(pool.buffer);
      for (let i = 0; i < raw.length; i++) pool[i] = Number(raw[i] >> 11n) / 2 ** 53;
    }
    return pool[next++];
  };
  const formatter = (kind, value) =>
    class {
      #locales;
      #options;
      constructor(locales, options = {}) {
        this.#locales = stringify(locales === undefined ? null : [locales].flat());
        this.#options = stringify(options);
        this.#ask("resolvedOptions");
        this.format = (given) => this.#ask("format", given);
      }
      #ask(method, given) {
        return parse(
          call(
            "intl",
            kind,
            method,
            this.#locales,
            this.#options,
            method === "resolvedOptions" ? undefined : value(given),
          ),
        );
      }
      formatToParts(given) {
        return this.#ask("formatToParts", given);
      }
      resolvedOptions() {
        return this.#ask("resolvedOptions");
      }
    };
  const moment = (given) => {
    const time = given === undefined ? Date.now() : Number(given);
    if (Number.isNaN(time)) throw new RangeError("Invalid time value");
    return time;
  };
  const Intl = { DateTimeFormat: formatter("DateTimeFormat", moment), NumberFormat: formatter("NumberFormat", Number) };
  const date = { year: "numeric", month: "numeric", day: "numeric" },
    time = { hour: "numeric", minute: "numeric", second: "numeric" };
  const local = (parts, names) =>
    function (locales, options = {}) {
      if (Number.isNaN(this.getTime())) return "Invalid Date";
      return new Intl.DateTimeFormat(
        locales,
        names.some((name) => name in options) ? options : { ...parts, ...options },
      ).format(this);
    };
  const DAY = ["weekday", "year", "month", "day", "dateStyle"],
    CLOCK = ["dayPeriod", "hour", "minute", "second", "fractionalSecondDigits", "timeStyle"];
  for (const [name, value] of Object.entries({
    toLocaleString: local({ ...date, ...time }, [...DAY, ...CLOCK]),
    toLocaleDateString: local(date, DAY),
    toLocaleTimeString: local(time, CLOCK),
  }))
    Object.defineProperty(Date.prototype, name, { value, writable: true, configurable: true });
  Object.defineProperty(Number.prototype, "toLocaleString", {
    value(locales, options) {
      return new Intl.NumberFormat(locales, options).format(this);
    },
    writable: true,
    configurable: true,
  });

  const squeeze =
    (way) =>
    async (data, format = "gzip") =>
      (await later("squeeze", way, String(format), bytesOf(data) ?? host("encode", String(data)))).body;
  const keys = new WeakMap(),
    named = (algorithm) => (typeof algorithm === "string" ? { name: algorithm } : algorithm);
  const cipher =
    (method) =>
    async (algorithm, key, ...rest) => {
      const { raw, format, from } = keys.get(key) ?? {};
      if (!raw) throw new TypeError(`crypto.subtle.${method}() needs a key from importKey()`);
      const settings = { ...named(algorithm) };
      for (const name of ["iv", "additionalData", "counter"])
        if (settings[name]) settings[name] = [...bytesOf(settings[name])];
      const [data, signature] = method === "verify" ? [rest[1], rest[0]] : rest;
      const answer = await later(
        "key",
        method,
        stringify({ format, from, algorithm: settings }),
        raw,
        bytesOf(data),
        ...(signature ? [bytesOf(signature)] : []),
      );
      return method === "verify" ? answer === "true" : answer.body.slice().buffer;
    };

  const crypto = {
    getRandomValues(into) {
      bytesOf(into).set(host("random", into.byteLength));
      return into;
    },
    randomUUID() {
      const b = host("random", 16);
      b[6] = (b[6] & 15) | 64;
      b[8] = (b[8] & 63) | 128;
      return Array.from(b, (x) => x.toString(16).padStart(2, "0"))
        .join("")
        .replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5");
    },
    subtle: {
      async importKey(format, data, algorithm, extractable, usages) {
        const key = { type: "secret", algorithm: named(algorithm), extractable: false, usages };
        keys.set(key, {
          raw: format === "jwk" ? host("encode", stringify(data)) : bytesOf(data).slice(),
          format,
          from: algorithm,
        });
        return key;
      },
      sign: cipher("sign"),
      verify: cipher("verify"),
      encrypt: cipher("encrypt"),
      decrypt: cipher("decrypt"),
      async digest(name, data) {
        return (await later("digest", String(name?.name ?? name), bytesOf(data))).body.slice().buffer;
      },
    },
  };

  define({
    console,
    read,
    write,
    edit,
    find,
    grep,
    fetch: fetching,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    Headers,
    Response,
    crypto,
    structuredClone,
    Intl,
    compress: squeeze("compress"),
    decompress: squeeze("decompress"),
    computeLeft: () => Number(host("left")),
    remove: (path) => {
      call("remove", path);
    },
    list: (folder = "") => parse(call("list", folder)),
    setTimeout: timer(false),
    setInterval: timer(true),
    clearTimeout: clear,
    clearInterval: clear,
    setImmediate: (run, ...args) => timer(false)(run, 0, ...args),
    clearImmediate: clear,
  });

  return {
    settle(id, ok, value, body) {
      const { resolve, reject } = waiting.get(id) ?? {};
      waiting.delete(id);
      if (ok) resolve?.(body === undefined ? value : { head: value, body });
      else reject?.(new Error(value));
    },
    describe,
    last: (result) => {
      if (!printed && result?.value !== undefined) print(result.value);
    },
  };
})();
