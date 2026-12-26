# Customer gateway

The gateway lets a signed-in customer invoke an approved task without putting a server credential in their app. It is an optional layer between Truman clients and a Wasmtime host or Cloudflare Worker. The client's local routing and offline calls need no gateway or sign-in.

1. The application backend authenticates the customer using the app's own identity system and checks their access to a specific task.
2. The backend signs a brief grant scoped to that customer, environment and exact Wasm digest. The app sends it as a bearer token only when the router selects that destination.
3. The gateway verifies the grant, charges the customer's quota and sends the input to the configured service using a separate server credential. It forwards the result to the caller.

The gateway never issues grants over HTTP. The application's session, authorization checks and choice of trusted upstream remain under the application's control.

## Trusted backend

Use `Issuer::from_seed(&seed)` with a dedicated, uniformly random 32-byte Ed25519 seed loaded from server-side secret storage. Retain the issuer for reuse. Distribute only `issuer.public_key()` to the gateway. For local tests, `Issuer::generate()` creates a fresh signing key in memory. Restarting with a new key requires updating all verifiers and obtaining new tokens.

```rust
use truman_gateway::Issuer;

// Called after authentication and an application-level permission check.
fn grant(
    issuer: &Issuer,
    authorized_customer_id: &str,
    approved_digest: &str,
) -> anyhow::Result<String> {
    issuer.issue(authorized_customer_id, "expenses.prod", approved_digest, 120)
}
```

Derive the subject from the authenticated session. Use an opaque identifier unique across tenants. Resolve the digest from the server's approved catalog after checking the user's entitlement. Never trust an arbitrary customer ID, audience or digest supplied by the caller. Mark grant responses `Cache-Control: no-store` and protect the issuance endpoint with the same session, CSRF and abuse controls as the rest of the app.

The issuer signs EdDSA JWTs with token type `truman-run+jwt`, issuer `truman-gateway-v1`, and claims `sub`, `aud`, `digest`, `iat` and `exp`. The audience and subject must be 1–256 printable ASCII bytes without spaces. Use unique audiences and keys for separate trust domains. The lifetime is 1–300 seconds with no clock-skew allowance. Synchronize backend and gateway clocks. Bearer tokens are readable and reusable within their lifetime. Keep personally identifying details out of claims and exclude credentials from logs. Revoking an app session stops new issuance. Existing grants remain valid until expiry or key replacement.

## Standalone gateway

`cargo run --release -p truman-gateway -- dist 127.0.0.1:8789` starts the gateway for the tasks in `dist/catalog.json`. The listen address defaults to loopback port 8789. For unsigned local tests, the directory can contain only the catalog. For a signed deployment, supply the complete package and configure the trusted release key.

| Environment variable | Purpose |
| --- | --- |
| `TRUMAN_PUBLIC_KEY` | Standard Base64 encoding of the raw 32-byte verification key from `issuer.public_key()` |
| `TRUMAN_AUDIENCE` | Expected audience, such as `expenses.prod` |
| `TRUMAN_UPSTREAM` | Fixed HTTPS origin of the Worker or self-hosted service. HTTP is permitted only for loopback |
| `TRUMAN_TOKEN` | Upstream service's private bearer credential. Keep it off customer devices |
| `TRUMAN_RPM` | Positive integer request limit per authenticated subject per task per window |
| `TRUMAN_REDIS_URL` | Optional Redis connection URL for shared quotas. Use a verified `rediss://` endpoint or loopback `redis://` for local tests |
| `TRUMAN_RELEASE_PUBLIC_KEY` | Standard Base64 Ed25519 release verification key. Set this independently of the grant verification key |

The binary serves plain HTTP. Terminate TLS at a trusted reverse proxy for public access and enforce connection and pre-authentication traffic limits there. Keep the operational routes private.

Pin `TRUMAN_RELEASE_PUBLIC_KEY` in deployment configuration. When the variable or a `release.sig` file is present, the gateway [verifies the full signed package](../cli/README.md) before binding a socket and constructs its routes from the verified module bytes. Missing keys, unsigned packages with a configured key, invalid signatures and modified modules block startup. Restart the gateway after a release change. Deploy matching task artifacts to the upstream.

To embed the gateway in an Axum service, merge a router for each distinct authorized digest. This supports different upstreams and limits for different tasks.

```rust
let task = truman_gateway::router(truman_gateway::Config {
    public_key: issuer.public_key(),
    audience: "expenses.prod".into(),
    digest: approved_digest,
    upstream: worker_origin,
    token: server_credential,
    requests_per_minute: 60,
})?;
let app = axum::Router::new().merge(task);
```

## Quotas and replication

