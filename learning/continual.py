"""Measure a sequence of network refits on saved decisions. Test rows never enter feedback."""

import argparse
import json
from collections import defaultdict
from pathlib import Path

import torch

from .neural import SIZES
from .personal import check, fitted_choices, metrics, sessions
from .replay import frozen_predictions
from .study import FLEET
from .sweep import SEEDS
from .torch_router import StreamingPredictor
from .traces import identity, require

EVERY, WINDOW = 48, 192
POINTS = range(EVERY, 241, EVERY)


def supported(group):
    """The same support check as greedy live ranking on the fault-free lookup history."""
    if group[0]["samples"] < 3:
        return 0
    return min((i for i, p in enumerate(group) if p["samples"] >= 3), key=lambda i: group[i]["ms"])


def evaluate(history, test, size, seed, device, epochs):
    choices = defaultdict(list)
    for source in FLEET:
        stream = StreamingPredictor(size, device, every=EVERY, window=WINDOW, epochs=epochs, seed=seed)
        train = [r for r in history if r["context"]["source"] == source]
        held = [r for r in test if r["context"]["source"] == source]
        try:
            for step, row in enumerate(train, 1):
                context = row["context"]
                selected = [identity(o) for o in context["options"]].index(identity(row["auto"]))
                stream.observe(context, selected, row["auto"])
                if step in POINTS:
                    require(stream.fits == step // EVERY, "Missing streaming fit")
                    # Frozen reads do not feed the test time back to the learner.
                    choices[step].extend(supported(p) for p in frozen_predictions(held, stream))
        finally:
            stream.close()
    return {str(step): metrics(test, choices[step]) for step in POINTS}


def run(out, device, epochs, tiny_only):
    torch.set_num_threads(1)
    out.mkdir(parents=True, exist_ok=False)
    test = sorted(sessions("test"), key=lambda r: FLEET.index(r["context"]["source"]))
    results = {"device": device, "every": EVERY, "window": WINDOW, "epochs": epochs}
    for mode in ("shadow", "stalled"):
        history = sessions(mode)
        check(history, test)
        result = {"line": {}, "runs": {}}
        results[mode] = result
        for step in POINTS:
            subset = [r for r in history if max(0, step - WINDOW) <= r["seq"] < step]
            curve = fitted_choices(subset, [r["context"] for r in test])
            result["line"][str(step)] = metrics(test, curve)
        # A one-method log has no supported competitor, regardless of model size.
        for size in SIZES if mode == "shadow" and not tiny_only else ("tiny",):
            for seed in SEEDS:
                label = f"{size}-{seed}"
                scores = evaluate(history, test, size, seed, device, epochs)
                result["runs"][label] = scores
                print(mode, label, [round(m["meanMs"], 3) for m in scores.values()], flush=True)
                (out / "continual.json").write_text(json.dumps(results, allow_nan=False, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--device", choices=("cpu", "cuda", "mps"), required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--epochs", type=int, default=25)
    parser.add_argument("--tiny-only", action="store_true")
    args = parser.parse_args()
    run(args.out, args.device, args.epochs, args.tiny_only)
