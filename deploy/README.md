# Truman pilot delivery

The [compute endpoint](https://truman-invoices.belose-mihir.workers.dev/health) accepts only authorized requests. Its historical Worker name covers all three tasks. The loopback playground models a trusted local session. Never expose the playground's grant issuer to a network.

## Release gate

1. Use a trusted Linux checkout and the [test suite](../README.md#verification) before signing. Generate the entire Wasm package once. The [release guide](../crates/cli/README.md) describes signing and pinning. The public verification key for this pilot is [pilot.pub](pilot.pub). The private seed is supplied only to the signing job.
2. Pin the approved key out of band using `TRUMAN_RELEASE_PUBLIC_KEY` on both builders. Check `./truman verify --signed` on Linux. Distribute this exact signed directory for all platform builds. Allow no metadata files or symlinks. The binary host verifies the bytes it actually loads.
3. On Linux, run `./truman bundle` from the repository root. It builds the native release and both SDKs, installs the npm archives offline, checks consumer types and exercises SQLite interoperability between Node and Rust. A successful build leaves just the verified web and Box archives in a fresh `target/portable/`.
4. On Linux, run `scripts/handoff.py export bundle`. Transfer the exported file to the Mac and obtain its SHA-256 digest through a trusted channel. From the Mac checkout at the same commit, run `scripts/handoff.py import bundle FILE SHA256` with the transferred file and expected digest. Then run `./truman bundle`. It verifies the handoff and signed catalog before building the Darwin binaries. It reuses the exact SDK archives without installing npm dependencies or repeating the SDK tests.
5. Each builder produces `target/truman-<host-triple>.tar.gz` with the CLI verifier, host, gateway, Rust Box, signed catalog, both SDK archives, notices and checksums. Install only from a trusted source. The Ed25519 signature covers task artifacts. SHA256SUMS detects corruption of the accompanying binaries but does not authenticate them.
6. Extract into a new release directory. From that directory `shasum -a 256 -c SHA256SUMS` and `bin/truman verify --signed` check the release. With Node 24 and the pilot catalog, the repository's [black-box test](../scripts/check-bundle.mjs) starts the packaged services on ephemeral loopback ports using fresh test credentials. It independently issues a customer grant, verifies results, checks rejection and drains both processes. Run it with the extracted directory as working directory.
7. Use `./mobile/build.sh apple --prebuilt` and `./mobile/build.sh android --prebuilt` with the same signed release for client distribution. Mobile code must be built from the matching sources. See [mobile integration](../mobile/README.md).
8. `./truman deploy --prebuilt` stages and verifies the compute service package. It needs Wrangler credentials and the upstream `TRUMAN_TOKEN`. For a new tenant, choose a distinct Worker name.

## Running the services

The release host runs as `bin/truman-host dist 127.0.0.1:8788` with the release key pin and a server-only bearer secret. The gateway runs as `bin/truman-gateway dist 127.0.0.1:8789`. It needs the same pin, a separate grant verification key, expected audience, allowed upstream origin, upstream secret and request quota. The [gateway guide](../crates/gateway/README.md) covers grant issuance, exact settings, Redis, readiness and counters.

The customer application owns sign-in and entitlement checks. Keep the services private behind TLS termination. Forward only the run route to customers. Restrict probes and metrics to operations traffic. Configure shared persistent Redis if multiple gateways must enforce a single quota. In-memory quotas reset at restart. Drain on SIGTERM. Apply connection and body deadlines at the external proxy.

## Private Box backends

The [Node Box service](../boxes/SERVER.md) listens only on loopback. Use a dedicated data directory and distinct credentials per tenant. Its state lives outside the release. A backup must include SQLite journals and be accessible only to that tenant's operators.

The [Cloudflare service](../boxes/README.md#cloudflare) is a separate Worker, `truman-boxes`. Its [configuration](../boxes/cloudflare/wrangler.jsonc) disables workers.dev and preview URLs. It omits the Worker Loader binding, so only QuickJS is available. Keep the loader confined to local workerd fixtures. Keep it free of routes, triggers, static assets and HTTP handlers. The trusted application calls it through a service binding. A catalog deployment never publishes or updates this service.

Build the Box SDK against the verified catalog. Use the project Wrangler binary with `deploy --config boxes/cloudflare/wrangler.jsonc --dry-run` to inspect the bindings before deploying that configuration. Verify the deployed subdomain and previews are disabled and no routes or custom domains are attached. The [local service benchmark](../boxes/bench/local-service.mjs) uses workerd to check cross-engine persistence, rollback and deletion on a fresh synthetic ID. Reverting code preserves Durable Object data and migrations. Test schema compatibility before switching versions. Keep application authorization separate from release credentials.

## Promotion and rollback

Keep the active and previous artifacts at distinct origins or behind digest-aware routing for the supported lifetime of installed clients. Warm the new host first, compare `/health` with the approved catalog, check gateway `/ready` and execute a scoped canary with a known answer. Check 401, 429, 502 and 503 counters separately. A 200 can still contain a task rejection. Do not promote if any canary fails.

Switch new sessions only after those checks. On error, direct new sessions to the last working version and drain the failing replica. Keep old digests available to clients already pinned to them. A failed request is never replayed automatically. Never relax a device-only policy during an outage.

This release is intended for a monitored pilot. A customer rollout still needs that customer's identity integration, a tested rollback with their actual release routing, telemetry retention settings, physical-device qualification and capacity targets.
