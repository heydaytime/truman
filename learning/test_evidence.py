"""Keep the published decision evidence complete, disjoint and free of request bodies."""

import hashlib
import math
import unittest
from collections import Counter

from . import personal
from .study import DATA, FLEET, STUDIES, live, read, winners
from .traces import load_traces

# Session count, trial rows, calibration rows and paired trial measurements.
SPLITS = {
    "train": (28, 5184, 1224, 10368), "val": (16, 1440, 644, 2880),
    "test": (16, 2080, 644, 4160), "unseen": (12, 1152, 676, 2304),
    "wtrain": (4, 1152, 4, 11136), "wval": (4, 384, 4, 3712), "wtest": (4, 288, 4, 2880),
    "clips": (4, 384, 96, 768), "cloud": (1, 48, 18, 144),
    "stress": (4, 384, 288, 720), "shift": (4, 960, 480, 1800),
}

GPU_CHECKPOINTS = {
    "tiny": "685a5fed74b4bed64259086c12e901dbc185b50492733e9f902a63d3ed8ea356",
    "xl": "34042a5f3e2e98b8f3a81669eaac53606cc7daf1f325ab2fb9ea39b659ad09e0",
    "tiny2": "6bf925eefeae3682ea45df72211f5763168656c28830d6b0acf4574121952b25",
    "xl2": "8bc0925b04e91b5f7195aeda24d6db6ae67858b1dbe4f0073a7af2d7ebf4f6dc",
}


