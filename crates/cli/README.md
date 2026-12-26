# Truman CLI

`./truman plan` reads a [placement request](../router/PLANNER.md) as JSON on stdin and prints the selected target, implementation, parallelism, estimates and rejections. It needs no task build, credentials or running server. With no eligible destination it reports an error and exits unsuccessfully. Planning never executes a job.

## Signed task releases

An operator can pin the key of the team that publishes Truman tasks. The CLI, Wasmtime host and deployment launcher use the [same verifier](../release/src/lib.rs). The trust anchor comes from deployment configuration, never from the artifacts being verified.

## Publishing a release

Build the complete task set once. Verify and test it on a trusted builder before signing. The signing job reads a dedicated Ed25519 seed as one standard Base64 string on stdin. Use 32 uniformly random bytes stored in a secret manager. Keep the seed out of the repository, package, shell arguments, logs and runtime environment. Use a different key from the customer gateway's grant issuer.

```sh
./truman build
./truman verify
./truman sign < /run/secrets/truman-release-seed
```

The signer writes a 64-byte detached signature to `dist/release.sig` and prints only the standard Base64 public key. Supply that key to operators through a trusted configuration channel. If `TRUMAN_RELEASE_PUBLIC_KEY` is already configured, signing requires the matching private seed.

Distribute the entire signed `dist/` directory without editing or reformatting files. Keep it in an immutable release location. Each build replaces the package and its signature. A secret manager can pipe the seed directly to a prebuilt, trusted `truman` CLI binary to keep the signing job separate from Cargo and untrusted build scripts.

## Deployment checks

Pin `TRUMAN_RELEASE_PUBLIC_KEY` to the approved standard Base64 encoding of the raw 32-byte Ed25519 public key. Treat a missing setting as a deployment error. The following examples assume a trusted checkout, a prebuilt package in `dist/` and any required server credentials.

```sh
./truman verify --signed
./truman run itinerary < examples/itinerary/sample.json
```

- `./truman verify --signed [directory]` requires both a trusted key and a signature. The directory defaults to `dist/`. A nonzero exit blocks promotion.
- `./truman serve` and `./truman run` verify the full package before compiling the checked module bytes. The host does this once at startup. Restart the host to change releases or trust configuration.
- `./truman deploy --prebuilt` stages a private snapshot and verifies it before invoking Wrangler. With a configured key the launcher refuses to rebuild. Direct invocations of Wrangler bypass this check.
- `./truman demo --prebuilt` and `./mobile/build.sh apple --prebuilt` or `android --prebuilt` invoke the package verifier before using the supplied bundle. They require their built-in tasks.
- For unsigned local development, omit the signature and leave the key unset. Structural checks still run. A signed package without a pinned key fails. A configured key makes the signature mandatory, including when the variable is present but empty or malformed.

## Coverage and limits

The signed message contains the UTF-8 domain `truman-release-v1` followed by one zero byte, the raw 32-byte SHA-256 hash of the canonical catalog, and the 64 lowercase hexadecimal ASCII bytes of the shared router's SHA-256 digest. The catalog binds every task name to its Wasm SHA-256 hash. The verifier checks each module, every router copy, exact generated manifests and Worker registry bytes, and the expected file inventory. It rejects symbolic links and unexpected entries. The Wasmtime host executes the verified bytes in memory.

The signature covers the task package only. The operator must still trust and control the launcher, Worker adapter, SDKs, native code, credentials, deployment tooling and web origin. Browser clients check module digests against their served manifest. They do not independently verify a release signature. A valid older release remains valid under its signing key. Keep an approved version list in the deployment system if rollback must be prevented. For key rotation, publish a new signed bundle and update the deployment pin together.

The [isolated package tests](../../scripts/test-package.sh) generate ephemeral keys, sign and execute a fresh consumer task, test rejection paths and run deployment preflight against a fixture in place of Wrangler.
