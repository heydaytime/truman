import { createHash, timingSafeEqual } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createTruman, sqliteWorkspace, type Limits, type Truman, WorkspaceError } from "./node.js";
import { decode, encode, integer, MiB } from "./common.js";
import { validateScriptRequest } from "./script.js";
import { decode as fromBase64 } from "./workspace/base64.js";

export interface BoxServerOptions {
  /** Exclusively owned service directory. */
  directory: string;
  /** Host-supplied tenant IDs mapped to high-entropy bearer tokens. */
  credentials: Readonly<Record<string, string>>;
  /** Always listens on IPv4 loopback. Omit or use zero for a free port. */
  port?: number;
  limits?: Partial<Omit<Limits, "maxCalls" | "maxToolBytes">>;
  capacity?: number;
  maxBoxesPerTenant?: number;
  maxBodyBytes?: number;
}

export interface BoxServer {
  readonly url: string;
  close(): Promise<void>;
}

class Failure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
const bad = () => new Failure(400, "INVALID");
const digest = (value: string) => createHash("sha256").update(value).digest();

function principals(credentials: BoxServerOptions["credentials"]) {
  if (
    !credentials ||
    typeof credentials !== "object" ||
    Array.isArray(credentials) ||
    !Object.keys(credentials).length
  )
    throw new Error("Configure at least one Box tenant and bearer token");
  const entries = Object.entries(credentials);
  if (new Set(Object.values(credentials)).size !== entries.length)
    throw new Error("Box tenant tokens must be distinct");
  return entries.map(([id, token]) => {
    if (
      !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) ||
      typeof token !== "string" ||
      !/^[A-Za-z0-9._~+/=-]{32,512}$/.test(token)
    )
      throw new Error("Invalid Box tenant name or bearer token");
    return { id, hash: digest("Bearer " + token) };
  });
}

function privateDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.mode & 0o077)
    throw new Error("Use a private Box directory with permissions 0700");
}

function reply(response: ServerResponse, status: number, data: unknown) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...(status >= 400 ? { connection: "close" } : {}),
  });
  response.end(JSON.stringify(data));
}

async function body(request: IncomingMessage, maxBytes: number) {
  if (
    request.headers["content-encoding"] ||
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers["content-type"] ?? "")
  )
    throw new Failure(415, "EXPECTED_JSON");
  const oversized = new Failure(413, "TOO_LARGE");
  if (Number(request.headers["content-length"]) > maxBytes) throw oversized;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) throw oversized;
    chunks.push(chunk);
  }
  try {
    const input = decode(Buffer.concat(chunks));
    if (input && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>;
  } catch {
    throw bad();
  }
  throw bad();
}

const argumentsFor = {
  open: [],
  run: ["code"],
  write: ["path", "data"],
  read: ["path"],
  list: [],
  save: ["name"],
  restore: ["name"],
  discard: ["name"],
  destroy: [],
};
type Action = keyof typeof argumentsFor;
interface Tenant {
  directory: string;
  names: Set<string>;
}

function scriptFailure(error: unknown): never {
  if (error instanceof WorkspaceError) throw error;
  if (error instanceof DOMException && error.name === "TimeoutError") throw new Failure(408, "TIMEOUT");
  throw new Failure(422, "RUN_FAILED");
}

async function evaluate(host: Truman, limits: Limits, request: unknown, signal: AbortSignal) {
  signal.throwIfAborted();
  try {
    validateScriptRequest(request);
  } catch {
    throw bad();
  }
  let data: Uint8Array;
  try {
    data = encode(request.input, limits.storageBytes, "input");
  } catch (error) {
    if (error instanceof RangeError) throw new Failure(413, "QUOTA");
    throw bad();
  }
  if (limits.maxFiles === 0) throw new Failure(413, "QUOTA");
  const sandbox = host.sandbox({ limits, policy: { localOnly: true } });
  const files = new Map([["input.json", data]]);
  const { output } = await sandbox.evaluate(request.code, { signal, tools: [] }, files).catch(scriptFailure);
  return { output };
}

