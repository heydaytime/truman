"""Offline tabular control for the paired study. Requires scikit-learn only for this command."""

import argparse
import json
import math
from pathlib import Path

import numpy as np
from sklearn import __version__ as sklearn_version
from sklearn.ensemble import HistGradientBoostingRegressor

from . import neural
from .replay import breakdown
from .torch_router import unpriced
from .traces import aligned, load_traces, require


def features(row, cold=False):
    context = row["context"]
    if cold:
        context = unpriced(context)
        if context is None:
            return []
    return [o.features for o in neural.encode(context)]


def labels(row):
    outcomes = aligned(row)
    require(all(m["status"] == "ok" for m in outcomes), "Tree control requires all-success fit and tune sets")
    return [math.log(min(neural.MAX_MS, max(m["elapsedMs"], neural.MIN_MS))) for m in outcomes]


def fit(rows):
    x, y, weights = [], [], []
    for row in rows:
        actual = labels(row)
        for cold in (False, True):
            for i, option in enumerate(features(row, cold)):
                x.append(option)
                y.append(actual[i] - option[3])
                weights.append(1 / len(actual))
    return np.asarray(x), np.asarray(y), np.asarray(weights)


def predict(model, rows):
    # Prediction uses only the pre-decision fields. Split flat candidate predictions back into jobs.
    x = np.asarray([f for row in rows for f in features(row)])
    center = x[:, 3] + model.predict(x)
    lengths = [len(r["context"]["options"]) for r in rows]
    return np.split(center, np.cumsum(lengths[:-1]))


def compare(training, validation):
    x, y, weights = fit(training)
    actual = [np.asarray(labels(r)) for r in validation]
    scores, models = {}, {}
    for leaves in (7, 31, 63):
        model = HistGradientBoostingRegressor(
            max_leaf_nodes=leaves, max_iter=225, learning_rate=0.06, l2_regularization=0.1,
            early_stopping=False, random_state=19,
        ).fit(x, y, sample_weight=weights)
        predictions = predict(model, validation)
        log_regret = np.mean([t[p.argmin()] - t.min() for p, t in zip(predictions, actual, strict=True)])
        error = np.abs(np.concatenate(predictions) - np.concatenate(actual)).mean()
        scores[leaves] = float(log_regret + 0.2 * error)
        models[leaves] = model
    winner = min(scores, key=scores.get)
    return models[winner], dict(validation=scores, leaves=winner, sklearn=sklearn_version)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=Path("eval/routing"))
    args = parser.parse_args()
    sessions = set()

    def read(name):
        rows = load_traces([args.data / f"{name}.jsonl.gz"])
        keys = {row["session"] for row in rows}
        require(sessions.isdisjoint(keys), "All experiment splits must be disjoint")
        sessions.update(keys)
        return rows

    model, report = compare(read("train"), read("val"))
    for split in ("test", "unseen", "stress", "cloud"):
        rows = read(split)
        choices = [int(t.argmin()) for t in predict(model, rows)]
        report[split] = breakdown(rows, choices)["all"]
    print(json.dumps(report, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
