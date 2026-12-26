# Truman pilot delivery

The pilot ships two independent services. The [trace inspector](https://truman-trace.belose-mihir.workers.dev) is a public, fixed-example application. The [compute endpoint](https://truman-invoices.belose-mihir.workers.dev/health) accepts only authorized requests. Its historical Worker name covers all three tasks. The loopback playground models a trusted local session. Never expose the playground's grant issuer to a network.

## Release gate

1. Use a trusted checkout and the [test suite](../README.md#verification) before signing. Generate the entire Wasm package once. The [release guide](../crates/cli/README.md) describes signing and pinning. The public verification key for this pilot is [pilot.pub](pilot.pub). The private seed is supplied only to the signing job.
2. Pin the approved key out of band using `TRUMAN_RELEASE_PUBLIC_KEY`. Check `./truman verify --signed`. Distribute this exact signed directory for all platform builds. Allow no metadata files or symlinks. The binary host verifies the bytes it actually loads.
3. `./truman bundle` assembles `target/truman-<host-triple>.tar.gz` from the signed catalog and a release build. The package includes the CLI verifier, host, gateway, browser npm archive and checksums. The packaging test installs the npm archive offline and imports the SDK. Install the package only from a trusted source. The Ed25519 signature covers task artifacts. SHA256SUMS detects corruption of the accompanying binaries but does not authenticate them.
4. Extract into a new release directory. From that directory `shasum -a 256 -c SHA256SUMS` and `bin/truman verify --signed` check the release. With Node 24 and the pilot catalog, the repository's [black-box test](../scripts/check-bundle.mjs) starts the packaged services on ephemeral loopback ports using fresh test credentials. It independently issues a customer grant, verifies results, checks rejection and drains both processes. Run it with the extracted directory as working directory.
5. Use `./mobile/build.sh apple --prebuilt` and `./mobile/build.sh android --prebuilt` with the same signed release for client distribution. Mobile code must be built from the matching sources. See [mobile integration](../mobile/README.md).
6. `./truman deploy --prebuilt` stages and verifies the compute service package. It needs Wrangler credentials and the upstream `TRUMAN_TOKEN`. `./showcase/build.sh --deploy` separately stages the public app with its pinned task manifest, using only Wrangler credentials. For a new tenant, choose distinct Worker names and a unique rate-limit namespace first.

## Running the services

The release host runs as `bin/truman-host dist 127.0.0.1:8788` with the release key pin and a server-only bearer secret. The gateway runs as `bin/truman-gateway dist 127.0.0.1:8789`. It needs the same pin, a separate grant verification key, expected audience, allowed upstream origin, upstream secret and request quota. The [gateway guide](../crates/gateway/README.md) covers grant issuance, exact settings, Redis, readiness and counters.

The customer application owns sign-in and entitlement checks. Keep the services private behind TLS termination. Forward only the run route to customers. Restrict probes and metrics to operations traffic. Configure shared persistent Redis if multiple gateways must enforce a single quota. In-memory quotas reset at restart. Drain on SIGTERM. Apply connection and body deadlines at the external proxy.

The public demo uses a separate [Cloudflare rate limit](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) shared by the example route in each location. This is approximate abuse control, independent of the authenticated customer quotas. No general upstream token is present. The server verifies the exact synthetic body in addition to enforcing its length. Uploaded files cannot be analyzed remotely through the demo.

## Promotion and rollback

Keep the active and previous artifacts at distinct origins or behind digest-aware routing for the supported lifetime of installed clients. Warm the new host first, compare `/health` with the approved catalog, check gateway `/ready` and execute a scoped canary with a known answer. Check 401, 429, 502 and 503 counters separately. A 200 can still contain a task rejection. Do not promote if any canary fails.

Switch new sessions only after those checks. On error, direct new sessions to the last working version and drain the failing replica. Keep old digests available to clients already pinned to them. A failed request is never replayed automatically. Never relax a device-only policy during an outage. For the fixed public demo, redeploy the last known good signed snapshot with its matching site and SDK assets. Existing offline tabs may retain their prior service worker until closed.

This release is intended for a monitored pilot. A customer rollout still needs that customer's identity integration, a tested rollback with their actual release routing, telemetry retention settings, physical-device qualification and capacity targets.
