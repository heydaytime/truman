#!/usr/bin/env bash
# Test a consumer task in an isolated workspace without changing the checkout's catalog.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
cargo build --locked -p truman-host -p truman-cli
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/target}"
sandbox=$(mktemp -d "$PWD/target/truman-package.XXXXXX")
trap 'rm -rf "$sandbox"' EXIT
unset TRUMAN_RELEASE_PUBLIC_KEY
mkdir -p "$sandbox/crates" "$sandbox/scripts" "$sandbox/cloudflare" "$sandbox/web/node_modules/.bin"
cp scripts/deploy.sh "$sandbox/scripts/"
cp cloudflare/{index.mjs,wrangler.jsonc} "$sandbox/cloudflare/"
cp web/abi.mjs "$sandbox/web/"
cp -R crates/guest crates/router "$sandbox/crates"
cp rust-toolchain.toml Cargo.lock "$sandbox"
sed 's/,"examples\/\*"//; s/, "examples\/\*"//' Cargo.toml >"$sandbox/Cargo.toml"
cd "$sandbox"
cli="$CARGO_TARGET_DIR/debug/truman"
host="$CARGO_TARGET_DIR/debug/truman-host"
ln -s "$cli" truman
sed -n '/^```json$/,/^```$/p' crates/router/PLANNER.md | sed '1d;$d' >request.json
"$cli" plan <request.json | node -e '
const { target, implementation, parallelism, estimatedMs } = JSON.parse(require("node:fs").readFileSync(0));
require("node:assert/strict").deepEqual([target, implementation, parallelism, estimatedMs], ["device", "native", 2, 18]);
'
if sed 's/"deadlineMs": 50/"deadlineMs": 1/' request.json | "$cli" plan >refused.log 2>&1; then exit 1; fi
grep -iq deadline refused.log
# Exercise the actual deployment preflight without any network or account access.
export TRUMAN_TOKEN=fixture-only
cat >web/node_modules/.bin/wrangler <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
case $1 in
    deploy)
        [[ $2 == --config && $3 == "$PWD"/target/truman-deploy.*/cloudflare/wrangler.jsonc ]]
        [[ -f $3 && -f $(dirname "$3")/index.mjs && -f $(dirname "$3")/../web/abi.mjs ]]
        ./truman verify --signed "$(dirname "$3")/../dist" ;;
    secret)
        [[ $2 == put && $3 == TRUMAN_TOKEN && $(cat) == fixture-only ]] ;;
    *) exit 1 ;;
esac
echo "$1" >>wrangler.calls
MOCK
chmod +x web/node_modules/.bin/wrangler
"$cli" new addition
"$cli" build addition
"$cli" verify
test "$("$host" dist --run addition <tasks/addition/sample.json)" = '{"ok":6}'
if "$cli" new addition >duplicate.log 2>&1; then exit 1; fi
if "$cli" build ../bad >invalid.log 2>&1; then exit 1; fi
"$cli" verify
reject() {
    local reason=$1
    shift
    if "$@" >bad.log 2>&1; then echo "Expected rejection: $reason" >&2; exit 1; fi
    grep -q "$reason" bad.log || { cat bad.log >&2; exit 1; }
}

reject 'TRUMAN_RELEASE_PUBLIC_KEY' "$cli" verify --signed
reject 'signing seed' "$cli" sign <<<"malformed"
cp -R dist unsigned
public=$(openssl rand -base64 32 | "$cli" sign)
test "$(wc -c <dist/release.sig)" -eq 64
reject 'TRUMAN_RELEASE_PUBLIC_KEY' "$cli" verify
cp -R dist original
other=$(openssl rand -base64 32 | "$cli" sign)
export TRUMAN_RELEASE_PUBLIC_KEY="$public"
reject 'missing release signature' "$cli" verify unsigned
reject 'missing release signature' "$host" unsigned --run addition <tasks/addition/sample.json
reject 'invalid release signature' "$cli" verify
reject 'invalid release signature' "$host" dist --run addition <tasks/addition/sample.json
reject 'invalid release signature' env -u TRUMAN_TOKEN "$host" dist
reject 'invalid release signature' scripts/deploy.sh --prebuilt
reject 'deploy --prebuilt' scripts/deploy.sh
test ! -e wrangler.calls
reject 'does not match' "$cli" sign <<<"$(openssl rand -base64 32)"
cp original/release.sig dist/release.sig
"$cli" verify --signed
"$cli" verify --signed original
scripts/deploy.sh --prebuilt
test "$(cat wrangler.calls)" = "$(printf 'deploy\nsecret')"
test -z "$(find target -name 'truman-deploy.*' -print)"
test "$("$host" dist --run addition <tasks/addition/sample.json)" = '{"ok":6}'
TRUMAN_RELEASE_PUBLIC_KEY="$other" reject 'invalid release signature' "$cli" verify
TRUMAN_RELEASE_PUBLIC_KEY="" reject 'public key' "$cli" verify

printf 'tampered' >>dist/registry.mjs
reject 'registry mismatch' "$cli" verify
cp original/registry.mjs dist/registry.mjs
printf 'tampered' >>dist/addition/manifest.json
reject 'mismatch' "$cli" verify
cp original/addition/manifest.json dist/addition/manifest.json
touch dist/extra
reject 'unexpected' "$cli" verify
rm dist/extra
mv dist/addition/router.wasm router.wasm
ln -s ../../router.wasm dist/addition/router.wasm
reject 'regular file' "$cli" verify
rm dist/addition/router.wasm
mv router.wasm dist/addition/router.wasm

# An internally consistent unsigned replacement still needs a new signature.
old=$(openssl dgst -sha256 dist/addition/router.wasm | awk '{print $NF}')
printf 'corrupt' >>dist/addition/router.wasm
new=$(openssl dgst -sha256 dist/addition/router.wasm | awk '{print $NF}')
sed "s/$old/$new/g" original/addition/manifest.json >dist/addition/manifest.json
reject 'invalid release signature' "$cli" verify --signed
reject 'invalid release signature' "$host" dist --run addition <tasks/addition/sample.json
cp original/addition/{router.wasm,manifest.json} dist/addition/
"$cli" verify --signed

printf 'corrupt' >>dist/addition/addition.wasm
reject 'digest mismatch' "$cli" verify
reject 'digest mismatch' "$host" dist --run addition <tasks/addition/sample.json
echo "Scaffold, build, sign, verify, execute and artifact rejection passed"