function operations(truman: Truman, limits: Readonly<Limits>, maxBoxes: number) {
  const queues = new Map<string, Promise<void>>();

  async function execute(
    path: string,
    tenant: Tenant,
    name: string,
    action: Action,
    args: Record<string, string>,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    if (!tenant.names.has(name)) {
      if (action !== "open") throw new Failure(404, "NOT_FOUND");
      if (tenant.names.size >= maxBoxes) throw new Failure(429, "BOX_LIMIT");
    }
    const workspace = sqliteWorkspace(path, { maxBytes: limits.storageBytes, maxFiles: limits.maxFiles });
    tenant.names.add(name);
    try {
      switch (action) {
        case "open":
          return null;
        case "read":
          return Buffer.from(await workspace.read(args.path)).toString("base64");
        case "write":
          await workspace.write(args.path, fromBase64(args.data, limits.storageBytes));
          break;
        case "list":
          return await workspace.list();
        case "save":
          await workspace.save(args.name);
          break;
        case "restore":
          await workspace.restore(args.name);
          break;
        case "discard":
          await workspace.discard(args.name);
          break;
        case "destroy":
          await workspace.destroy();
          // Only this service owns the directory. No later action on this name
          // starts until the handle is closed and all database files are gone.
          for (const suffix of ["-wal", "-shm", ""]) rmSync(path + suffix, { force: true });
          tenant.names.delete(name);
          break;
        case "run": {
          if (!args.code.trim() || Buffer.byteLength(args.code) > MiB) throw bad();
          const box = truman.box({ workspace, limits, policy: { localOnly: true } });
          try {
            return await box.run(args.code, { signal }).catch(scriptFailure);
          } finally {
            await box.close();
          }
        }
      }
      return null;
    } finally {
      await workspace.close();
    }
  }

  return async (
    tenant: Tenant,
    name: string,
    action: Action,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => {
    const keys = argumentsFor[action];
    if (Object.keys(args).length !== keys.length || keys.some((key) => typeof args[key] !== "string")) throw bad();
    const path = join(tenant.directory, name + ".db");
    const previous = queues.get(path) ?? Promise.resolve();
    const result = previous.then(() => execute(path, tenant, name, action, args as Record<string, string>, signal));
    const marker = result.then(
      () => {},
      () => {},
    );
    queues.set(path, marker);
    try {
      return await result;
    } finally {
      if (queues.get(path) === marker) queues.delete(path);
    }
  };
}

/** Private application service. Client requests never select tenants, tools or resource policy. */
export async function startBoxServer(options: BoxServerOptions): Promise<BoxServer> {
  const keys = ["directory", "credentials", "port", "limits", "capacity", "maxBodyBytes", "maxBoxesPerTenant"];
  if (Object.keys(options).some((key) => !keys.includes(key))) throw new Error("Unknown Box service option");
  if (options.limits && ("maxCalls" in options.limits || "maxToolBytes" in options.limits))
    throw new Error("The private Box service does not allow tools");
  const identities = principals(options.credentials);
  if (typeof options.directory !== "string" || !options.directory.trim()) throw new Error("Missing Box directory");
  const root = resolve(options.directory);
  const port = integer("port", options.port ?? 0, 0, 65535);
  const capacity = integer("capacity", options.capacity ?? 8, 1, 256);
  const maxBody = integer("maxBodyBytes", options.maxBodyBytes ?? 2 * MiB, 2, 24 * MiB);
  const maxBoxes = integer("maxBoxesPerTenant", options.maxBoxesPerTenant ?? 64, 1, 100_000);
  privateDirectory(root);
  const owner = new DatabaseSync(join(root, ".owner.db"));
  try {
    owner.exec("BEGIN IMMEDIATE");
  } catch {
    owner.close();
    throw new Error("Box directory is already in use or unavailable");
  }

  let host: Truman | undefined;
  try {
    const tenants = identities.map(({ id, hash }) => {
      const directory = join(root, id);
      privateDirectory(directory);
      const names = new Set<string>();
      for (const file of readdirSync(directory, { withFileTypes: true })) {
        if (file.isSymbolicLink()) throw new Error("Box directory must not contain symbolic links");
        if (file.isFile() && /^[a-z0-9][a-z0-9_-]{0,63}\.db$/.test(file.name)) names.add(file.name.slice(0, -3));
      }
      return { directory, names, hash };
    });
    const runtime = await createTruman({ target: "server", queue: capacity });
    host = runtime;
    const limits = runtime.sandbox({
      limits: { storageBytes: 4 * MiB, ...options.limits, maxCalls: 0, maxToolBytes: 0 },
    }).limits;
    integer("server storageBytes", limits.storageBytes, 0, 16 * MiB);
    integer("server outputBytes", limits.outputBytes, 0, MiB);
    integer("server memoryMiB", limits.memoryMiB, 1, 256);
    const perform = operations(runtime, limits, maxBoxes);
    const pending = new Map<AbortController, Promise<void>>();
    let closing: Promise<void> | undefined;

    async function handle(req: IncomingMessage, res: ServerResponse, signal: AbortSignal) {
      try {
        const supplied = digest(req.headers.authorization ?? "");
        const tenant = tenants.find((t) => timingSafeEqual(t.hash, supplied));
        if (!tenant) throw new Failure(401, "UNAUTHORIZED");
        if (req.method === "GET" && req.url === "/health") return reply(res, 200, { ok: true });
        if (req.method === "POST" && req.url === "/v1/evaluate") {
          const input = await body(req, Math.min(MiB, maxBody));
          const value = await evaluate(runtime, limits, input, signal);
          return reply(res, 200, { value });
        }
        const match = /^\/v1\/boxes\/([a-z0-9][a-z0-9_-]{0,63})\/([a-z]+)$/.exec(req.url ?? "");
        if (req.method !== "POST" || !match || !Object.hasOwn(argumentsFor, match[2]))
          throw new Failure(404, "NOT_FOUND");
        const args = await body(req, maxBody);
        const value = await perform(tenant, match[1], match[2] as Action, args, signal);
        reply(res, 200, { value });
      } catch (error) {
        if (error instanceof Failure) reply(res, error.status, { error: error.code });
        else if (error instanceof WorkspaceError) {
          const status = {
            INVALID: 400,
            QUOTA: 413,
            NOT_FOUND: 404,
            EXISTS: 409,
            CONFLICT: 409,
            CLOSED: 409,
            CORRUPT: 500,
          };
          reply(res, status[error.code], { error: error.code });
        } else reply(res, 500, { error: "INTERNAL" });
      }
    }

    const server = createServer(
      { maxHeaderSize: 8192, requestTimeout: 15_000, headersTimeout: 10_000, connectionsCheckingInterval: 1000 },
      (req, res) => {
        if (closing || pending.size >= capacity) return reply(res, 503, { error: "BUSY" });
        const controller = new AbortController();
        const flushed = new Promise<void>((done) =>
          res.once("close", () => {
            if (!res.writableFinished) controller.abort();
            done();
          }),
        );
        res.setTimeout(Math.max(30_000, limits.timeoutMs), () => res.destroy());
        const operation = handle(req, res, controller.signal)
          .then(() => flushed)
          .finally(() => pending.delete(controller));
        pending.set(controller, operation);
      },
    );
    server.maxConnections = capacity + 16;
    await new Promise<void>((ready, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        ready();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Box server has no TCP address");
    return {
      url: "http://127.0.0.1:" + address.port,
      close() {
        return (closing ??= (async () => {
          const stopped = new Promise<void>((done) => server.close(() => done()));
          for (const controller of pending.keys()) controller.abort();
          server.closeAllConnections();
          try {
            await stopped;
            await Promise.all(pending.values());
            await runtime.close();
          } finally {
            owner.close();
          }
        })());
      },
    };
  } catch (error) {
    owner.close();
    await host?.close();
    throw error;
  }
}
