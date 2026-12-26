// Temporary, binding-only benchmark caller. No HTTP entrypoint or caller-supplied programs.
import { WorkerEntrypoint } from "cloudflare:workers";

export default class EdgeProbe extends WorkerEntrypoint {
  // Cloudflare requires one registered event handler. The probe has no queue binding.
  queue() {
    throw Error("Only private service RPC is supported");
  }
  async sample(round, mode, name, count) {
    if (
      !Number.isInteger(round) ||
      round < 0 ||
      round > 1008 ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > 20 ||
      !["quickjs", "v8", "auto", "control"].includes(mode) ||
      !["tiny", "sum", "16384", "32768", "100000", "1000000"].includes(name)
    )
      throw Error("Bad sample");
    const workUnits = name === "tiny" ? 1 : name === "sum" ? 256 : Number(name);
    const code =
      name === "tiny"
        ? "console.log(40+2)"
        : name === "sum"
          ? 'console.log(JSON.parse(read("input.json")).reduce((a,b)=>a+b,0))'
          : "let [n,steps]=JSON.parse(read('input.json')); for(let i=0;i<steps;i++) n=(Math.imul(n,1664525)+1013904223)>>>0; console.log(n)";
    const options = mode === "auto" ? { workUnits } : { workUnits, implementation: mode };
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
        results.push({ picked: "control", output: "0000000000" });
      } else {
        const { decision, output } = await this.env.TRUMAN.evaluate({ code, input }, options);
        results.push({ picked: decision.implementation, output });
      }
    }
    return results;
  }
}
