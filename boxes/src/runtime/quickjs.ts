import { EvalFlags, JSValueHandle, QuickJS } from "quickjs-wasi";
import { MiB, utf8 as encoder } from "../common.js";
import type { EngineRequest, EngineResult, ToolCall } from "../protocol.js";
import { validatePath } from "../workspace/index.js";
import { guestSource } from "./guest.js";

const TANK = 0x7fff_ffff;
const decoder = new TextDecoder();

// Compile the standard library once. Each instance receives its own bridge
// after restore. No request data or callbacks enter the prepared image.
const bootstrap = String.raw`(host, metadata) => {
  const {parse, stringify} = JSON;
  // The prepared image contains the interpreter's initial PRNG state. Draw
  // fresh batches for each invocation so sampling jobs don't repeat a sequence.
  let entropy, next = 0;
  Math.random = () => {
    if (!next) {
      entropy = new Uint32Array(host("entropy", 0).buffer);
      next = entropy.length;
    }
    return (entropy[--next] * 2097152 + (entropy[--next] >>> 11)) / 9007199254740992;
  };
  class TextEncoder {
    get encoding() { return "utf-8"; }
    encode(value = "") { return host("encode", String(value).toWellFormed()); }
  }
  class TextDecoder {
    constructor(label = "utf-8", options = {}) {
      if (!/^utf-?8$/i.test(label)) throw new RangeError("Only UTF-8 is available");
      this.fatal = Boolean(options.fatal);
    }
    get encoding() { return "utf-8"; }
    decode(data = new Uint8Array(), options = {}) {
      if (options.stream) throw new Error("Streaming decode is unavailable");
      if (data instanceof ArrayBuffer) data = new Uint8Array(data);
      if (!ArrayBuffer.isView(data)) throw new TypeError("Expected a byte buffer");
      const result = host("decode", new Uint8Array(data.buffer, data.byteOffset, data.byteLength), this.fatal);
      if (result === undefined) throw new TypeError("Invalid UTF-8");
      return result;
    }
  }
  Object.assign(globalThis, {TextEncoder, TextDecoder});
  const {sizes, limits, tools} = parse(metadata);
  const files = {
    get: path => host("read", path),
    set: (path, value) => host("write", path, value),
    delete: path => host("remove", path)
  };
  const invoke = async (name, value) => parse(await host("call", name, stringify(value)));
  const finish = (${guestSource})({files, sizes: new Map(sizes), limits, tools}, invoke);
  return () => finish().output;
}`;

async function prepare(wasm: WebAssembly.Module) {
  if (!WebAssembly.Module.exports(wasm).some(e => e.name === "fuel" && e.kind === "global"))
    throw new Error("The QuickJS adapter requires Truman's metered quickjs.wasm");
  const vm = await QuickJS.create({ wasm, timezoneOffset: 0, wasi: () => ({ fd_write: () => 8 }) });
  try {
    const setup = vm.evalCode(bootstrap, "truman:guest");
    const token = vm.exportHandle(setup);
    return { token, snapshot: vm.snapshot() };
  } finally {
    vm.dispose();
  }
}

const images = new WeakMap<WebAssembly.Module, ReturnType<typeof prepare>>();

function text(value: JSValueHandle): string {
  if (!value.isString) throw new TypeError("Expected a string");
  return value.toString();
}

function asJson(value: unknown, maxBytes: number): string {
  const json = JSON.stringify(value, (_, item) => {
    if (typeof item === "number" && !Number.isFinite(item)) throw new TypeError("Non-finite number in tool output");
    return item;
  });
  if (json === undefined) throw new Error("Tool must return JSON");
  if (encoder.encode(json).length > maxBytes) throw new Error("Tool payload limit exceeded");
  return json;
}

type Reply = { id: number; value: unknown } | { id: number; failed: true };

function checkFolders(files: Map<string, Uint8Array>) {
  for (const path of files.keys()) {
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      if (files.has(path.slice(0, i))) throw new Error("A workspace path cannot be both a file and a folder");
    }
  }
}

