# Private Box service

Run Boxes behind your application's trusted backend on a machine you own. The service binds to `127.0.0.1` and runs scripts on this host. Each tenant gets a separate namespace of named SQLite workspaces. The application chooses the tenant credential. A credential grants full access to every Box in that namespace, so keep it out of browser bundles, guest scripts, URLs and logs.

## Embed on Node 24+

```js
import { randomBytes } from "node:crypto";
import { startBoxServer } from "@truman/box/server";
import { BoxClient } from "@truman/box/client";

const token = randomBytes(32).toString("base64url");
const service = await startBoxServer({
  directory: "./private-boxes",
  credentials: { reports: token },
  limits: { storageBytes: 4 * 1024 * 1024, timeoutMs: 5_000 },
});
try {
  const client = new BoxClient({ url: service.url, token });
  const box = await client.open("sales");
  await box.write("input", "21");
  await box.save("before");
  const run = await box.run('write("total", Number(read("input")) * 2)');
  console.log(run.decision.target, await box.readText("total"));
  await box.restore("before");
  await box.discard("before");
} finally {
  await service.close();
}
```

The example generates an ephemeral token. For a long-running service, provision a distinct random token per tenant through the host's secret manager. Rotating a credential while retaining the tenant ID preserves its files. Removing a credential leaves the files on disk. The client accepts an exact HTTPS origin or HTTP on `127.0.0.1` or `[::1]`. It rejects redirects and omits cookies. For access across machines, put a trusted TLS proxy on a private network in front of the loopback listener. The service provides no public endpoint or CORS grants.

## Evaluate one computation

Use `client.evaluate(request, signal?)` to place a self-contained computation on this server. The caller chooses the script and data to send. The authenticated `POST /v1/evaluate` request is a UTF-8 JSON object with exactly `code` and `input`. The complete request is capped at the smaller of 1 MiB and `maxBodyBytes`. The response is `{"value":{"output":"42"}}` for this example.

```js
const { output } = await client.evaluate({
  code: 'const row = JSON.parse(read("input.json")); console.log(row.quantity * row.price)',
  input: { quantity: 6, price: 7 },
});
```

Use JSON values for `input`, including null, booleans, finite numbers, strings, arrays and plain objects containing JSON values. The service parses the body and writes only `input.json`, encoded as UTF-8 using `JSON.stringify(input)`. This file counts toward file and storage quotas. Every call starts with a fresh sandbox, runs under the service's resource limits and returns only the text printed by the script. The service opens no named workspace, grants no tools, and discards staged files and interpreter state after the call. The remote host receives the submitted script and input. A script can print anything it receives.

## Standalone process

`./truman serve-boxes` builds the package and starts the same service. For an already built installation, the entry point is `node boxes/dist/serve.js`. Configure it through the process environment.

| Variable | Value |
| --- | --- |
| `TRUMAN_BOX_DIR` | Dedicated private directory, created with mode 0700 |
| `TRUMAN_BOX_CREDENTIALS` | JSON object mapping tenant IDs to distinct bearer tokens, 32–512 characters from letters, digits or `._~+/=-` |
| `TRUMAN_BOX_PORT` | Loopback port, default 8792. Use 0 to select a free port |

The process prints the bound URL at startup and closes on SIGINT or SIGTERM. The service needs exclusive use of the root directory, its tenant subdirectories and database files. Keep them on a local filesystem under a trusted application account. A lock prevents a second service from opening the same root. Back up these databases consistently with SQLite, including any active journal. Treat backups as customer data.

## Named Box protocol

Every request includes `Authorization: Bearer <token>`. Authenticated `GET /health` returns `{"ok":true}`. Use `POST /v1/boxes/<box>/<action>` with an uncompressed UTF-8 `application/json` object containing exactly the listed string fields. Tenant IDs and Box names match `^[a-z0-9][a-z0-9_-]{0,63}$`.

| Action | Fields | Result in `value` |
| --- | --- | --- |
| `open` | `{}` | Create if absent, return `null` |
| `run` | `code` | Execution receipt with output, placement decision and committed revision |
| `write` | `path`, `data` | Replace one file from standard padded base64, return `null` |
| `read` | `path` | Standard padded base64 |
| `list` | `{}` | Array of `{path, size}` sorted by path |
| `save`, `restore`, `discard` | `name` | Create, restore or discard a named snapshot, return `null` |
| `destroy` | `{}` | Delete files and snapshots, release the Box slot, return `null` |

Responses use `{"value":...}` on success or `{"error":"CODE"}` on failure. The client raises `BoxServiceError` with HTTP status and code for service errors. Examples include 401 `UNAUTHORIZED`, 404 `NOT_FOUND`, 409 `EXISTS`, 413 `QUOTA`, 422 `RUN_FAILED`, 429 `BOX_LIMIT` and 503 `BUSY`. Script failures omit guest exception text. Only `open` creates a Box. Remote handles address a name. After deletion and recreation, a handle for that name addresses the new Box. Use fresh names when lifetime separation matters.

## Bounds and cancellation

The embedded service selects a free port by default. Its other defaults are 8 admitted requests including uploads, queues, execution and response writes, 64 Boxes per tenant and 2 MiB per JSON request including base64 overhead. Override these with `capacity`, `maxBoxesPerTenant` and `maxBodyBytes`. Scripts are limited to 1 MiB of source. The host can set `limits` for memory, fuel, execution time, file bytes, file count and output bytes. Defaults are 32 MiB of guest memory, one billion fuel units, 10 seconds, 4 MiB of retained contents, 1,024 files and 64 KiB of output. Allow additional host RAM and disk for interpreter workers, request buffers, metadata and journals. See [workspace semantics](WORKSPACE.md).

Requests for one Box execute serially in the order accepted after body validation. Different Boxes may execute concurrently. The service closes each workspace handle when its operation finishes. Scripts have no tools or network grant. Use the embedded Box SDK directly for applications requiring host capabilities.

The client deadline defaults to 30 seconds, including time in the service queue. Pass an `AbortSignal` as `box.run(code, { signal })` to cancel a run. A disconnect requests cancellation and a failed script discards its staged files. Once an atomic commit starts it can complete even if the response is lost. Inspect the Box before retrying a mutation. The client never automatically replays requests.
