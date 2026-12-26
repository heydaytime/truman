"""Linux fresh-process cost of creating an in-memory Box and evaluating one script."""
import argparse
import json
import math
from pathlib import Path
import statistics
import subprocess
import time


def describe(values):
    ordered = sorted(values)
    return {"median": statistics.median(ordered), "p95": ordered[math.ceil(.95*len(ordered))-1],
            "min": ordered[0], "max": ordered[-1]}


def invoke(binary):
    begin = time.perf_counter_ns()
    result = subprocess.run(
        ["/usr/bin/time", "-f", "%M", binary, ":memory:", "run"],
        input=b'write("result","42");console.log(read("result"));',
        capture_output=True, check=True)
    duration = round((time.perf_counter_ns()-begin) / 1e6, 4)
    document = json.loads(result.stdout)
    if document.get("revision") != 1 or document.get("output") != "42":
        raise ValueError("Unexpected response from " + str(binary))
    return duration, int(result.stderr.strip())


def run(variants, count):
    results = {label: {"bytes": binary.stat().st_size, "ms": [], "rssKiB": []}
               for label, binary in variants}
    for i in range(count):
        for label, binary in (variants if i % 2 == 0 else variants[::-1]):
            ms, rss = invoke(binary)
            results[label]["ms"].append(ms)
            results[label]["rssKiB"].append(rss)
    for row in results.values():
        row["elapsedMs"] = describe(row["ms"])
        row["peakRssKiB"] = describe(row["rssKiB"])
    return dict(processesPerVariant=count, results=results,
                method="Fresh process. GNU time plus launch, in-memory SQLite, one file write and read, "
                       "receipt and exit. Order alternates. No cache flush.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--samples", type=int, default=31)
    parser.add_argument("--baseline", type=Path)
    parser.add_argument("--binary", type=Path, default=Path("target/release/truman-box"))
    args = parser.parse_args()
    builds = [("precompiled", args.binary)]
    if args.baseline:
        builds.append(("runtimeCompile", args.baseline))
    print(json.dumps(run(builds, args.samples), indent=2))
