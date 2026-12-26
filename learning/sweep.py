"""Reproduce the router scaling experiment from training and validation sessions."""

import argparse
import json
import random
from pathlib import Path

import torch

from .neural import RATES
from .torch_router import train
from .traces import load_traces, require

SEEDS = (19, 37, 53)


def subset(rows, denominator):
    """Nested random subsets in original order, shared across model sizes and seeds."""
    require(denominator in (1, 2, 4), "Expected one, half or one quarter of the training set")
    indices = list(range(len(rows)))
    random.Random(673).shuffle(indices)
    keep = sorted(indices[:len(indices) // denominator])
    require(keep, "Insufficient training rows")
    return [rows[i] for i in keep]


def sweep(rows, validation, out, device, denominator, project_teachers=None):
    require({r["session"] for r in rows}.isdisjoint(r["session"] for r in validation),
            "Training and validation sessions must be disjoint")
    rows = subset(rows, denominator)
    if project_teachers is not None:
        require(denominator == 1, "Project distillation requires the full training set")
        teachers = [project_teachers / f"{size}-{seed}.npz" for size in RATES for seed in SEEDS]
        require(all(p.is_file() for p in teachers), "Missing teacher from the complete sweep")
    out.mkdir(parents=True, exist_ok=False)
    summaries = {}

    def fit(label, seed, size, lr, epochs, teachers=()):
        name = f"{label}-{seed}"
        path = out / (name + (".npz" if size in RATES else ".json"))
        info = train(rows, path, validation=validation, device=device, size=size, seed=seed,
                     epochs=epochs, batch_size=256, lr=lr, teachers=teachers)
        (out / f"{name}.log").write_text(json.dumps(info, allow_nan=False) + "\n")
        metrics = info.pop("history")[info["bestEpoch"] - 1]["validation"]
        summaries[name] = {**info, "validation": metrics}
        print(name, info["trainingRows"], info["parameters"], metrics["score"], flush=True)
        return path

    if project_teachers is None:
        teachers = [fit(size, seed, size, lr, 35) for size, lr in RATES.items() for seed in SEEDS]
    if denominator == 1:
        student = "project" if project_teachers is not None else "compact"
        for seed in SEEDS:
            fit("direct", seed, student, 0.003, 80)
            fit("pooled", seed, student, 0.003, 80, sorted(teachers))
    (out / "training.json").write_text(json.dumps(summaries, indent=2, allow_nan=False) + "\n")
    return summaries


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--train", required=True, nargs="+")
    parser.add_argument("--validation", required=True, nargs="+")
    parser.add_argument("--out", type=Path, required=True, help="New directory for checkpoints and metrics")
    parser.add_argument("--device", choices=("cpu", "cuda", "mps"), required=True)
    parser.add_argument("--denominator", type=int, choices=(1, 2, 4), default=1,
                        help="Use the first 1/N of a fixed shuffle of paired training rows")
    parser.add_argument("--project-teachers", type=Path,
                        help="Fit only project students using a previous full sweep on these sessions")
    args = parser.parse_args()
    torch.set_num_threads(1)
    sweep(load_traces(args.train), load_traces(args.validation), args.out, args.device, args.denominator,
          args.project_teachers)


if __name__ == "__main__":
    main()
