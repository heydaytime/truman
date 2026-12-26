"""Rebuild the offline report. Uses the standard library and the built Box SDK for forecasts."""

import argparse
import json
import math
import statistics
import subprocess
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path

from .audit import audit, gain, intervals, match
from .replay import score
from .traces import aligned, load_traces, records, require

DATA = Path(__file__).resolve().parents[1] / "eval" / "routing"
FLEET = ("linux", "pi", "server1", "studio")
MIX = ("batch", "lab", "single")
BASE = "auto cold local remote static"
MODELS = "regression distilled unprimed adaptive joint few"
WIDTH_MODELS = "joint firstReuse wide update tuned reuse"


@dataclass(frozen=True)
class Study:
    suites: tuple = MIX
    sources: tuple = FLEET
    blocks: int = 5  # repetitions in each cell
    controls: str = BASE
    challengers: str = MODELS

    def run(self, rows, resamples=10000):
        return audit(rows, self.controls.split(), contenders=self.challengers.split(),
                     expected_sources=self.sources, expected_suites=self.suites,
                     expected_blocks=self.blocks * len(self.suites) * len(self.sources),
                     resamples=resamples)


STUDIES = {
    "generalization": Study(controls=BASE + " quick", challengers=WIDTH_MODELS),
    "wide": Study(controls=BASE + " quick", challengers=WIDTH_MODELS),
    "priming": Study(controls=BASE + " quick primed", challengers="joint firstLocal update widthLocal reuse"),
    "main": Study(),
    "unseen": Study(),
    "batch": Study(("batch",)),
    "catalog": Study(("catalog",), controls="auto cold static quick scan index",
                     challengers="regression online explore distilled adaptive few"),
    "personalLive": Study(("catalog",), ("studio",), controls="auto cold static quick scan index",
                          challengers="online generic personal"),
    "lookup": Study(("catalog",), ("studio",), blocks=10, controls="auto cold static quick scan index",
                    challengers="online personal lookup lookupUpdate"),
    "stream": Study(("catalog",), ("studio",), controls="auto cold static quick scan index",
                    challengers="online personal lookup refit refitMore refitPractice"),
    "background": Study(("catalog",), ("studio",), controls="auto cold static quick scan index",
                        challengers="online personal lookup refit refitMore overlap overlapMore"),
    "streamGpu": Study(("catalog",), ("linux",), controls="auto cold static quick scan index",
                       challengers="online lookup overlap overlapMore overlapXL overlapXLMore"),
    "sustained": Study(("catalog",), ("linux",), controls="auto cold static quick scan index",
                       challengers="online lookup overlap overlapMore overlapXL overlapXLMore"),
    "project": Study(controls=BASE + " quick primed",
                     challengers="update widthLocal project projectUpdate projectLocal taught"),
    "gpu": Study(sources=("linux",), challengers="regression joint distilled tiny xl"),
    "resident": Study(("batch",), ("linux",), controls=BASE + " quick",
                      challengers="regression joint few tiny xl"),
    "wideGpu": Study(("batch",), ("linux",), controls=BASE + " quick",
                     challengers="update reuse tiny2 xl2"),
    "faults": Study(("stress",), challengers="regression distilled adaptive joint few "
                    "jointNoCooldown update updateNoCooldown reuse"),
    "original": Study(controls="auto local remote static",
                      challengers="regression distilled unprimed adaptive"),
}


def read(name):
    return json.loads((DATA / f"{name}.json").read_text(encoding="utf-8"))


def live(name):
    return list(records(DATA / f"live-{name}.jsonl.gz"))


