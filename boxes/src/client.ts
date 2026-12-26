import type { Run } from "./box.js";
import { deadline, decode, encode, integer, MiB, utf8 } from "./common.js";
import { validateScriptRequest, type ScriptRequest } from "./script.js";
import { decode as fromBase64, encode as toBase64 } from "./workspace/base64.js";
import type { FileInfo } from "./workspace/index.js";

export interface BoxClientOptions {
  /** Private service origin, or an HTTPS reverse proxy with no path prefix. */
  url: string;
  token: string;
  timeoutMs?: number;
}

export class BoxServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super("Box service returned " + status + " (" + code + ")");
    this.name = "BoxServiceError";
  }
}

export interface RemoteBox {
  run(code: string, options?: { signal?: AbortSignal }): Promise<Run>;
  write(path: string, data: string | Uint8Array): Promise<void>;
  read(path: string): Promise<Uint8Array>;
  readText(path: string): Promise<string>;
  list(): Promise<FileInfo[]>;
  save(name: string): Promise<void>;
  restore(name: string): Promise<void>;
  discard(name: string): Promise<void>;
  destroy(): Promise<void>;
}

const maxBytes = 24 * MiB;
async function read(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("Missing Box response");
  const reader = response.body.getReader();
  try {
    let size = 0;
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("Oversized Box response");
      chunks.push(value);
    }
    const data = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      data.set(chunk, at);
      at += chunk.length;
    }
    return decode(data);
  } finally {
    await reader.cancel();
  }
}

/** For trusted application backends only. A tenant token controls all of its boxes. */
export class BoxClient {
  readonly implementation = "quickjs";
  readonly #origin: string;
  readonly #token: string;
  readonly #timeoutMs: number;

  constructor({ url, token, timeoutMs = 30_000 }: BoxClientOptions) {
    const endpoint = new URL(url);
    const local = endpoint.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(endpoint.hostname);
    if ((!local && endpoint.protocol !== "https:") || (url !== endpoint.origin && url !== endpoint.origin + "/"))
      throw new Error("Box URL must be an HTTPS or HTTP loopback origin without credentials");
    if (typeof token !== "string" || !/^[A-Za-z0-9._~+/=-]{32,512}$/.test(token))
      throw new Error("Invalid Box token");
    this.#origin = endpoint.origin;
    this.#token = token;
    this.#timeoutMs = integer("timeoutMs", timeoutMs, 1, 2_147_483_647);
  }

  async #request<T>(path: string, input: unknown, signal?: AbortSignal, limit = maxBytes): Promise<T> {
    const clock = deadline(this.#timeoutMs, signal);
    try {
      clock.signal.throwIfAborted();
      const response = await fetch(this.#origin + path, {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
        signal: clock.signal,
        headers: { authorization: "Bearer " + this.#token, "content-type": "application/json" },
        body: encode(input, limit, "request"),
      });
      const result = await read(response);
      if (!result || typeof result !== "object") throw new Error("Invalid Box response");
      if (!response.ok) {
        const code =
          "error" in result && typeof result.error === "string" && /^[A-Z_]{1,40}$/.test(result.error)
            ? result.error
            : "UNKNOWN";
        throw new BoxServiceError(response.status, code);
      }
      if (!("value" in result)) throw new Error("Missing Box result");
      return result.value as T;
    } finally {
      clock.end();
    }
  }

  /** A fresh tool-free sandbox receives only input.json. No workspace is opened or saved. */
  async evaluate(request: ScriptRequest, signal?: AbortSignal): Promise<{ output: string }> {
    validateScriptRequest(request);
    const value = await this.#request<unknown>("/v1/evaluate", request, signal, MiB);
    if (
      !value ||
      typeof value !== "object" ||
      Object.keys(value).length !== 1 ||
      !("output" in value) ||
      typeof value.output !== "string"
    )
      throw new Error("Invalid Box evaluation response");
    return { output: value.output };
  }

  async open(name: string): Promise<RemoteBox> {
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) throw new Error("Invalid Box name");
    const call = <T>(action: string, data = {}, signal?: AbortSignal) =>
      this.#request<T>("/v1/boxes/" + name + "/" + action, data, signal);
    await call("open");
    const read = async (path: string) => fromBase64(await call<string>("read", { path }), 16 * MiB);
    return {
      run: (code, options) => call<Run>("run", { code }, options?.signal),
      async write(path, data) {
        const bytes = typeof data === "string" ? utf8.encode(data) : data;
        if (!(bytes instanceof Uint8Array) || bytes.length > 16 * MiB) throw new Error("Expected at most 16 MiB");
        await call("write", { path, data: toBase64(bytes) });
      },
      read,
      readText: async (path) => new TextDecoder().decode(await read(path)),
      list: () => call<FileInfo[]>("list"),
      save: async (name) => {
        await call("save", { name });
      },
      restore: async (name) => {
        await call("restore", { name });
      },
      discard: async (name) => {
        await call("discard", { name });
      },
      destroy: async () => {
        await call("destroy");
      },
    };
  }
}
