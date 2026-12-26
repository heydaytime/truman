"""Can a network learn two unfamiliar algorithms from ordinary, single-choice calls?"""

import argparse
import json
import math
from collections import defaultdict
from pathlib import Path

from .replay import breakdown, controls, frozen_predictions
from .study import DATA
from .traces import identity, load_traces, require

MODES = ("shadow", "stalled", "explore", "practice", "balanced")


def sessions(mode):
    return load_traces([DATA / f"observed-{mode}.jsonl.gz"], live=mode != "test")


def line(samples):
    """Least squares with nonnegative intercept and slope, including both boundary solutions."""
    n = len(samples)
    x = math.fsum(x for x, _ in samples)
    y = math.fsum(y for _, y in samples)
    xx = math.fsum(x*x for x, _ in samples)
    xy = math.fsum(x*y for x, y in samples)
    slope = (n*xy - x*y) / (n*xx - x*x) if n*xx > x*x else 0
    if slope <= 0:
        return y / n, 0
    if slope*x >= y:
        return 0, xy / xx
    return (y - slope*x) / n, slope


def fitted_choices(history, contexts):
    samples = defaultdict(list)
    for r in history:
        c, m = r["context"], r["auto"]
        if m["status"] == "ok":
            samples[c["source"], identity(m)].append((c["workUnits"], m["elapsedMs"]))
    fits = {k: line(pairs) for k, pairs in samples.items()}
    choices = []
    for c in contexts:
        estimates = []
        for i, option in enumerate(c["options"]):
            key = c["source"], identity(option)
            if key in fits:
                intercept, slope = fits[key]
                estimates.append((intercept + c["workUnits"] * slope, i))
        require(estimates, "No supported choice for the fitted control")
        choices.append(min(estimates)[1])
    return choices


def metrics(rows, choices):
    score = breakdown(rows, choices)["all"]
    score["scans"] = sum(r["context"]["options"][i]["implementation"] == "scan"
                         for r, i in zip(rows, choices, strict=True))
    return score


def fixed(rows, method):
    choices = [next(i for i, o in enumerate(r["context"]["options"]) if o["implementation"] == method)
               for r in rows]
    return metrics(rows, choices)


def check(history, test):
    require({r["session"] for r in history}.isdisjoint(r["session"] for r in test),
            "Repeated observation session in holdout")
    require({r["context"]["workUnits"] for r in history}.isdisjoint(r["context"]["workUnits"] for r in test),
            "Training and test sizes must differ")


def study(out, device):
    import torch

    from .neural import RATES
    from .sweep import SEEDS
    from .torch_router import Predictor, train

    torch.set_num_threads(1)
    out.mkdir(parents=True, exist_ok=False)
    test = sessions("test")
    contexts = [r["context"] for r in test]
    result = {"controls": {**{m: fixed(test, m) for m in ("scan", "index")},
                           "oracle": controls(test)["oracle"]["all"]}}
    for mode in MODES:
        history = sessions(mode)
        check(history, test)
        group = {"line": metrics(test, fitted_choices(history, contexts)), "runs": {}}
        result[mode] = group
        for size, lr in RATES.items():
            for seed in SEEDS:
                # No paired training or validation labels, no early stopping or seed selection.
                label = f"{size}-{seed}"
                path = out / f"{mode}-{label}.npz"
                report = train([], path, observed=history, size=size, seed=seed, epochs=35,
                               lr=lr, batch_size=64, device=device)
                report["loss"] = report.pop("history")[-1]["loss"]
                predictor = Predictor(path, device)
                try:
                    predictions = frozen_predictions(test, predictor)
                finally:
                    predictor.close()
                choices = [min(range(len(p)), key=lambda i: p[i]["ms"]) for p in predictions]
                group["runs"][label] = {**report, **metrics(test, choices)}
                print(mode, label, group["runs"][label]["meanMs"], flush=True)
    (out / "personal.json").write_text(json.dumps(result, indent=2, allow_nan=False) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--device", choices=["cpu", "cuda", "mps"], required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    study(args.out, args.device)
