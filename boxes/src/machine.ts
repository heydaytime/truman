import childProcess from "node:child_process";
import os from "node:os";
import { integer, MiB } from "./common.js";
import { machineSnapshot, type MachineSnapshot } from "./planner.js";

const freshnessMs = 5_000;
const cpuIntervalMs = 100;

function counters(at: number) {
  const cores = os.cpus();
  let busy = 0,
    idle = 0;
  for (const { times } of cores) {
    busy += times.user + times.nice + times.sys + times.irq;
    idle += times.idle;
  }
  return { at, count: cores.length, busy, idle };
}

function medianRate(units: number, run: () => void) {
  run(); // Warm the JIT and touch the buffers before measuring.
  const rates: number[] = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    run();
    const ms = performance.now() - start;
    if (!(ms > 0)) throw new Error("Insufficient timer resolution for machine calibration");
    rates.push(units / ms);
  }
  return rates.sort((a, b) => a - b)[1];
}

/** One local machine. No timers, network requests or automatic subprocesses. */
export class NodeMachine {
  #cpu?: ReturnType<typeof counters> & { fraction?: number };
  #calibration?: Pick<MachineSnapshot, "cpuUnitsPerMs" | "memoryMiBPerMs">;
  #gpu?: { at: number; gpuBusy: number; gpuFreeMiB: number };
  #sampling = false;

  /** Host-wide CPU time deltas require two readings at least 100 ms and less than 5 s apart.
   * cpus counts the parallelism available to this process. Neither value grants capacity.
   * ageMs tracks the oldest live sensor reading. */
  snapshot(): MachineSnapshot {
    const now = performance.now();
    const prev = this.#cpu;
    if (!prev || now - prev.at >= cpuIntervalMs) {
      this.#cpu = counters(now);
      const next = this.#cpu;
      if (prev && now - prev.at < freshnessMs && prev.count === next.count) {
        const busy = next.busy - prev.busy;
        const idle = next.idle - prev.idle;
        if (busy >= 0 && idle >= 0 && busy + idle > 0) next.fraction = busy / (busy + idle);
      }
    }
    const report: MachineSnapshot = {
      ageMs: 0,
      cpus: os.availableParallelism(),
      freeMiB: Math.floor(os.freemem() / MiB),
      ...this.#calibration,
    };
    if (this.#cpu?.fraction !== undefined) {
      report.cpuBusy = this.#cpu.fraction;
      report.ageMs = now - this.#cpu.at;
    }
    if (this.#gpu && now - this.#gpu.at < freshnessMs) {
      report.gpuBusy = this.#gpu.gpuBusy;
      report.gpuFreeMiB = this.#gpu.gpuFreeMiB;
      report.ageMs = Math.max(report.ageMs, now - this.#gpu.at);
    }
    return machineSnapshot(report);
  }

  /** Synchronous opt-in microbenchmarks. Rates describe integer loop iterations
   * and copies of two MiB buffers in this JS runtime.
   * They stay fixed until the next calibration or a new NodeMachine. */
  calibrate(): MachineSnapshot {
    const iterations = 262_144;
    let x = 1;
    const cpuUnitsPerMs = medianRate(iterations, () => {
      for (let i = 0; i < iterations; i++) x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
    });
    const source = new Uint8Array(2 * MiB).fill(1 + (x & 127));
    const destination = new Uint8Array(source.length);
    const memoryMiBPerMs = medianRate((4 * source.length) / MiB, () => {
      for (let i = 0; i < 4; i++) destination.set(source);
    });
    if (destination.at(-1) !== source.at(-1)) throw new Error("Machine calibration copy failed");
    this.#calibration = { cpuUnitsPerMs, memoryMiBPerMs };
    this.#cpu = undefined; // Exclude calibration work from the next CPU interval.
    return this.snapshot();
  }

  /** Explicitly query one NVIDIA device. A failed command rejects and clears
   * the prior GPU reading. The caller decides when to request the next sample. */
  async sampleNvidia(deviceIndex = 0): Promise<MachineSnapshot> {
    integer("deviceIndex", deviceIndex, 0, 0xffffffff);
    if (this.#sampling) throw new Error("An NVIDIA sample is already in progress");
    this.#sampling = true;
    this.#gpu = undefined;
    try {
      const at = performance.now();
      const stdout = await new Promise<string>((resolve, reject) => {
        childProcess.execFile(
          "nvidia-smi",
          [`--id=${deviceIndex}`, "--query-gpu=utilization.gpu,memory.free", "--format=csv,noheader,nounits"],
          {
            shell: false,
            env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
            windowsHide: true,
            timeout: 2_000,
            killSignal: "SIGKILL",
            maxBuffer: 1024,
            encoding: "utf8",
          },
          (err, output) => (err ? reject(err) : resolve(output)),
        );
      });
      const parsed = /^(\d{1,3}),[ \t]*(\d+)$/.exec(stdout.trim());
      if (!parsed || Number(parsed[1]) > 100 || !Number.isSafeInteger(Number(parsed[2])))
        throw new Error("Expected one nvidia-smi utilization percentage and free MiB reading");
      this.#gpu = { at, gpuBusy: Number(parsed[1]) / 100, gpuFreeMiB: Number(parsed[2]) };
      return this.snapshot();
    } finally {
      this.#sampling = false;
    }
  }
}

function checkTarget(target: string) {
  if (typeof target !== "string" || !/^[A-Za-z0-9._:/-]{1,128}$/.test(target))
    throw new TypeError("Invalid machine target");
}

/** Local cache of trusted, already authenticated reports, one per target.
 * Include transit time in ageMs on receipt. No remote clock comparisons or polling. */
export class MachineReports {
  readonly #ttl: number;
  readonly #entries = new Map<string, { at: number; report: MachineSnapshot }>();
  constructor({ ttlMs = freshnessMs }: { ttlMs?: number } = {}) {
    this.#ttl = integer("ttlMs", ttlMs, 1, 300_000);
  }
  ingest(target: string, report: MachineSnapshot): void {
    checkTarget(target);
    const clean = machineSnapshot(report);
    const at = performance.now() - clean.ageMs;
    const current = this.#entries.get(target);
    if (clean.ageMs >= this.#ttl || (current && current.at > at)) return;
    this.#entries.delete(target);
    if (this.#entries.size === 128) this.#entries.delete(this.#entries.keys().next().value!);
    this.#entries.set(target, { at, report: clean });
  }
  snapshot(target: string): MachineSnapshot | undefined {
    checkTarget(target);
    const entry = this.#entries.get(target);
    if (!entry) return;
    const ageMs = performance.now() - entry.at;
    if (ageMs >= this.#ttl) {
      this.#entries.delete(target);
      return;
    }
    return { ...entry.report, ageMs };
  }
}