def compact(group):
    n = group["trialsPerPolicy"]
    policies = {}
    for k, v in group["policies"].items():
        policies[k] = {
            "wall": v["wallMsPerTrial"], "active": v["trialTotalMs"] / n, "p95": v["p95Ms"], "p99": v["p99Ms"],
            "bytes": v["sentBytes"] / n, "setup": v["setupMs"] / n,
            "practice": v["calibrationMs"] / n, "probes": v["calibrationCalls"],
            "errors": v["failures"] + v["timeouts"], "unsafe": v["wrong"] + v["violations"],
        }
        if "modelMs" in v:
            policies[k]["model"] = v["modelMs"] / n
        if "trainingMs" in v:
            policies[k].update(training=v["trainingMs"] / n, fits=v["fits"], coalesced=v["coalesced"])
            if "trainedCalls" in v:
                policies[k].update({key: v[key] for key in ("trainedCalls", "comparableCalls", "overrides")})
        # Only the study fixtures give target names these meanings.
        targets = {name.rsplit("-", 1)[0] for name in v["lanes"]}
        require(targets <= {"device", "home", "loopback", "scan", "index"}, "Unexpected study target")
        policies[k]["remote"] = sum(count for name, count in v["lanes"].items()
                                    if name.rsplit("-", 1)[0] in ("home", "loopback"))
        if "coldRankings" in v:
            policies[k].update(cold=v["coldRankings"], starts=v["startedForReuse"])
    return {"n": n, "blocks": group["blocks"], "best": group["bestComparator"], "policies": policies}


def summarize_live(name, rows, resamples):
    result = STUDIES[name].run(rows, resamples)
    overall = compact(result)
    if name == "sustained":
        for policy, metrics in overall["policies"].items():
            if "fits" in metrics:
                starts = sorted(r["firstComparable"] for r in rows
                                if r["policy"] == policy and "firstComparable" in r)
                metrics["sessionsCompared"] = len(starts)
                if starts:
                    metrics["firstSupported"] = [starts[0], statistics.median(starts), starts[-1]]
    segments = {f'{s["source"]}/{s["suite"]}': compact(s) for s in result["segments"]}
    comparisons = {k: {metric: v[metric] for metric in (
        "gain", "gainCI95", "gainVsSegmentWinners", "gainVsSegmentWinnersCI95", "passesGate", "reasons"
    )} for k, v in result["comparisons"].items()}
    # Fixed contrasts distinguish what each change buys from the stricter promotion test.
    if name != "faults" and STUDIES[name].blocks >= 5 and "cold" in result["comparators"]:
        blocks = match(rows)
        groups = [blocks[k] for k in sorted(blocks)]
        strata = defaultdict(list)
        for i, group in enumerate(groups):
            ref = group["cold"]
            strata[ref["source"], ref["suite"]].append(i)
        pairs = {"cold": list(comparisons)}
        if name in ("wide", "generalization"):
            pairs.update(joint=["firstReuse", "update"], update=["reuse", "tuned", "wide"])
        if name == "wideGpu":
            pairs.update(update=["tiny2", "xl2", "reuse"], tiny2=["xl2"])
        if name == "priming":
            pairs.update(joint=["firstLocal"], update=["widthLocal", "reuse"],
                         primed=["firstLocal", "widthLocal"])
        if name == "personalLive":
            pairs.update(generic=["personal"], online=["personal"])
        if name == "lookup":
            pairs.update(personal=["lookup", "lookupUpdate"], lookup=["lookupUpdate"],
                         online=["lookup", "lookupUpdate"])
        if name == "stream":
            pairs.update(personal=["refit", "refitMore"], refit=["refitMore", "refitPractice"])
        if name == "background":
            pairs.update(refit=["overlap"], refitMore=["overlapMore"], overlap=["overlapMore"])
        if name in ("streamGpu", "sustained"):
            pairs.update(overlap=["overlapMore", "overlapXL"], overlapMore=["overlapXLMore"],
                         overlapXL=["overlapXLMore"])
        if name == "project":
            pairs.update(update=["projectUpdate", "widthLocal"], widthLocal=["projectLocal"],
                         project=["projectUpdate", "taught"], projectUpdate=["projectLocal"])
        for first, seconds in pairs.items():
            values = intervals(groups, strata.values(), [first], seconds, 1, resamples)
            for second, (ci, _) in values.items():
                totals = result["policies"]
                delta = gain(totals[second]["totalMs"], totals[first]["totalMs"])
                comparisons[second].setdefault("against", {})[first] = {"gain": delta, "ci": ci}
    return {
        "all": overall, "segments": segments, "comparators": result["comparators"],
        "comparisons": comparisons, "instrumented": all("configuration" in r for r in rows),
    }


