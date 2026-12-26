"""Diagnostic replay on paired synthetic tasks. This cannot measure live policy value."""

import argparse
import json
import math
from collections import defaultdict
from pathlib import Path

from .traces import aligned, load_traces, require


def percentile(values, q):
    return sorted(values)[math.ceil(q * len(values)) - 1] if values else None


def stats(samples):
    times = [m["elapsedMs"] for m, _ in samples if m["status"] == "ok"]
    gaps = [(m["elapsedMs"] - best, best) for m, best in samples
            if m["status"] == "ok" and best is not None]
    return {
        "trials": len(samples),
        "failed": len(samples) - len(times),
        "meanMs": math.fsum(times) / len(times) if times else None,
        "p95Ms": percentile(times, 0.95),
        "sentBytes": sum(m["sentBytes"] for m, _ in samples),
        "meanRegretMs": math.fsum(g for g, _ in gaps) / len(gaps) if gaps else None,
        "within5pct": sum(g <= best * 0.05 for g, best in gaps) / len(gaps) if gaps else None,
    }


def breakdown(rows, choices):
    groups = defaultdict(list)
    for row, choice in zip(rows, choices, strict=True):
        if row["phase"] != "trial" or choice is None:
            continue
        context = row["context"]
        family = context["operation"]
        if family == "itinerary" and context["invocations"] > 1:
            family = "batch"
        if choice == "auto":
            # A separately executed policy may have changed width or seen a different queue.
            result, best = row["auto"], None
        else:
            measurements = aligned(row)
            best = min((m["elapsedMs"] for m in measurements if m["status"] == "ok"), default=None)
            result = measurements[choice]
        for key in ("all", "operation/" + family, "source/" + context["source"],
                    "condition/" + row["condition"]):
            groups[key].append((result, best))
    return {key: stats(samples) for key, samples in groups.items()}


def controls(rows):
    def fixed(row, local):
        return next((i for i, o in enumerate(row["context"]["options"]) if o["local"] == local), None)

    def widest(row, local):
        options = row["context"]["options"]
        candidates = [i for i, o in enumerate(options) if o["local"] == local]
        return max(candidates, key=lambda i: options[i]["parallelism"], default=None)

    def oracle(row):
        outcomes = aligned(row)
        return min(range(len(outcomes)), key=lambda i: (outcomes[i]["status"] != "ok", outcomes[i]["elapsedMs"]))

    paths = {label: breakdown(rows, [next((i for i, o in enumerate(r["context"]["options"])
                                          if o[key] == label), None) for r in rows])
             for key, label in (("implementation", "cpu"), ("implementation", "gpu"),
                                ("target", "cloudflare"), ("target", "loopback"))}
    return {
        **{k: v for k, v in paths.items() if v},
        "widestLocal": breakdown(rows, [widest(r, True) for r in rows]),
        "widestRemote": breakdown(rows, [widest(r, False) for r in rows]),
        "static": breakdown(rows, [0] * len(rows)),
        "firstLocal": breakdown(rows, [fixed(r, True) for r in rows]),
        "firstRemote": breakdown(rows, [fixed(r, False) for r in rows]),
        "observedAuto": breakdown(rows, ["auto" if "auto" in r else None for r in rows]),
        "oracle": breakdown(rows, [oracle(r) for r in rows]),
    }


def score(rows, predictor=None, *, adapt=False, predictions=None):
    choices, coverage, chosen, brier, calibration = [], [], [], [], []
    previous = None
    for pos, row in enumerate(rows):
        if previous != row["session"]:
            if predictor:
                predictor.reset()
            previous = row["session"]
        context = row["context"]
        if row["phase"] == "calibration":
            # Live calibration observes every scalar probe, including the initial cold pair.
            if adapt and not (row["condition"] == "warmup" and context["invocations"] > 1):
                for i, m in enumerate(aligned(row)):
                    predictor.observe(context, i, m)
            choices.append(None)
            continue
        estimates = predictor.predict(context) if predictions is None else predictions[pos]
        require(len(estimates) == len(context["options"]), "Incorrect prediction count")
        i = min(range(len(estimates)), key=lambda i: estimates[i]["ms"])
        choices.append(i)
        # Results may only enter the scorer and the chosen arm's update after this decision.
        outcomes = aligned(row)
        if ("probabilityFastest" in estimates[0] and len(estimates) > 1 and
                all(m["status"] == "ok" for m in outcomes)):
            winner = min(range(len(estimates)), key=lambda j: outcomes[j]["elapsedMs"])
            brier.append(math.fsum((p["probabilityFastest"] - (j == winner)) ** 2
                                   for j, p in enumerate(estimates)))
            calibration.append((estimates[i]["probabilityFastest"], i == winner))
        for j, (m, p) in enumerate(zip(outcomes, estimates, strict=True)):
            if m["status"] == "ok":
                upper = p["ms"] + p["uncertainty"]
                covered = p["ms"] ** 2 / upper <= m["elapsedMs"] <= upper
                coverage.append(covered)
                if j == i:
                    chosen.append(covered)
        if adapt:
            predictor.observe(context, i, outcomes[i])
    report = breakdown(rows, choices)
    result = dict(groups=report, coverageTrials=len(coverage), chosenCoverageTrials=len(chosen),
                  coverage80=sum(coverage) / len(coverage) if coverage else None,
                  chosenCoverage80=sum(chosen) / len(chosen) if chosen else None)
    if brier:
        buckets = defaultdict(list)
        for prob, correct in calibration:
            buckets[min(9, int(10 * prob))].append(prob - correct)
        result.update(brier=math.fsum(brier) / len(brier), confidenceTrials=len(brier),
                      calibrationError=math.fsum(abs(math.fsum(v)) for v in buckets.values()) / len(brier))
    return result


def frozen_predictions(rows, predictor):
    """Group immutable reads for a parameter sweep. Online replay must stay sequential."""
    predictions, pending, width = [], [], 0
    for row in rows:
        context = row["context"]
        count = len(context["options"])
        if len(pending) == 64 or (len(pending) + 1) * max(width, count) > 128:
            predictions.extend(predictor.predict_many(pending))
            pending, width = [], 0
        pending.append(context)
        width = max(width, count)
    if pending:
        predictions.extend(predictor.predict_many(pending))
    require(len(predictions) == len(rows), "Missing frozen predictions")
    return predictions


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", nargs="+", required=True)
    parser.add_argument("--models", nargs="*", default=[])
    parser.add_argument("--device", choices=("cpu", "cuda", "mps"), default="cpu")
    parser.add_argument("--frozen-only", action="store_true",
                        help="Batch checkpoint predictions and skip online adaptation")
    args = parser.parse_args()
    rows = load_traces(args.input)
    results = {"controls": controls(rows), "models": {}}
    if args.models:
        import torch

        from .torch_router import Predictor
        torch.set_num_threads(1)
        for path in args.models:
            name = Path(path).stem
            require(name not in results["models"], "Duplicate model name")
            if Path(path).suffix == ".json":
                from .compact import reference
                estimates = reference(json.loads(Path(path).read_text()), rows)
                results["models"][name] = {"frozen": score(rows, predictions=estimates)}
                continue
            p = Predictor(path, args.device)
            try:
                if args.frozen_only:
                    estimates = frozen_predictions(rows, p)
                    results["models"][name] = {"frozen": score(rows, predictions=estimates)}
                    continue
                results["models"][name] = {
                    mode: score(rows, p, adapt=adapt)
                    for mode, adapt in (("frozen", False), ("online", True))
                }
            finally:
                p.close()
    print(json.dumps(results, allow_nan=False))


if __name__ == "__main__":
    main()