class EvidenceTest(unittest.TestCase):
    def test_observations_never_reveal_the_alternative(self):
        totals = read("observed-counts")
        test = personal.sessions("test")
        self.assertEqual(len(test), 480)
        self.assertEqual({len(r["measurements"]) for r in test}, {2})
        unique = {r["session"] for r in test}
        self.assertEqual(len(unique), 4)
        for r in test:
            self.assertFalse(any(o["measured"] for o in r["context"]["options"]))
            self.assertTrue(all(m["status"] == "ok" and m["sentBytes"] == 0 for m in r["measurements"]))
        report = read("personal")
        histories = []
        for mode in personal.MODES:
            rows = personal.sessions(mode)
            personal.check(rows, test)
            sessions = {r["session"] for r in rows}
            self.assertEqual(len(sessions), 4)
            self.assertTrue(sessions.isdisjoint(unique))
            unique.update(sessions)
            self.assertEqual(len(rows), 960)
            histories.append([(c["source"], c["workUnits"], c["bytes"]) for c in
                              (r["context"] for r in rows)])
            choices = Counter()
            coverage = Counter()
            for r in rows:
                c, m = r["context"], r["auto"]
                self.assertEqual(set(r), {"session", "seq", "schema", "phase", "condition", "context",
                                          "sessionRows", "measurements", "auto"})
                self.assertEqual(set(c), {"operation", "version", "source", "invocations", "bytes",
                                          "largestInputBytes", "workUnits", "options"})
                self.assertEqual(r["measurements"], [])
                self.assertEqual({o["implementation"] for o in c["options"]}, {"scan", "index"})
                self.assertEqual((r["phase"], m["status"], m["sentBytes"]), ("trial", "ok", 0))
                choices[c["source"], m["implementation"]] += 1
                coverage[c["source"], c["workUnits"], m["implementation"]] += 1
                if mode == "shadow":
                    self.assertEqual(m["implementation"], c["options"][0]["implementation"])
            if mode == "shadow":
                self.assertEqual(len(coverage), 4 * 10 * 2)
                self.assertGreaterEqual(min(coverage.values()), 6)
            for host, info in totals[mode].items():
                for method in ("scan", "index"):
                    self.assertEqual(choices[host, method], info["counts"][method])
                self.assertEqual(sum(info["counts"].values()), 240)
                if mode == "balanced":
                    self.assertEqual(info["counts"]["index"], 120)
                if mode == "stalled":
                    self.assertEqual(info["counts"]["index"], 240)
                if mode == "explore":
                    self.assertTrue(0 < info["counts"]["scan"] < 240)
            result = report[mode]
            fitted = personal.fitted_choices(rows, [r["context"] for r in test])
            self.assertEqual(result["line"], personal.metrics(test, fitted))
            self.assertEqual(set(result["runs"]), {f"{size}-{seed}" for size in ("tiny", "small", "large", "xl")
                                                  for seed in (19, 37, 53)})
            for run in result["runs"].values():
                self.assertEqual((run["observedRows"], run["trainingRows"], run["validationRows"]),
                                 (960, 960, 0))
                self.assertEqual((run["bestEpoch"], run["trials"], run["failed"]), (35, 480, 0))
        self.assertTrue(all(sequence == histories[0] for sequence in histories))

    def test_fitted_baseline_respects_nonnegative_costs(self):
        self.assertEqual(personal.line([(1, 4), (3, 8)]), (2, 2))
        self.assertEqual(personal.line([(1, 8), (3, 4)]), (6, 0))
        self.assertEqual(personal.line([(1, 2), (3, 8)]), (0, 2.6))
        self.assertEqual(personal.line([(8, 7)]), (7, 0))

    def test_rolling_window_control_and_single_route_history(self):
        test = sorted(personal.sessions("test"), key=lambda r: FLEET.index(r["context"]["source"]))
        points = {str(i) for i in range(48, 241, 48)}
        self.assertTrue(all(r["context"]["options"][0]["implementation"] == "index" for r in test))
        default = personal.fixed(test, "index")
        for mode in ("shadow", "stalled"):
            history = personal.sessions(mode)
            for source in FLEET:
                self.assertEqual([r["seq"] for r in history if r["context"]["source"] == source],
                                 list(range(240)))
            for name, epochs in (("continual", 25), ("longer", 200)):
                study = read(name)
                self.assertEqual((study["device"], study["epochs"], study["every"], study["window"]),
                                 ("cuda", epochs, 48, 192))
                group = study[mode]
                sizes = ("tiny", "small", "large", "xl") if mode == "shadow" and epochs == 25 else ("tiny",)
                self.assertEqual(set(group["runs"]), {f"{s}-{seed}" for s in sizes for seed in (19, 37, 53)})
                self.assertEqual(set(group["line"]), points)
                for k, result in group["line"].items():
                    step = int(k)
                    window = [r for r in history if max(0, step - 192) <= r["seq"] < step]
                    fitted = personal.fitted_choices(window, [r["context"] for r in test])
                    self.assertEqual(result, personal.metrics(test, fitted))
                for scores in group["runs"].values():
                    self.assertEqual(set(scores), points)
                    for metrics in scores.values():
                        self.assertEqual((metrics["trials"], metrics["failed"], metrics["sentBytes"]), (480, 0, 0))
                        if mode == "stalled":
                            self.assertEqual(metrics, default)

    def test_complete_sessions_and_holdouts(self):
        seen, shapes = set(), {}
        for split, counts in SPLITS.items():
            rows = load_traces([DATA / f"{split}.jsonl.gz"])
            sessions = {r["session"] for r in rows}
            self.assertTrue(seen.isdisjoint(sessions))
            seen.update(sessions)
            trials = [r for r in rows if r["phase"] == "trial"]
            self.assertEqual((len(sessions), len(trials), len(rows) - len(trials),
                              sum(len(r["measurements"]) for r in trials)), counts, split)
            shapes[split] = {(c["source"], c["operation"], c["invocations"], c["workUnits"])
                             for r in trials for c in [r["context"]]}
            for r in rows:
                self.assertLessEqual(set(r), {"session", "schema", "seq", "sessionRows", "condition",
                                              "phase", "measurements", "context", "auto"})
                c = r["context"]
                self.assertEqual(set(c), {"operation", "version", "source", "invocations", "bytes",
                                          "largestInputBytes", "workUnits", "options"})
                for o in c["options"]:
                    self.assertFalse(o["measured"] or o["rejected"] or o["resources"].get("capabilities"))
                    self.assertLessEqual(set(o), {"implementation", "target", "parallelism", "resources",
                                                  "local", "estimatedMs", "estimatedCostMicros", "measured",
                                                  "reason", "rejected", "machine"})
                    for key in ("resources", "machine"):
                        self.assertTrue(all(k in {"implementation", "target", "capabilities"} or
                                            type(v) in (int, float, bool) and math.isfinite(v)
                                            for k, v in o.get(key, {}).items()))
                for m in r["measurements"] + ([r["auto"]] if "auto" in r else []):
                    self.assertEqual(set(m), {"implementation", "target", "parallelism",
                                              "elapsedMs", "status", "sentBytes"})
                if split not in ("stress", "shift"):
                    self.assertTrue(all(m["status"] == "ok" for m in r["measurements"]))
                if split.startswith("w"):
                    for local in (True, False):
                        lanes = [o["parallelism"] for o in c["options"] if o["local"] == local]
                        self.assertEqual(sorted(lanes), list(range(1, min(c["invocations"], 4 if local else 8)+1)))
        training = shapes["train"] | shapes["wtrain"]
        for split in ("unseen", "wtest", "clips"):
            self.assertTrue(training.isdisjoint(shapes[split]), split)

    def test_live_campaigns(self):
        seen = set()
        checksums = {name: hashlib.sha256((DATA / f"{name}.json").read_bytes()).hexdigest()
                     for name in ("distilled", "width", "lookup", "project", "taught")}
        cpu = {"generic": hashlib.sha256((DATA / "tiny.npz").read_bytes()).hexdigest(),
               "personal": hashlib.sha256((DATA / "personal.npz").read_bytes()).hexdigest()}
        self.assertEqual(cpu["personal"], read("personal-cpu")["checkpointSha256"])
        self.assertEqual(checksums["lookup"], read("lookup-cpu")["checkpointSha256"])
        for name, protocol in STUDIES.items():
            rows = live(name)
            report = protocol.run(rows, resamples=100)
            for r in rows:
                self.assertNotIn(r["session"], seen)
                seen.add(r["session"])
                self.assertEqual(r["violations"] + r["wrong"], 0)
                if name != "faults":
                    self.assertEqual(r["failures"] + r["timeouts"], 0)
                if name in ("original", "unseen", "batch", "gpu"):
                    self.assertNotIn("configuration", r)
                else:
                    config = r["configuration"]
                    if config["kind"] == "compact":
                        wide = r["policy"] in ("wide", "update", "tuned", "reuse", "updateNoCooldown", "widthLocal")
                        self.assertEqual(config["checkpointSha256"], checksums["width" if wide else "distilled"])
                    if config["kind"] == "project":
                        key = "lookup" if r["policy"].startswith("lookup") else (
                            "taught" if r["policy"] == "taught" else "project")
                        self.assertEqual(config["checkpointSha256"], checksums[key])
                        self.assertEqual(config["device"], "js")
                        self.assertEqual(config["rankWidths"], name == "project")
                        self.assertEqual(config["personalized"], r["policy"].endswith(("Local", "Update")))
                        self.assertEqual(config["calibration"], "local" if r["policy"] == "projectLocal" else "none")
                    if config["kind"] == "stream":
                        key, stream = r["policy"], config["stream"]
                        self.assertEqual(config["device"], "cuda" if name in ("streamGpu", "sustained") else "cpu")
                        self.assertEqual(config["calibration"], "fixtures" if key == "refitPractice" else "none")
                        self.assertEqual(stream["size"], "xl" if "XL" in key else "tiny")
                        self.assertEqual(stream["epochs"], 200 if key.endswith("More") else 25)
                        self.assertEqual(stream.get("background", False), key.startswith("overlap"))
                        self.assertEqual((stream["window"], stream["every"], stream["seed"]), (192, 48, 19))
                        stats = r["training"]
                        self.assertEqual(stats["fits"] + stats.get("coalesced", 0), r["verified"] // 48)
                        self.assertEqual(stats["lastWindow"], 192)
                        self.assertGreater(stats["ms"], 0)
                        self.assertLessEqual(r["overrides"], r["comparableCalls"])
                        self.assertLessEqual(r["comparableCalls"], r["trainedCalls"])
                        self.assertLessEqual(r["trainedCalls"], r["verified"] - 48)
                        if name == "sustained":
                            self.assertEqual("firstComparable" in r, r["comparableCalls"] > 0)
                    if config["kind"] == "neural":
                        gpu = name in ("resident", "wideGpu")
                        self.assertEqual(config["checkpointSha256"], (GPU_CHECKPOINTS if gpu else cpu)[r["policy"]])
                        self.assertEqual(config["device"], "cuda" if gpu else "cpu")
                        self.assertEqual(config["calibration"], "none")
                        self.assertTrue(config["personalized"])
                        self.assertEqual(config["rankWidths"], gpu)
                    if name in ("wide", "generalization", "wideGpu"):
                        self.assertEqual(config["unseen"], name != "wide")
                        self.assertEqual("reuse" in config, r["policy"] in ("reuse", "firstReuse"))
                        if r["policy"] in ("joint", "wide", "update", "tuned", "reuse", "firstReuse"):
                            self.assertTrue(config["rankWidths"])
                            self.assertEqual(config["personalized"], r["policy"] != "wide")
                            self.assertEqual(config["calibration"], "fixtures" if r["policy"] == "tuned" else "none")
                    if name in ("priming", "project"):
                        self.assertTrue(config["unseen"])
                        prime = r["policy"] in ("primed", "firstLocal", "widthLocal", "projectLocal")
                        self.assertEqual(config["calibration"] == "local", prime)
                        if prime:
                            self.assertEqual(r["calibrationCalls"], 5 if r["suite"] == "lab" else 1)
                            self.assertEqual(r["calibrationSentBytes"], 0)
                            if config["kind"] == "compact":
                                self.assertTrue(config["rankWidths"] and config["personalized"])
                    self.assertEqual(config["calibration"] == "none", r["calibrationCalls"] == 0)
            if name == "catalog":
                self.assertGreater(report["policies"]["explore"]["explored"], 0)
                for row in rows:
                    self.assertEqual(row["sentBytes"], 0)
                    self.assertEqual(len(row["lookups"]), 6)
                    self.assertEqual({sum(item.values()) for item in row["lookups"].values()}, {20})
            repeats = {"personalLive": 80, "lookup": 80, "stream": 30, "background": 128, "streamGpu": 128,
                       "sustained": 512}
            if name in repeats:
                self.assertEqual(report["trialsPerPolicy"], repeats[name] * 10 * protocol.blocks)
                for row in rows:
                    self.assertTrue(row["configuration"]["unseen"])
                    self.assertEqual(row["sentBytes"], 0)
                    self.assertEqual(len(row["lookups"]), 10)
                    self.assertEqual({sum(item.values()) for item in row["lookups"].values()}, {repeats[name]})
            if name == "faults":
                for row in rows:
                    self.assertEqual(row["conditions"]["recovery"]["verified"], 12)
                    self.assertEqual(row["conditions"]["outage"]["remoteAttempts"], 0)
                    if row["configuration"]["kind"] == "compact":
                        self.assertEqual(row["configuration"]["cooldownMs"],
                                         0 if row["policy"].endswith("NoCooldown") else 30_000)
                for prefix in ("update", "joint"):
                    configs = {r["policy"]: r["configuration"] for r in rows}
                    self.assertEqual(configs[prefix] | {"cooldownMs": 0}, configs[prefix + "NoCooldown"])

    def test_calibration_and_replay_denominators(self):
        for split, report in read("intervals").items():
            self.assertEqual(sum(report[k] for k in ("successes", "single", "failures")), SPLITS[split][1])
            for k in ("fixed", "adjusted"):
                self.assertTrue(0 <= report[k]["coverage"] <= 1)
                self.assertGreater(report[k]["meanIntervalScore"], 0)
        replay = read("replay")
        for name in ("test", "unseen", "stress", "cloud"):
            trials = SPLITS[name][1]
            for modes in replay[name]["models"].values():
                for report in modes.values():
                    all_jobs = report["groups"]["all"]
                    self.assertEqual(all_jobs["trials"], trials)
                    self.assertEqual(report["chosenCoverageTrials"] + all_jobs["failed"], trials)
        self.assertEqual(replay["cloud"]["controls"]["cloudflare"]["trials"], 48)
        self.assertEqual(replay["test"]["controls"]["gpu"]["trials"], 672)

    def test_calibration_and_training_are_not_evaluation(self):
        experiments = read("scaling") | {"6408": read("training")}
        self.assertEqual(set(experiments), {"1602", "3204", "6408"})
        for n, runs in experiments.items():
            seeds = Counter(r["seed"] for r in runs.values() if r["size"] != "compact")
            self.assertEqual(seeds, {19: 4, 37: 4, 53: 4})
            for result in runs.values():
                self.assertEqual(result["trainingRows"], int(n))
                self.assertEqual(result["validationRows"], 2084)
                self.assertTrue(math.isfinite(result["validation"]["score"]))

    def test_all_seeds_score_the_same_workloads(self):
        by_count = read("scaling-replay")
        self.assertEqual(set(by_count), {"1602", "3204", "6408", "7564"})
        for splits in by_count.values():
            self.assertEqual(set(splits), {"test", "unseen"})
            for split, runs in splits.items():
                self.assertEqual(set(runs), {f"{size}-{seed}" for size in ("tiny", "small", "large", "xl")
                                             for seed in (19, 37, 53)})
                for metrics in runs.values():
                    self.assertEqual(metrics["trials"], SPLITS[split][1])
                    self.assertEqual(metrics["failed"], 0)
                    self.assertTrue(0 <= metrics["within5pct"] <= 1)
                    self.assertTrue(0 < metrics["meanRegretMs"] < metrics["meanMs"])

    def test_width_replay_selection(self):
        runs = read("width-training")
        self.assertEqual(len(runs), 18)
        for result in runs.values():
            self.assertEqual(result["trainingRows"], 7564)
            self.assertEqual(result["validationRows"], 2472)
        report = read("width-replay")
        selected = winners(runs)
        self.assertEqual(report["selected"], selected)
        for split in ("test", "unseen", "wtest"):
            models = report[split]["models"]
            self.assertEqual(set(models), set(selected.values()) | {"pooled-53-v1"})
            for modes in models.values():
                for evaluation in modes.values():
                    self.assertEqual(evaluation["groups"]["all"]["trials"], SPLITS[split][1])
                    self.assertEqual(evaluation["chosenCoverageTrials"], SPLITS[split][1])
                    self.assertEqual(evaluation["coverageTrials"], SPLITS[split][3])

    def test_native_scores_include_verified_pins_and_chosen_paths(self):
        rows = load_traces([DATA / "native.jsonl.gz"])
        by_session = {}
        for row in rows:
            if row["phase"] == "trial":
                by_session.setdefault(row["session"], []).append(row)
        summaries = read("native-sessions")
        self.assertEqual(set(by_session), {s["session"] for s in summaries})
        self.assertEqual(len(summaries), 80)
        workloads = {}
        for summary in summaries:
            self.assertIs(summary["verified"], True)
            trials = by_session.pop(summary["session"])
            self.assertEqual(len(trials), 48)
            tag = (summary["source"], summary["cpuSlotLimit"], summary["seed"])
            jobs = [(r["condition"], r["context"]["workUnits"], r["context"]["bytes"]) for r in trials]
            policies = workloads.setdefault(tag, {})
            live_run = summary["live"]
            policies[live_run["policy"]] = jobs
            for r in trials:
                self.assertEqual({m["implementation"] for m in r["measurements"]}, {"cpu", "gpu"})
                self.assertTrue(all(m["status"] == "ok" for m in [r["auto"], *r["measurements"]]))
            self.assertAlmostEqual(math.fsum(r["auto"]["elapsedMs"] for r in trials), live_run["selectedMs"])
            self.assertEqual(Counter(t["auto"]["implementation"] for t in trials),
                             Counter({k: live_run[k] for k in ("cpu", "gpu") if live_run[k]}))
        self.assertEqual(len(workloads), 20)
        for policies in workloads.values():
            self.assertEqual(set(policies), {"cpu", "gpu", "auto", "compact"})
            self.assertTrue(all(jobs == policies["cpu"] for jobs in policies.values()))

    def test_isolated_scoring_cost(self):
        runs = read("scoring")
        self.assertEqual(set(runs), {"distilled", "tiny-19", "small-53", "large-19", "xl-19"})
        for model, modes in runs.items():
            self.assertEqual(set(modes), {"js"} if model == "distilled" else {"cuda", "cpu1", "cpu6"})
            for mode, data in modes.items():
                self.assertEqual([r["concurrency"] for r in data], [1, 8, 64])
                for r in data:
                    self.assertEqual(r["device"], "cpu" if mode.startswith("cpu") else mode)
                    if mode != "js":
                        self.assertEqual(r["cpuThreads"], 6 if mode == "cpu6" else 1)
                    self.assertEqual(r["n"], 6240)
                    self.assertAlmostEqual(r["requestsPerSecond"], 6240000 / r["totalMs"])
                    self.assertTrue(0 < r["p50Ms"] <= r["p95Ms"] <= r["p99Ms"])