def lookups(rows):
    counts = defaultdict(Counter)
    explored = 0
    for row in rows:
        if row["policy"] == "explore":
            explored += row["explored"]
        if row["policy"] != "online":
            continue
        for size, actions in row["lookups"].items():
            counts[int(size)].update(actions)
    return {"choices": dict(sorted(counts.items())), "explored": explored}


def faults(rows):
    errors = defaultdict(Counter)
    for row in rows:
        for condition, counts in row["conditions"].items():
            errors[row["policy"]][condition] += counts["failures"] + counts["timeouts"]
            if condition == "recovery":
                errors[row["policy"]]["remoteAfter"] += counts["remoteAttempts"]
                errors[row["policy"]]["successfulAfter"] += counts["verified"]
    return errors


def native():
    groups = defaultdict(list)
    for row in read("native-sessions"):
        require(row["verified"], "Unverified vector session")
        cap = row["cpuSlotLimit"] or "full"
        groups[row["source"], cap, row["live"]["policy"]].append(row["live"])
    report = defaultdict(dict)
    for (source, cap, policy), cohort in groups.items():
        n = sum(t["cpu"] + t["gpu"] for t in cohort)
        report[f"{source}/{cap}"][policy] = {
            "n": n, "gpu": sum(t["gpu"] for t in cohort),
            **{key: math.fsum(t[key] for t in cohort) / n
               for key in ("selectedMs", "preparationMs", "modelLoadMs")},
        }
    return report


def scaling():
    sizes = ("tiny", "small", "large", "xl")
    experiments = read("scaling") | {"6408": read("training")}
    validation = {size: {count: statistics.mean(s["validation"]["score"] for s in runs.values()
                                                if s["size"] == size)
                         for count, runs in experiments.items()} for size in sizes}
    result = {"validation": validation}
    for count, splits in read("scaling-replay").items():
        for split, runs in splits.items():
            for size in sizes:
                values = [runs[f"{size}-{seed}"]["meanMs"] for seed in (19, 37, 53)]
                result.setdefault(split, {}).setdefault(size, {})[count] = statistics.mean(values)
    return result


def personal():
    counts = read("observed-counts")
    report = read("personal")
    data = {"controls": report.pop("controls"), "cpu": read("personal-cpu")["heldOut"]}
    for mode, group in report.items():
        machines = counts[mode].values()
        timings = {size: [row["meanMs"] for row in group["runs"].values() if row["size"] == size]
                   for size in ("tiny", "small", "large", "xl")}
        data[mode] = {
            "scans": sum(m["counts"]["scan"] for m in machines),
            "n": sum(m["sessionRows"] for m in machines),
            "explored": sum(m["explored"] for m in machines),
            "line": group["line"]["meanMs"],
            "models": {k: [statistics.mean(v), min(v), max(v)] for k, v in timings.items()},
        }
    return data


def continual():
    """Mean over all seeds for each fit. The held-out requests repeat at every point."""
    short = read("continual")
    long = read("longer")
    points = sorted(short["shadow"]["line"], key=int)
    def series(group, size):
        return [statistics.mean(group["runs"][f"{size}-{seed}"][step]["meanMs"]
                                for seed in (19, 37, 53)) for step in points]

    return {"points": list(map(int, points)), "25": {k: series(short["shadow"], k)
            for k in ("tiny", "small", "large", "xl")}, "200": series(long["shadow"], "tiny"),
            "line": [short["shadow"]["line"][step]["meanMs"] for step in points],
            "stalled": series(long["stalled"], "tiny")}


def winners(runs):
    """Select one checkpoint per size, plus one overall network, using validation alone."""
    def best(keys):
        return min(keys, key=lambda k: (runs[k]["validation"]["score"], k))

    sizes = {v["size"] for v in runs.values()}
    by_size = {s: best(k for k in runs if runs[k]["size"] == s) for s in sorted(sizes)}
    by_size["deep"] = best(k for k in runs if runs[k]["size"] != "compact")
    return by_size


