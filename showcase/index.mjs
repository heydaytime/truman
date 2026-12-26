import module from "../dist/triage/triage.wasm";
import manifest from "../dist/triage/manifest.json";
import { execute } from "../web/abi.mjs";
import { sampleBody } from "./site/sample.mjs";

const example = new TextEncoder().encode(sampleBody);
const reject = (status) => new Response(null, { status, headers: { "cache-control": "no-store" } });
export default {
  async fetch(request, env) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/run/" + manifest.digest)
      return reject(404);
    // This is a public, single-fixture endpoint. No upstream key or generic compute permission.
    if (request.headers.get("Authorization") !== "Bearer public-sample") return reject(403);
    if (request.headers.get("Content-Length") !== String(example.byteLength)) return reject(413);
    if (!(await env.DEMO_LIMIT.limit({ key: "trace-example" })).success) return reject(429);
    const body = new Uint8Array(await request.arrayBuffer());
    if (body.length !== example.length || !body.every((v, i) => v === example[i])) return reject(400);
    return new Response(execute(module, body), {
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  },
};
