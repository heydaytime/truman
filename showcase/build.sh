#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ${1:-} == --deploy && $# == 1 ]]; then
  : "${TRUMAN_RELEASE_PUBLIC_KEY:?pin the release verification key}"
  mkdir -p target
  snapshot=$(mktemp -d "$PWD/target/trace-release.XXXXXX")
  trap 'rm -rf "$snapshot"' EXIT
  cp -RP dist "$snapshot/"
  mkdir -p "$snapshot"/{target,showcase,web,examples/playground}
  cp -R showcase/site "$snapshot/showcase/"
  cp showcase/{build.sh,index.mjs,wrangler.jsonc} "$snapshot/showcase/"
  cp examples/playground/offline.js "$snapshot/examples/playground/"
  cp web/{index.mjs,worker.mjs,abi.mjs} "$snapshot/web/"
  ./truman verify --signed "$snapshot/dist"
  cp target/debug/truman "$snapshot/truman"
  "$snapshot/showcase/build.sh"
  web/node_modules/.bin/wrangler deploy --config "$snapshot/showcase/wrangler.jsonc"
  exit
fi
[[ $# == 0 ]] || { echo "usage: showcase/build.sh [--deploy]" >&2; exit 2; }
./truman verify
dir=target/trace-site
rm -rf "$dir"
mkdir -p "$dir/web" "$dir/triage"
cp showcase/site/{index.html,style.css,app.mjs,sample.mjs,_headers} "$dir/"
cp web/{index.mjs,worker.mjs,abi.mjs} "$dir/web/"
cp dist/triage/{manifest.json,router.wasm,triage.wasm} "$dir/triage/"
node --input-type=module <<'JS'
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
const dir="target/trace-site";
const read = path => readFileSync(dir+path);
const manifest = JSON.parse(read("/triage/manifest.json"));
writeFileSync(dir+"/release.mjs", "export default "+JSON.stringify(manifest)+";\n");
const files = ["/","/style.css","/app.mjs","/sample.mjs","/release.mjs","/web/index.mjs","/web/abi.mjs","/web/worker.mjs","/triage/manifest.json","/triage/triage.wasm","/triage/router.wasm"];
const script = readFileSync("examples/playground/offline.js","utf8").replaceAll("truman-playground-","truman-trace-");
const hash = createHash('sha256').update(script);
for(const file of files) hash.update(file).update(read(file==='/'?'/index.html':file));
writeFileSync(dir+'/offline.js', 'const CACHE="truman-trace-'+hash.digest("hex")+'", FILES='+JSON.stringify(files)+';\n'+script);
JS