def forecasts(rows, names):
    """Use exactly the shipped scorer. Only pre-decision contexts cross the subprocess boundary."""
    run = subprocess.run(
        ["node", "--input-type=module", "--eval", """
            import { readFileSync } from "node:fs";
            import { CompactPredictor, ProjectPredictor } from "./boxes/dist/node.js";
            const { weights, contexts } = JSON.parse(readFileSync(0, "utf8"));
            const output = {};
            for (const [name, params] of Object.entries(weights)) {
                const model = params.format === "truman.project/1" ?
                    new ProjectPredictor(params) : new CompactPredictor(params);
                output[name] = contexts.map(c => model.predict(c));
            }
            console.log(JSON.stringify(output));
        """], cwd=DATA.parents[1], stdout=subprocess.PIPE, text=True, check=True,
        input=json.dumps({"weights": {k: read(k) for k in names}, "contexts": [r["context"] for r in rows]}),
    )
    return json.loads(run.stdout)


def cases(rows, predictions):
    examples = defaultdict(list)
    for i, row in enumerate(rows):
        c = row["context"]
        count = c["invocations"]
        stops, = [m + 1 for m in range(1, 17) if count * m * m * 2 ** m == c["workUnits"]]
        lanes = []
        for o, observed in zip(c["options"], aligned(row), strict=True):
            require(observed["status"] == "ok", "Report examples require verified timings")
            width = o["parallelism"] * (1 if o["local"] else -1)
            lanes.append([width, observed["elapsedMs"]])
        guesses = {name: [[p["ms"], p["probabilityFastest"], p["ms"] + p["uncertainty"]]
                          for p in groups[i]] for name, groups in predictions.items()}
        examples[f'{c["source"]}/{count}/{stops}'].append({
            "seq": row["seq"], "bytes": c["bytes"], "units": c["workUnits"], "lanes": lanes, "guesses": guesses,
        })
    return examples


def results(resamples=10000):
    studies = {name: summarize_live(name, live(name), resamples) for name in STUDIES}
    width = read("width-replay")
    for split in ("test", "unseen", "wtest"):
        rows = [r for r in load_traces([DATA / f"{split}.jsonl.gz"]) if r["phase"] == "trial"]
        names = ["project", "taught"]
        if split == "wtest":
            names.append("width")
        predictions = forecasts(rows, names)
        if split == "wtest":
            examples = cases(rows, predictions)
        for name in ("project", "taught"):
            metrics = score(rows, predictions=predictions[name])
            metrics["groups"] = {"all": metrics["groups"]["all"]}
            width[split]["models"][name] = {"frozen": metrics}
    return {
        "studies": studies, "lookups": lookups(live("catalog")), "faults": faults(live("faults")),
        "native": native(), "scaling": scaling(), "scoring": read("scoring"), "personal": personal(),
        "cases": examples, "width": width, "continual": continual(),
        "replay": read("replay"), "intervals": read("intervals"),
    }


def rounded(value):
    if isinstance(value, float):
        return round(value, 6)
    if isinstance(value, dict):
        return {key: rounded(item) for key, item in value.items()}
    if isinstance(value, list):
        return [rounded(item) for item in value]
    return value


def refresh(report, data):
    marker = '<script id="results" type="application/json">'
    before, rest = report.split(marker)
    _, after = rest.split("</script>", 1)
    blob = json.dumps(rounded(data), allow_nan=False, separators=(",", ":")).replace("<", r"\u003c")
    return before + marker + blob + "</script>" + after


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Check for stale numbers without writing")
    args = parser.parse_args()
    path = DATA / "REPORT.html"
    original = path.read_text(encoding="utf-8")
    updated = refresh(original, results())
    if args.check:
        if original != updated:
            parser.error("Stale report data, refresh with python -m learning.study")
    else:
        path.write_text(updated, encoding="utf-8")


if __name__ == "__main__":
    main()
