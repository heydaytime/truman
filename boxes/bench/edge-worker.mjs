import kernel from "./kernel.wasm";
import TrumanService from "../cloudflare/worker.mjs";
export { WorkspaceDO } from "../cloudflare/worker.mjs";

// The bundled and direct loader paths only run these pure, self-contained functions.
// Their IDs version both the code and configuration. Inputs never enter either.
function fixture(name, run) {
  const source = run.toString();
  const program = `truman-bench-v1-${name}`;
  const module = `import { WorkerEntrypoint } from "cloudflare:workers";
    const execute = ${source};
    let boot;
    export default class extends WorkerEntrypoint {
      run(input) {
        boot ??= crypto.randomUUID();
        return { output: String(execute(input)), boot };
      }
    }`;
  const definition = {
    compatibilityDate: "2026-09-01",
    globalOutbound: null,
    limits: { cpuMs: 100, subRequests: 1 },
    mainModule: "main.js",
    modules: { "main.js": module },
  };
  const code = `console.log((${source})(JSON.parse(read("input.json"))))`;
  return { program, run, definition, code };
}

const tiny = fixture("tiny", () => 40 + 2);
const sum = fixture("sum", (values) => values.reduce((a, b) => a + b, 0));
const loop = fixture("loop", ([n, steps]) => {
  for (let i = 0; i < steps; i++) n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
  return n;
});

function runWasm(name, input) {
  const e = new WebAssembly.Instance(kernel).exports;
  if (name === "tiny") return e.tiny();
  if (name === "sum") {
    new Uint32Array(e.memory.buffer, e.buffer(), 256).set(input);
    return e.sum();
  }
  return e.loop_steps(...input);
}

export default class LocalProbe extends TrumanService {
  async sample(round, mode, name, count) {
    if (
      !Number.isInteger(round) ||
      round < 0 ||
      round > 1008 ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > 20 ||
      !["control", "standard", "wasm", "stable", "fresh-direct", "fresh", "quickjs", "auto"].includes(mode) ||
      !["tiny", "sum", "16384", "32768", "100000", "1000000"].includes(name)
    )
      throw Error("Bad sample");
    const workUnits = name === "tiny" ? 1 : name === "sum" ? 256 : Number(name);
    const { program, run, definition, code } = name === "tiny" ? tiny : name === "sum" ? sum : loop;
    const implementation = mode === "fresh" ? "v8" : mode;
    const options = mode === "auto" ? { workUnits } : {
      workUnits, implementation, allowDynamicWorker: implementation === "v8",
    };
    const results = [];
    for (let i = 0; i < count; i++) {
      const seed = 50001 + round * count + i;
      const input =
        name === "tiny"
          ? null
          : name === "sum"
            ? Array.from({ length: 256 }, (_, i) => i + seed)
            : [seed, workUnits];
      if (mode === "control") {
        results.push({ picked: mode, output: "0000000000" });
      } else if (mode === "standard") {
        results.push({ picked: mode, output: String(run(input)) });
      } else if (mode === "wasm") {
        results.push({ picked: mode, output: String(runWasm(name, input) >>> 0) });
      } else if (mode === "stable" || mode === "fresh-direct") {
        const stub = mode === "stable"
          ? this.env.LOADER.get(program, async () => definition)
          : this.env.LOADER.load(definition);
        const { output, boot } = await stub.getEntrypoint().run(input);
        results.push({ picked: mode, output, program, boot });
      } else {
        const { decision, output } = await this.evaluate({ code, input }, options);
        results.push({ picked: decision.implementation, output });
      }
    }
    return results;
  }
}
