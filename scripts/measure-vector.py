"""End-to-end exact nearest-neighbor search. Requires the release OpenCL demo."""
import argparse
import json
import math
import os
from pathlib import Path
import platform
import statistics
import subprocess

ROOT = Path(__file__).resolve().parents[1]


def summary(sequence):
    ordered = sorted(sequence)
    def p(q):
        return round(ordered[math.ceil(q * len(sequence)) - 1], 6)
    return dict(n=len(sequence), median=p(.5), p95=p(.95), p99=p(.99),
                mean=round(statistics.mean(sequence), 6), min=p(.0001), max=p(1))


def report(samples, binary, resident):
    cases = [(1024, 1), (16384, 8), (131072, 32), (262144, 64)]
    results = [{"rows": n, "queries": count, "cpu": [], "gpu": []} for n, count in cases]
    device = None
    for step in range(samples):
        for offset in range(len(cases)):
            index = (step + offset) % len(cases)
            rows, queries = cases[index]
            payload = subprocess.check_output([binary, "verify", str(rows), str(queries), "5"])
            data = json.loads(payload)
            if not data["verified"] or len(data["rankings"]) != queries:
                raise ValueError("Mismatched rankings")
            device = data["gpu"]
            result = results[index]
            result["cpu"].append(data["cpuElapsedMs"])
            result["gpu"].append(data["elapsedMs"])
            result["cpuLanes"] = data["cpuPlan"]["parallelism"]
    for result in results:
        for key in ("cpu", "gpu"):
            values = result.pop(key)
            result[key+"Ms"] = summary(values)
        if resident:
            payload = subprocess.check_output(
                [binary, "measure", str(result["rows"]), str(result["queries"]), "5"],
                env={**os.environ, "BENCH_N": str(resident)})
            data = json.loads(payload)
            if not data["verified"] or data["gpu"] != device:
                raise ValueError("Mismatched device or cached results")
            for key in ("warmCpuMs", "warmGpuMs"):
                if len(data[key]) != resident:
                    raise ValueError("Missing samples")
                result[key] = summary(data[key])
            result["warmAuto"] = data["automatic"]["implementation"]
    return dict(platform=platform.machine(), device=device, k=5,
                timing="Fresh process per trial. GPU setup, transfers, search and ranking included. "
                       "CPU follows GPU in fresh processes. Resident trials alternate CPU and GPU with the same corpus, after four warm-ups. Input generation, GPU discovery and process launch excluded.",
                cases=results)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--samples", type=int, default=31)
    parser.add_argument("--binary", type=Path, default=ROOT / "demos/vector/target/release/truman-vector")
    parser.add_argument("--resident", type=int, default=101, help="Warm samples per shape, zero to omit")
    args = parser.parse_args()
    print(json.dumps(report(args.samples, args.binary, args.resident), indent=2))
