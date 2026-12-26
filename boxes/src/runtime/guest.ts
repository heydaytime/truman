/**
 * Shared guest JavaScript, inserted into a disposable realm by each adapter.
 * The bridge and staged files are captured by the installer, never passed to
 * user code. Hosts must enforce limits and authorize calls independently.
 */
export const guestSource = String.raw`(request, invoke) => {
  const { files, limits, tools } = request;
  const { parse, stringify } = JSON;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const bytes = (value) => {
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (typeof value === "string") return encoder.encode(value);
    const json = stringify(value);
    if (json === undefined) throw new TypeError("write requires bytes, text or JSON");
    return encoder.encode(json);
  };
  const sizes = request.sizes || new Map(Array.from(files, ([path, data]) => [path, data.byteLength]));
  const maxFiles = Math.min(1024, limits.maxFiles ?? 1024);
  if (sizes.size > maxFiles) throw new Error("Workspace file count limit exceeded");
  let used = 0;
  for (const size of sizes.values()) used += size;
  if (used > limits.storageBytes) throw new Error("Workspace exceeds storage limit");
  let failure;
  const fail = (message) => {
    failure = message;
    throw new Error(message);
  };
  function check(path) {
    if (typeof path !== "string" || path.length > 1024 || /^[a-z]:/i.test(path) || /[\\\x00-\x1f\x7f]|[\ud800-\udfff]/u.test(path)
        || path.split("/").some(part => !part || part === "." || part === "..")
        || encoder.encode(path).length > 1024) throw new Error("Expected a canonical relative workspace path");
  }
  function read(path, options = {}) {
    check(path);
    if (!sizes.has(path)) throw new Error("No file named " + path);
    const data = files.get(path);
    if (options.bytes) return data.slice();
    const text = decoder.decode(data);
    if (options.from === undefined && options.lines === undefined) return text;
    const start = options.from ?? 1;
    if (!Number.isSafeInteger(start) || start < 1 ||
        (options.lines !== undefined && (!Number.isSafeInteger(options.lines) || options.lines < 0)))
      throw new Error("Read expects a positive starting line and a nonnegative line count");
    return text.split("\n").slice(start - 1, options.lines === undefined ? undefined : start - 1 + options.lines).join("\n");
  }
  function write(path, value, {append = false} = {}) {
    check(path);
    const data = bytes(value);
    if (!sizes.has(path)) {
      if (sizes.size >= maxFiles) fail("Workspace file count limit exceeded");
      for (const name of sizes.keys())
        if (name.startsWith(path + "/") || path.startsWith(name + "/"))
          throw new Error("A workspace path cannot be both a file and a folder");
    }
    const old = sizes.get(path) ?? 0;
    const size = data.byteLength + (append ? old : 0);
    if (used - old + size > limits.storageBytes) fail("Storage limit exceeded");
    const next = new Uint8Array(size);
    if (append && old) next.set(files.get(path));
    next.set(data, append ? old : 0);
    files.set(path, next);
    sizes.set(path, size);
    used += size - old;
  }
  function edit(path, oldText, newText, {all = false} = {}) {
    if (!oldText || typeof oldText !== "string" || typeof newText !== "string")
      throw new TypeError("edit expects nonempty search text and replacement text");
    const text = read(path);
    const pos = text.indexOf(oldText);
    if (pos < 0) throw new Error("Text not found");
    if (!all && text.indexOf(oldText, pos + oldText.length) !== -1)
      throw new Error("Text occurs more than once. Pass {all:true} to replace every occurrence");
    write(path, text.replaceAll(oldText, () => newText));
  }
  function list(folder = "") {
    if (folder !== "") check(folder);
    const paths = [...sizes.keys()].sort();
    return paths.filter(path => !folder || path.startsWith(folder + "/")).map(path => ({path, size: sizes.get(path)}));
  }
  function remove(path) {
    check(path);
    if (!sizes.has(path)) throw new Error("No file named " + path);
    files.delete(path);
    used -= sizes.get(path);
    sizes.delete(path);
  }
  function find(glob = "**") {
    if (typeof glob !== "string" || glob.length > 1024) throw new TypeError("Expected a glob of up to 1024 characters");
    let source = "^";
    for (let i = 0; i < glob.length; i++) {
      const c = glob[i];
      if (c === "*" && glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") { i++; source += "(?:.*/)?"; }
        else source += ".*";
      } else if (c === "*") source += "[^/]*";
      else if (c === "?") source += "[^/]";
      else source += "\\^$.|+()[]{}".includes(c) ? "\\" + c : c;
    }
    const pattern = new RegExp(source + "$", "u");
    return list().filter(({path}) => pattern.test(path)).map(({path}) => path);
  }
  function grep(pattern, path) {
    const matches = [];
    const paths = path && sizes.has(path) ? [path] : list(path).map(file => file.path);
    const regex = pattern instanceof RegExp ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, "")) : null;
    for (const file of paths) {
      const lines = read(file).split("\n");
      for (let i = 0; i < lines.length; i++)
        if (regex ? regex.test(lines[i]) : lines[i].includes(String(pattern)))
          matches.push({path: file, line: i + 1, text: lines[i]});
    }
    return matches;
  }

  const output = [];
  let printed = 0;
  function print(...values) {
    const line = values.map(value => {
      if (typeof value === "string") return value;
      if (value instanceof Error) return String(value);
      if (typeof value === "bigint") return value.toString();
      return stringify(value) ?? String(value);
    }).join(" ");
    printed += (output.length ? 1 : 0) + encoder.encode(line).length;
    if (printed > limits.outputBytes) fail("Output limit exceeded");
    output.push(line);
  }

  let calls = 0, active = 0;
  const jsonCopy = (value) => {
    const json = stringify(value, (_, item) => {
      if (typeof item === "number" && !Number.isFinite(item)) throw new TypeError("Non-finite number in tool input");
      return item;
    });
    if (json === undefined) throw new TypeError("Tool calls require JSON");
    if (encoder.encode(json).length > limits.maxToolBytes) fail("Tool payload limit exceeded");
    return parse(json);
  };
  async function call(name, input = null) {
    if (typeof name !== "string" || !tools.includes(name)) throw new Error("Tool not granted: " + String(name));
    if (++calls > limits.maxCalls) fail("Tool call limit exceeded");
    active++;
    try {
      return jsonCopy(await invoke(name, jsonCopy(input)));
    } finally {
      active--;
    }
  }

  async function fetch(url, options = {}) {
    const headers = Object.fromEntries(Object.entries(options.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    if (options.body !== undefined) throw new Error("fetch does not support request bodies");
    const method = String(options.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") throw new Error("fetch only supports GET and HEAD");
    const result = await call("fetch", {url: String(url), method, headers});
    const fields = new Map(Object.entries(result.headers || {}).map(([key, value]) => [key.toLowerCase(), value]));
    const body = result.body ?? "";
    return {
      url: result.url ?? String(url),
      status: result.status,
      ok: result.status >= 200 && result.status < 300,
      headers: { get: name => fields.get(String(name).toLowerCase()) ?? null, has: name => fields.has(String(name).toLowerCase()) },
      text: async () => body,
      json: async () => parse(body),
      arrayBuffer: async () => encoder.encode(body).buffer,
    };
  }

  const console = {log: print, info: print, warn: print, error: print, debug: print};
  for (const [name, value] of Object.entries({read, write, edit, list, remove, find, grep, call, fetch, console}))
    Object.defineProperty(globalThis, name, {value, configurable: true, writable: true});
  return () => {
    if (failure) throw new Error(failure);
    if (active) throw new Error("Pending tool call, await every call before returning");
    return {files, output: output.join("\n")};
  };
}`;