Without Redis, each task tracks up to 10,000 subjects in memory using fixed 60-second windows. Each replica counts independently and restarting clears its counters.

Set `TRUMAN_REDIS_URL` on **every** replica for a shared limit. Use the same backend, audience, release and rate across replicas. Keep the URL in secret storage. For an embedded gateway, construct `truman_gateway::SharedQuota::new(&url)?` in a Tokio runtime, then call `truman_gateway::router_with_quota(config, Some(shared.clone()))?` for each task.

- The gateway uses one Redis key per audience, task digest and customer. The key contains a hash of those fields, so raw account IDs stay out of Redis. A single atomic script starts the 60-second window with the first attempt and increments the count without extending the expiry. A burst on either side of a window boundary can consume two windows in quick succession.
- Configure Redis authentication, access to `truman:quota:v1:*` and permission for `EVAL`, `GET`, `SET` and `INCR`. Use a writable primary, sufficient memory and no eviction of active counters. Enable Redis persistence for backend restarts. The live test uses an append-only log with `appendfsync always`. Lost writes or evictions can reopen quota early.
- A configured Redis backend is mandatory at request time. One check has a 500 ms budget including connection acquisition. On timeout or backend failure the gateway returns 503 without forwarding, switching to local limits or replaying a charge. A timed-out attempt may already have been counted.
- Authenticated attempts consume quota even if the body or upstream later fails. The concurrency guard runs first. Requests rejected at that guard do not consume quota.

## Operating the standalone service

| Route | Behavior |
| --- | --- |
| `GET /health` | Returns the locally configured task catalog without querying dependencies |
| `GET /ready` | Returns 200 only when the upstream's `/health` task map matches exactly and the configured quota backend passes a write probe. Returns 503 on failure, timeout, mismatch or probe saturation |
| `GET /metrics` | Prometheus text with completed POST counts by status and cumulative processing time in seconds. No customer, token, URL, task or input labels |

Use readiness for traffic admission and health for process liveness. Each readiness probe permits up to 500 ms for Redis and 2 seconds for the upstream. The gateway permits two simultaneous probes and uses a separate expiring probe key. This checks the catalog and quota path. A synthetic authorized call can separately verify service credentials and task execution.

`truman_gateway_requests_total` counts completed POSTs to registered task routes, including authorization errors. HTTP 200 includes task-level errors. `truman_gateway_request_seconds_total` measures the aggregate time spent producing these responses. Compute mean processing time from the change in seconds divided by the change in request count. Both counters reset at process start.

Drain the replica from the load balancer before sending SIGTERM or Ctrl-C. The server stops accepting connections and completes in-flight requests. Allow at least 25 seconds for the body and forwarding deadlines plus scheduling overhead. Enforce idle client timeouts at the proxy.

## Client behavior and limits

Configure the gateway origin as the Truman remote and supply a current customer grant. The browser token callback can obtain it from the app backend on demand. Send only the short-lived token to native clients. See [the browser SDK](../../web/README.md) and [mobile bindings](../../mobile/README.md).

- `POST /v1/run/<digest>` accepts a single `Authorization: Bearer <grant>` header and the task's JSON input. The gateway permits cross-origin bearer requests without cookies. Grant issuance needs separate origin restrictions.
- Requests and responses are limited to 1 MiB each. The gateway allows 10 seconds to receive a body and 10 seconds for upstream I/O. There are 32 in-flight permits per task, held through forwarding. The relay discards incoming headers and query parameters, rejects redirects, and never retries. It returns only valid Truman JSON envelopes on success.
- An invalid, expired or incorrectly scoped token returns 401. Unknown paths return 404, oversized requests return 413, exhausted quotas return 429, and saturated capacity returns 503. Invalid upstream replies return 502. Task errors retain their HTTP 200 error envelope.
- The gateway and upstream see the task input. Device-only policy must be enforced at the client before any upload. A valid grant authorizes a task invocation, so the upstream must independently check permissions for any privileged data access. Never accept unverified client results for authoritative actions.

`cargo test -p truman-gateway` exercises grant verification, scope, quota resets, merged routes, CORS, header isolation, message bounds, redirects, and the standalone binary against a loopback test service. It also verifies failure on a stalled Redis connection, readiness on a mismatched catalog, aggregate metrics, shutdown on Unix and rejection of invalid releases.

With `redis-server` on PATH or `TRUMAN_REDIS_SERVER` set to its executable, `cargo test -p truman-gateway -- --include-ignored` also starts a disposable loopback Redis process. The test sends 20 requests to two independent routers, verifies exactly five admissions, checks isolation across scopes and tests persistence through an abrupt Redis restart. It uses an isolated temporary database and never connects to a configured production Redis service.
