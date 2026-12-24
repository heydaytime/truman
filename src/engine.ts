import { EvalFlags, JSException, JSValueHandle, QuickJS, type Snapshot } from "quickjs-wasi";
import guest from "./guest.js?text";
import { clean, type Files } from "./files.js";
import type { Door, WireRequest } from "./network.js";
import { MB } from "./sql.js";
import type { Limits, Stop } from "./types.js";

export const FUEL_PER_SECOND = 150_000_000;
const TANK = 2 ** 31 - 1;
const FILE = "run.js";
const CALL = 2000;
const COST: Record<string, number> = {
  write: 20_000,
  read: 8000,
  bytes: 8000,
  search: 8000,
  remove: 20_000,
  list: 20_000,
  paths: 20_000,
};
const ROW = 300;
const SQUEEZE = 4;

export interface Turn {
  check(): Stop | null;
  rest(wait: Promise<void>): Promise<void>;
  idleMs(): number;
}
export interface Job {
  code: string;
  limits: Limits;
  computeSeconds: number;
  files: Files;
  door: Door;
  turn: Turn;
  started: number;
  cancel(): void;
}
export interface Outcome {
  output: string;
  error: string | null;
  stopped: Stop | null;
  computeSeconds: number;
}

const library = QuickJS as unknown as { instantiate(...args: unknown[]): Promise<{ instance: WebAssembly.Instance }> };
const instantiate = library.instantiate;
library.instantiate = async (...args) => {
  const made = await instantiate.apply(QuickJS, args);
  (made.instance.exports.fuel as WebAssembly.Global).value = TANK;
  return made;
};

let image: Promise<Snapshot> | undefined;
const prepare = async (wasm: WebAssembly.Module): Promise<Snapshot> => {
  const vm = await QuickJS.create({ wasm, timezoneOffset: 0 });
  vm.global.setProp(
    "__host",
    vm.newFunction("host", () => vm.undefined),
  );
  vm.global.setProp("__truman", vm.evalCode(guest, "box:guest"));
  vm.executePendingJobs();
  return vm.snapshot();
};

class Output {
  private head = "";
  private tail = "";
  private total = 0;
  constructor(private readonly limit: number) {}
  print(text: string): void {
    this.total += text.length;
    const half = Math.ceil(this.limit / 2),
      room = half - this.head.length;
    if (room > 0) {
      this.head += text.slice(0, room);
      text = text.slice(room);
    }
    if (text) this.tail = (this.tail + text).slice(-(this.limit - half));
  }
  toString(): string {
    const missing = this.total - this.head.length - this.tail.length;
    return missing > 0
      ? `${this.head}\n[... ${missing} characters left out; print less, or save it with write() and read part of it ...]\n${this.tail}`
      : this.head + this.tail;
  }
}

const formatters = new Map<string, any>();
function intl(kind: string, method: string, locales: string[] | null, options: string, value?: number): string {
  if (
    !["DateTimeFormat", "NumberFormat"].includes(kind) ||
    !["format", "formatToParts", "resolvedOptions"].includes(method)
  )
    throw new Error(`Intl.${kind} is not here`);
  const key = `${kind} ${JSON.stringify(locales)} ${options}`;
  if (formatters.size > 100) formatters.clear();
  let formatter = formatters.get(key);
  if (!formatter) {
    const given = JSON.parse(options);
    formatters.set(
      key,
      (formatter = new (Intl as any)[kind](
        locales ?? "en-US",
        kind === "DateTimeFormat" ? { timeZone: "UTC", ...given } : given,
      )),
    );
  }
  return JSON.stringify(formatter[method](value));
}

async function squeeze(stream: ReadableStream<Uint8Array>, most: number, way: string): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const part of stream) {
      size += part.byteLength;
      if (size > most) break;
      parts.push(part);
    }
  } catch (error) {
    throw new Error(`${way}() failed: ${(error as Error).message || "the data is damaged or in another format"}`);
  }
  if (size > most)
    throw new Error(`${way}() made more than the ${Math.floor(most / MB)} MB that fits in memory at once`);
  const result = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    result.set(part, at);
    at += part.byteLength;
  }
  return result;
}