/** The host must also apply its deadline to external side effects. */
export async function execute(
  wasm: WebAssembly.Module, request: EngineRequest, call: ToolCall,
): Promise<EngineResult> {
  const { limits } = request;
  for (const key of ["memoryMiB", "timeoutMs", "fuel", "outputBytes", "storageBytes", "maxCalls", "maxToolBytes"] as const) {
    const min = key === "fuel" || key === "memoryMiB" || key === "timeoutMs" ? 1 : 0;
    if (!Number.isSafeInteger(limits[key]) || limits[key] < min)
      throw new RangeError("Invalid QuickJS limit: " + key);
  }
  if (limits.memoryMiB > 1024 || limits.timeoutMs > TANK || limits.maxCalls > 1024 ||
      limits.outputBytes > 16 * MiB || limits.maxToolBytes > 16 * MiB)
    throw new RangeError("QuickJS limit out of range");
  if (request.code.length > MiB || encoder.encode(request.code).length > MiB) throw new Error("Script exceeds 1 MiB");
  if (request.tools.length > 128 || request.tools.some(name => !/^[a-zA-Z][a-zA-Z0-9_.-]{0,95}$/.test(name)))
    throw new Error("Invalid tool grants");
  const deadline = performance.now() + limits.timeoutMs;
  const maxFiles = limits.maxFiles ?? 1024;
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 0 || maxFiles > 1024 || request.files.size > maxFiles)
    throw new RangeError("Workspace file count limit exceeded");
  const files = new Map(request.files);
  let used = 0;
  for (const [path, bytes] of files) {
    validatePath(path);
    if (!(bytes instanceof Uint8Array)) throw new Error("Invalid file contents");
    used += bytes.byteLength;
  }
  if (used > limits.storageBytes) throw new Error("Storage limit exceeded");
  checkFolders(files);

  let preparation = images.get(wasm);
  if (!preparation) images.set(wasm, preparation = prepare(wasm));
  const { snapshot, token } = await preparation;
  let fuelLeft = limits.fuel;
  let tank = Math.min(fuelLeft, TANK);
  let gauge: WebAssembly.Global;
  let stopped: string | undefined;
  const refill = () => {
    fuelLeft -= tank - gauge.value;
    if (fuelLeft <= 0) stopped ??= "Fuel exhausted";
    if (performance.now() >= deadline) stopped ??= "Execution timed out";
    gauge.value = tank = stopped ? 0 : Math.min(fuelLeft, TANK);
    return stopped !== undefined;
  };
  const check = () => {
    if (refill()) throw new Error(stopped);
  };
  const rejected = new Set<number>();
  const vm = await QuickJS.restore(snapshot, {
    wasm,
    timezoneOffset: 0,
    wasi: () => ({ fd_write: () => 8 }),
    memoryLimit: limits.memoryMiB * MiB,
    maxStackSize: 256 * 1024,
    interruptHandler: refill,
    onUnhandledRejection(promise, _, handled) {
      if (handled) rejected.delete(promise.identity);
      else rejected.add(promise.identity);
    },
  });
  gauge = (vm._getExports() as unknown as { fuel: WebAssembly.Global }).fuel;
  gauge.value = tank;
  const pending = new Map<number, { deferred: ReturnType<QuickJS["newPromise"]>; bytes: number }>();
  const queued: { id: number; name: string; json: string }[] = [];
  const replies: Reply[] = [];
  const bufferBytes = limits.memoryMiB * MiB;
  const maxParallel = Math.max(1, Math.floor(bufferBytes / Math.max(1, limits.maxToolBytes)));
  let pendingBytes = 0;
  let wake: (() => void) | undefined;
  const deliver = (reply: Reply) => {
    replies.push(reply);
    wake?.();
  };
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const operations = (op: string, arg: JSValueHandle, extra: JSValueHandle): JSValueHandle => {
    switch (op) {
      case "entropy": return vm.newUint8Array(crypto.getRandomValues(new Uint8Array(1024)));
      case "encode": return vm.newUint8Array(encoder.encode(text(arg)));
      case "decode": {
        const bytes = arg.toUint8Array();
        const utf8 = extra.toBoolean() ? new TextDecoder("utf-8", { fatal: true }) : decoder;
        let value;
        try { value = utf8.decode(bytes); }
        catch { return vm.undefined; }
        return vm.newString(value);
      }
      case "read": {
        const bytes = files.get(validatePath(text(arg)));
        if (!bytes) throw new Error("File does not exist");
        if (bytes.byteLength > limits.memoryMiB * MiB) throw new Error("File exceeds memory limit");
        return vm.newUint8Array(bytes);
      }
      case "write": {
        const path = validatePath(text(arg));
        if (files.size >= maxFiles && !files.has(path)) throw new Error("Workspace file count limit exceeded");
        const data = extra.toUint8Array();
        const size = used - (files.get(path)?.byteLength ?? 0) + data.byteLength;
        if (size > limits.storageBytes) throw new Error("Storage limit exceeded");
        files.set(path, data);
        used = size;
        return vm.undefined;
      }
      case "remove": {
        const path = validatePath(text(arg));
        used -= files.get(path)?.byteLength ?? 0;
        files.delete(path);
        return vm.undefined;
      }
      case "call": {
        const name = text(arg);
        if (!request.tools.includes(name)) throw new Error("Tool not granted");
        const id = ++total;
        if (id > limits.maxCalls) throw new Error("Tool call limit exceeded");
        const json = text(extra);
        const bytes = encoder.encode(json).length;
        if (bytes > limits.maxToolBytes) throw new Error("Tool payload limit exceeded");
        if (bytes > bufferBytes - pendingBytes) throw new Error("Pending tool input limit exceeded");
        check();
        const deferred = vm.newPromise();
        pendingBytes += bytes;
        pending.set(id, { deferred, bytes });
        queued.push({ id, name, json });
        return deferred.handle;
      }
      default: throw new Error("Unknown guest operation");
    }
  };

  try {
    let previous = vm.undefined;
    const bridge = vm.newFunction("truman", (op, arg, extra) => {
      // quickjs-wasi duplicates the callback result for the guest. Release
      // our handle on the next call after the binding has made that copy.
      previous.dispose();
      previous = vm.undefined;
      try {
        return previous = operations(text(op), arg, extra);
      } catch (error) {
        throw Object.assign(new Error(error instanceof Error ? error.message : "Host operation failed"), {stack: ""});
      }
    });
    const metadata = JSON.stringify({
      limits,
      sizes: Array.from(files, ([path, value]) => [path, value.byteLength]),
      tools: request.tools,
    });
    const finish = vm.callFunction(vm.importHandle(token), vm.undefined, bridge, vm.newString(metadata));
    check();
    const main = vm.evalCode("(async function(){\n" + request.code + "\n})()", "run.js", EvalFlags.STRICT);
    if (!main.isPromise) throw new Error("Expected an async function body");
    for (;;) {
      vm.executePendingJobs();
      check();
      if (main.promiseState === 2) {
        const outcome = await vm.resolvePromise(main);
        if ("error" in outcome) throw new Error(outcome.error.toString());
      }
      if (rejected.size) throw new Error("Unhandled promise rejection");
      if (main.promiseState === 1) {
        if (pending.size) throw new Error("Pending tool call, await every call before returning");
        const output = text(vm.callFunction(finish, vm.undefined));
        if (encoder.encode(output).length > limits.outputBytes) throw new Error("Output limit exceeded");
        checkFolders(files);
        check();
        return { files, output, fuelUsed: limits.fuel - fuelLeft };
      }
      if (!pending.size) throw new Error("Unresolved promise without an active tool");
      // Only dispatch after the guest yielded. A script that already failed
      // or returned with an unawaited call never gets to start that work.
      const active = pending.size - queued.length;
      for (const { id, name, json } of queued.splice(0, maxParallel - active)) {
        Promise.resolve().then(() => call(name, JSON.parse(json))).then(
          value => deliver({ id, value }), () => deliver({ id, failed: true }),
        );
      }
      if (!replies.length) {
        await new Promise<void>((resolve, reject) => {
          wake = resolve;
          timer = setTimeout(() => reject(new Error("Execution timed out")), Math.max(0, deadline - performance.now()));
        });
        clearTimeout(timer);
        wake = undefined;
      }
      check();
      const answer = replies.shift()!;
      const { deferred, bytes } = pending.get(answer.id)!;
      pendingBytes -= bytes;
      pending.delete(answer.id);
      if ("failed" in answer) deferred.reject(vm.newError("Tool call failed"));
      else deferred.resolve(vm.newString(asJson(answer.value, limits.maxToolBytes)));
    }
  } catch (error) {
    if (stopped) throw new Error(stopped);
    if (gauge.value < 0) throw new Error("Fuel exhausted");
    if (error instanceof WebAssembly.RuntimeError || (error instanceof Error && /out of memory|wasm_malloc/.test(error.message)))
      throw new Error("QuickJS memory limit exceeded");
    throw new Error(error instanceof Error ? error.message.slice(0, 1024) : "Script failed");
  } finally {
    clearTimeout(timer);
    wake = undefined;
    pending.clear();
    replies.length = 0;
    vm.dispose();
  }
}