async function cipher(
  method: string,
  { format, from, algorithm }: { format: string; from: any; algorithm: any },
  raw: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
  signature?: Uint8Array<ArrayBuffer>,
) {
  const { subtle } = crypto,
    known = { ...algorithm };
  for (const name of ["iv", "additionalData", "counter"]) if (known[name]) known[name] = Uint8Array.from(known[name]);
  const key = await subtle.importKey(
    format as "raw",
    (format === "jwk" ? JSON.parse(new TextDecoder().decode(raw)) : raw) as Uint8Array<ArrayBuffer>,
    from,
    false,
    [method as KeyUsage],
  );
  if (method === "verify") return { value: String(await subtle.verify(known, key, signature!, data)) };
  return { value: "", body: new Uint8Array(await subtle[method as "sign" | "encrypt" | "decrypt"](known, key, data)) };
}

function bare<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw Object.assign(new Error((error as Error).message), { stack: "" });
  }
}

const URL_PARTS = [
  "href",
  "origin",
  "protocol",
  "username",
  "password",
  "host",
  "hostname",
  "port",
  "pathname",
  "search",
  "hash",
] as const;
const parts = (url: URL) => JSON.stringify(Object.fromEntries(URL_PARTS.map((name) => [name, url[name]])));

export async function execute(wasm: WebAssembly.Module, job: Job): Promise<Outcome> {
  const { code, limits, files, door, turn } = job;
  const budget = Math.min(limits.computeSeconds, job.computeSeconds) * FUEL_PER_SECOND;
  const output = new Output(limits.outputChars);
  const settled: { id: number; ok: boolean; value: string; body?: Uint8Array }[] = [],
    pending = new Map<number, () => void>();
  const rejected = new Map<number, JSValueHandle>();
  let left = budget,
    tank = 0,
    stopped: Stop | null = null,
    wake = () => {};
  let vm: QuickJS;

  const gauge = () => (vm._getExports() as unknown as { fuel: WebAssembly.Global }).fuel;
  const refill = () => {
    const fuel = gauge();
    left -= tank - fuel.value;
    stopped ??=
      left <= 0 ? "compute" : Date.now() - job.started - turn.idleMs() > limits.seconds * 1000 ? "time" : turn.check();
    fuel.value = tank = stopped ? 0 : Math.min(TANK, Math.ceil(left));
    return stopped !== null;
  };
  const charge = (fuel: number) => {
    left -= fuel;
  };

  const settle = (id: number, work: Promise<{ value: string; body?: Uint8Array }>) => {
    pending.set(id, () => {});
    const done = (ok: boolean, value: string, body?: Uint8Array) => {
      if (pending.delete(id)) {
        settled.push({ id, ok, value, body });
        wake();
      }
    };
    work.then(
      ({ value, body }) => done(true, value, body),
      (error) => done(false, error instanceof Error ? error.message : String(error)),
    );
  };
  const text = (handle: JSValueHandle | undefined, what: string) => {
    if (!handle?.isString) throw new Error(`${what} must be text`);
    return handle.toString();
  };
  const most = Math.floor((limits.memoryMB * MB) / 3);
  const ops: Record<string, (...args: JSValueHandle[]) => string | Uint8Array | void> = {
    print: (value) => output.print(value.toString()),
    read: (path, options) => files.text(text(path, "a path"), JSON.parse(options.toString()), most, charge),
    bytes: (path) => files.bytes(text(path, "a path"), most),
    search: (path, at, literal) => {
      const { bytes, next } = files.block(path.toString(), at.toNumber(), Math.min(most / 4, MB)),
        sought = literal.toString();
      if (at.toNumber() === 0 && bytes.subarray(0, 8192).includes(0)) return "";
      const text = bytes.byteLength ? new TextDecoder().decode(bytes) : "",
        hit = !sought || text.includes(sought);
      charge(hit ? 0 : bytes.byteLength);
      return bytes.byteLength ? `${next} ${hit ? 0 : text.split("\n").length - 1}\n${hit ? text : ""}` : "";
    },
    write: (path, data, append) => {
      const value = data.isString ? data.toString() : data.toUint8Array(),
        name = text(path, "a path"),
        room = limits.storageMB * MB;
      charge(value.length);
      if (append.toString()) files.append(name, value, room);
      else files.write(name, value, room);
    },
    left: () => {
      refill();
      return String(Math.max(0, left / FUEL_PER_SECOND));
    },
    intl: (kind, method, locales, options, value) =>
      intl(
        kind.toString(),
        method.toString(),
        JSON.parse(locales.toString()),
        options.toString(),
        value.isUndefined ? undefined : value.toNumber(),
      ),
    squeeze: (id, way, format, data) => {
      const input = data.toUint8Array().slice(),
        name = format.toString() as CompressionFormat,
        make = way.toString() === "compress" ? CompressionStream : DecompressionStream;
      if (!["gzip", "deflate", "deflate-raw"].includes(name))
        throw new Error(`${way.toString()}() knows "gzip", "deflate" and "deflate-raw", not "${name}"`);
      charge(input.byteLength * SQUEEZE);
      settle(
        id.toNumber(),
        squeeze(new Blob([input]).stream().pipeThrough(new make(name)), most, way.toString()).then((body) => {
          charge(body.byteLength * SQUEEZE);
          return { value: "", body };
        }),
      );
    },
    key: (id, method, spec, key, data, signature) => {
      charge(data.toUint8Array().byteLength);
      settle(
        id.toNumber(),
        cipher(
          method.toString(),
          JSON.parse(spec.toString()),
          key.toUint8Array().slice(),
          data.toUint8Array().slice(),
          signature?.toUint8Array().slice(),
        ),
      );
    },
    remove: (path) => charge(files.remove(text(path, "a path")) * COST.read),
    list: (folder) => {
      const { found, rows } = files.scan(text(folder, "a folder"));
      charge(rows * ROW);
      return JSON.stringify(found);
    },
    paths: (folder) => {
      const found = files.paths(folder.toString());
      charge(found.length * ROW);
      return JSON.stringify(found);
    },
    encode: (value) => new TextEncoder().encode(value.toString()),
    encoding: (name) => new TextDecoder(name.toString()).encoding,
    decode: (bytes, encoding, fatal) =>
      new TextDecoder(encoding.toString(), { fatal: fatal.toString() !== "" }).decode(bytes.toUint8Array()),
    unescape: (value) => [...new URLSearchParams(`x=${value.toString()}`)][0][1],
    query: (list) => new URLSearchParams(JSON.parse(list.toString())).toString(),
    url: (value, base, part, change) => {
      let url: URL;
      try {
        url = new URL(value.toString(), base.toString() || undefined);
      } catch {
        throw new Error(`"${value.toString()}" is not a valid URL`);
      }
      if (part) (url as unknown as Record<string, string>)[part.toString()] = change.toString();
      return parts(url);
    },
    random: (count) => crypto.getRandomValues(new Uint8Array(Math.min(65536, count.toNumber()))),
    sleep: (id, ms) => {
      const key = id.toNumber();
      let timer: ReturnType<typeof setTimeout>;
      settle(
        key,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ value: "" }), Math.min(ms.toNumber(), 2 ** 31 - 1));
        }),
      );
      pending.set(key, () => clearTimeout(timer));
    },
    wake: (id) => {
      pending.get(id.toNumber())?.();
      pending.delete(id.toNumber());
    },
    fetch: (id, request, body) =>
      settle(
        id.toNumber(),
        door
          .fetch(JSON.parse(request.toString()) as WireRequest, body?.toUint8Array().slice())
          .then(({ body, ...head }) => ({ value: JSON.stringify(head), body })),
      ),
    digest: (id, name, bytes) => {
      charge(bytes.toUint8Array().byteLength);
      settle(
        id.toNumber(),
        crypto.subtle
          .digest(name.toString(), bytes.toUint8Array().slice())
          .then((hash) => ({ value: "", body: new Uint8Array(hash) })),
      );
    },
  };
  vm = await QuickJS.restore(await (image ??= prepare(wasm)), {
    wasm,
    timezoneOffset: 0,
    memoryLimit: limits.memoryMB * MB,
    maxStackSize: 256 * 1024,
    interruptHandler: refill,
    moduleLoader: {
      normalize: (base, name) =>
        bare(() => {
          const path = clean(
            /^\.\.?\//.test(name) ? `${base.includes("/") ? base.slice(0, base.lastIndexOf("/")) : ""}/${name}` : name,
          );
          if (!files.has(path))
            throw new Error(
              /^[./]/.test(name) || /\.\w+$/.test(name)
                ? `there is no file "${path}" to import`
                : `there is no package "${name}"; only files in the box can be imported`,
            );
          return path;
        }),
      load: (path) => bare(() => files.text(path, {}, most)),
    },
    onUnhandledRejection: (promise, reason, handled) => {
      if (handled) rejected.delete(promise.identity);
      else rejected.set(promise.identity, reason.dup());
    },
  });
  let returned = vm.undefined;
  vm.registerHostCallback("host", (op, ...args) => {
    returned.dispose();
    returned = vm.undefined;
    return bare(() => {
      const name = op.toString(),
        result = ops[name](...args);
      charge((COST[name] ?? CALL) + (result?.length ?? 0));
      if (result !== undefined) returned = typeof result === "string" ? vm.newString(result) : vm.newUint8Array(result);
      return returned;
    });
  });
  const api = vm.global.getProp("__truman");
  vm.evalCode("delete globalThis.__truman").dispose();
  const result = (promise: JSValueHandle) => new JSValueHandle(vm, vm._getExports().qjs_promise_result(promise.ptr));
  const ask = (name: string, ...args: JSValueHandle[]) => {
    const method = api.getProp(name);
    try {
      return vm.callFunction(method, api, ...args);
    } finally {
      method.dispose();
      for (const arg of args) arg.dispose();
    }
  };

  const MESSAGES: Record<Stop, string> = {
    compute: `Stopped: this run used its ${Math.min(limits.computeSeconds, job.computeSeconds)} seconds of compute.`,
    time: `Stopped: this run took longer than ${limits.seconds} seconds.`,
    memory: `Stopped: this run used more than ${limits.memoryMB} MB of memory. Work on less at once.`,
    stopped: "Stopped by the operator.",
    lost: "Stopped: the host failed.",
  };

  const lines = code.split("\n");
  const explain = (error: JSValueHandle) => {
    const described = ask("describe", error).toString();
    if (/^(Internal)?Error: out of memory/.test(described)) {
      stopped = "memory";
      return MESSAGES.memory;
    }
    const [, path, line] = /\n {2}at (?:.* \()?([^()\n]+):(\d+):\d+\)?/.exec(described) ?? [];
    if (!path || (path !== FILE && !files.has(path))) return described;
    const source = (
      path === FILE ? (lines[Number(line) - 1] ?? "") : files.text(path, { from: Number(line), lines: 1 })
    )
      .trim()
      .slice(0, 200);
    return source ? described.replace("\n", `\n  ${line} | ${source}\n`) : described;
  };
  const finish = (error: string | null): Outcome => {
    if (error !== null) output.print(`${error}\n`);
    return {
      output: String(output).trimEnd() || "(nothing was printed)",
      error,
      stopped,
      computeSeconds: Math.max(0, budget - Math.max(0, left)) / FUEL_PER_SECOND,
    };
  };
  tank = gauge().value;
  refill();
  try {
    let main: JSValueHandle;
    const module = /^\s*(import\s*[\w{*'"]|export\s)/m.test(code);
    try {
      main = vm.evalCode(code, FILE, module ? EvalFlags.TYPE_MODULE : EvalFlags.ASYNC);
    } catch (error) {
      if (stopped || !(error instanceof JSException)) throw error;
      return finish(explain(error.handle));
    }
    for (;;) {
      vm.executePendingJobs();
      if (stopped || refill()) break;
      if (main.promiseState === 2) return finish(explain(result(main)));
      if (rejected.size) return finish(explain([...rejected.values()][0]));
      const next = settled.splice(0);
      for (const { id, ok, value, body } of next)
        ask(
          "settle",
          vm.newNumber(id),
          ok ? vm.true : vm.false,
          vm.newString(value),
          ...(body ? [vm.newUint8Array(body)] : []),
        ).dispose();
      if (next.length) continue;
      if (!pending.size) {
        if (main.promiseState !== 1)
          return finish("Error: the run ended while still waiting for a promise that nothing will settle.");
        if (!module) ask("last", result(main));
        return finish(null);
      }
      const remaining = limits.seconds * 1000 - (Date.now() - job.started - turn.idleMs());
      let timer: ReturnType<typeof setTimeout>;
      await turn.rest(
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, remaining) + 1);
          wake = resolve;
          if (settled.length) resolve();
        }),
      );
      clearTimeout(timer!);
    }
    return finish(MESSAGES[stopped!]);
  } catch (error) {
    if (!stopped) {
      if (error instanceof RangeError && /call stack/.test(error.message))
        return finish("RangeError: a function called itself too many times.");
      const memory =
        error instanceof JSException
          ? /out of memory/.test(error.message)
          : error instanceof WebAssembly.RuntimeError ||
            (error instanceof Error && /wasm_malloc|out of memory/i.test(error.message));
      if (error instanceof WebAssembly.RuntimeError && gauge().value < 0) {
        left -= tank;
        stopped = "compute";
      } else if (memory) stopped = "memory";
      else throw error;
    }
    return finish(MESSAGES[stopped!]);
  } finally {
    for (const cancel of pending.values()) cancel();
    job.cancel();
  }
}
