"""Paired benchmarking tests. All times are synthetic milliseconds."""

import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from .audit import audit


def row(block, policy, total, trials=None):
    trials = trials if trials is not None else [total]
    return {
        "block": str(block), "session": f"{block}-{policy}", "policy": policy,
        "configuration": {"kind": policy},
        "source": "desk", "suite": "mixed", "setupMs": 0, "calibrationMs": 0,
        "totalMs": total, "trialMs": trials,
        "seed": block, "workload": hashlib.sha256(str(block).encode()).hexdigest(),
        "verified": len(trials), "lanes": {"device-1": len(trials)},
        "calibrationCalls": 0, "calibrationSentBytes": 0, "estimatedCostMicros": 0,
        "failures": 0, "timeouts": 0, "wrong": 0, "violations": 0, "sentBytes": 0,
    }


def paired(n=5):
    return [r for i in range(n) for r in (row(i, "base", 100), row(i, "new", 90))]


def compare(rows):
    return audit(rows, ["base"], expected_blocks=len(rows) // 2, resamples=500)["comparisons"]["new"]


class AuditTest(unittest.TestCase):
    def test_stream_accounting_reconciles_the_replay_window_and_number_of_fits(self):
        rows = paired()
        for r in rows[1::2]:
            r["configuration"] = dict(kind="stream", device="cpu",
                                      stream=dict(size="tiny", every=1, window=8, seed=19, epochs=5))
            r["training"] = dict(fits=1, lastWindow=1, ms=10)
        report = audit(rows, ["base"], expected_blocks=5, resamples=100)
        self.assertEqual(report["policies"]["new"]["trainingMs"], 50)
        self.assertEqual(report["policies"]["new"]["fits"], 5)
        self.assertFalse(report["comparisons"]["new"]["passesGate"])
        for key, value in (("fits", 3), ("lastWindow", 8), ("ms", 1000)):
            old = rows[1]["training"][key]
            rows[1]["training"][key] = value
            with self.assertRaisesRegex(ValueError, "Inconsistent streaming"):
                compare(rows)
            rows[1]["training"][key] = old

    def test_streaming_needs_evidence_it_changed_a_real_decision(self):
        rows = paired()
        for r in rows[1::2]:
            r["configuration"] = dict(kind="stream", device="cpu",
                                      stream=dict(size="tiny", every=6, window=12, seed=19, epochs=5))
            r.update(verified=7, calibrationCalls=6, calibrationMs=6, trialMs=[84],
                     training=dict(fits=1, lastWindow=6, ms=3), rankedCalls=1, modelMs=1,
                     trainedCalls=1, comparableCalls=0, overrides=0)
        self.assertFalse(compare(rows)["passesGate"])
        for r in rows[1::2]:
            r["comparableCalls"] = 1
        self.assertFalse(compare(rows)["passesGate"])
        for r in rows[1::2]:
            r["overrides"] = 1
            r["firstComparable"] = 1
        self.assertTrue(compare(rows)["passesGate"])
        rows[1]["firstComparable"] = 2
        with self.assertRaisesRegex(ValueError, "first comparison"):
            compare(rows)
        rows[1]["firstComparable"] = 1
        for key, val in (("overrides", 2), ("trainedCalls", True), ("comparableCalls", 0)):
            rows[1][key] = val
            with self.assertRaisesRegex(ValueError, "supported calls"):
                compare(rows)
            rows[1][key] = 1

    def test_failed_unlabelled_warmup_does_not_erase_a_label(self):
        rows = paired()
        for r in rows:
            r["suite"] = "batch"
        for r in rows[1::2]:
            r["configuration"] = dict(kind="stream", device="cpu", calibration="fit",
                                      stream=dict(size="tiny", every=6, window=12, seed=19, epochs=5))
            r.update(verified=7, calibrationCalls=7, calibrationMs=7, trialMs=[83], timeouts=1,
                     training=dict(fits=1, lastWindow=6, ms=3), verifiedWarmups=1)
        self.assertFalse(compare(rows)["passesGate"])
        del rows[1]["verifiedWarmups"]
        with self.assertRaisesRegex(ValueError, "warmup count"):
            compare(rows)

    def test_reuse_counts_cannot_exceed_eligible_decisions(self):
        rows = paired()
        for r in rows[1::2]:
            r["configuration"]["reuse"] = dict(windowMs=1000, maxPenaltyMs=3)
            r.update(coldRankings=1, startedForReuse=1, rankedCalls=1, modelMs=1)
        self.assertTrue(compare(rows)["passesGate"])
        rows[1]["coldRankings"] = 0
        with self.assertRaisesRegex(ValueError, "Invalid reuse"):
            compare(rows)

    def test_paired_threshold_includes_setup_and_calibration_once(self):
        rows = paired()
        for r in rows[1::2]:
            r.update(trialMs=[60], setupMs=10, calibrationMs=20, calibrationCalls=2,
                     verified=3, sentBytes=128, calibrationSentBytes=80)
        result = audit(rows, ["base"], seed=9, expected_blocks=5)
        new = result["policies"]["new"]
        self.assertEqual(new["wallMsPerTrial"], 90)
        self.assertEqual(new["p95Ms"], 60)
        self.assertEqual(new["setupMs"], 50)
        self.assertEqual(new["calibrationMs"], 100)
        self.assertEqual((new["verified"], new["calibrationCalls"], new["calibrationSentBytes"]),
                         (15, 10, 400))
        self.assertEqual(result["comparisons"]["new"], {
            "gain": 0.1, "gainCI95": [0.1, 0.1], "sentBytesDelta": 640,
            "gainVsSegmentWinners": 0.1, "gainVsSegmentWinnersCI95": [0.1, 0.1],
            "p95DeltaMs": -40, "passesGate": True, "reasons": [],
        })
        for r in rows[1::2]:
            r.update(totalMs=101, setupMs=21)
        self.assertFalse(compare(rows)["passesGate"])

    def test_switching_simple_policy_per_machine_beats_a_pooled_winner(self):
        rows = []
        for i in range(10):
            a, b = (30, 100) if i < 5 else (100, 30)
            for r in (row(i, "A", a), row(i, "B", b), dict(row(i, "new", 50, [30]), setupMs=20)):
                r["source"] = "desk" if i < 5 else "pi"
                rows.append(r)
        result = audit(rows, ["A", "B"], expected_blocks=10, resamples=100)["comparisons"]["new"]
        self.assertGreater(result["gainCI95"][0], 0.20)
        self.assertAlmostEqual(result["gainVsSegmentWinnersCI95"][1], -2/3)
        self.assertFalse(result["passesGate"])
        self.assertEqual(len(result["reasons"]), 1)

    def test_different_checkpoints_cannot_share_one_label(self):
        rows = paired()
        for r in rows[1::2]:
            r["configuration"] = {"kind": "neural", "checkpointSha256": "a"*64}
        rows[1]["configuration"]["checkpointSha256"] = "b"*64
        with self.assertRaisesRegex(ValueError, "Mixed configurations"):
            compare(rows)
        rows[1].pop("configuration")
        with self.assertRaisesRegex(ValueError, "Mixed configurations"):
            compare(rows)
        for r in rows:
            r.pop("configuration", None)
        self.assertFalse(compare(rows)["passesGate"])

    def test_best_comparator_reselected_in_each_bootstrap_draw(self):
        rows = []
        for i in range(6):
            # A fixed comparator can appear slower than the candidate in a one-sided draw.
            rows.extend((row(i, "A", 10 if i < 3 else 30), row(i, "B", 30 if i < 3 else 10),
                         row(i, "new", 19), row(i, "second", 22)))
        result = audit(rows, ["A", "B"], seed=42, resamples=2000)
        self.assertEqual(result, audit(reversed(rows), ["B", "A"], seed=42, resamples=2000))
        self.assertEqual(result["bestComparator"], "A")
        self.assertEqual(result["comparisons"]["new"]["gain"], 0.05)
        low, high = result["comparisons"]["new"]["gainCI95"]
        self.assertLess(low, 0)
        self.assertEqual(high, 0.05)
        self.assertLess(result["comparisons"]["second"]["gainCI95"][1], 0)

    def test_variable_block_sizes_pool_jobs_and_retain_blocks(self):
        rows = []
        for i in range(5):
            n = 100 if i else 1
            rows.extend((row(i, "base", 10 * n, [10] * n),
                         row(i, "new", 7 * n if i else 200, [7 if i else 200] * n)))
        result = audit(rows, ["base"], resamples=2000)
        self.assertEqual(result["trialsPerPolicy"], 401)
        self.assertEqual(result["policies"]["new"]["p95Ms"], 7)
        comparison = result["comparisons"]["new"]
        self.assertAlmostEqual(comparison["gain"], 1 - 3000 / 4010)
        self.assertLess(comparison["gainCI95"][0], 0.10)
        self.assertFalse(comparison["passesGate"])

    def test_minimum_blocks_and_zero_errors(self):
        self.assertFalse(compare(paired(4))["passesGate"])
        for field in ("failures", "timeouts", "wrong", "violations"):
            for i in (0, 1):
                with self.subTest(field=field, i=i):
                    rows = paired()
                    rows[i][field] = 1
                    if field in ("failures", "timeouts"):
                        rows[i].update(verified=0, lanes={})
                    self.assertFalse(compare(rows)["passesGate"])

    def test_empirical_tail_at_and_above_guardrail(self):
        rows = paired()
        for r in rows:
            r.update(verified=20, lanes={"desk-1": 20})
        for r in rows[::2]:
            r.update(totalMs=2000, trialMs=[100] * 20)
        for r in rows[1::2]:
            r.update(totalMs=1650, trialMs=[80] * 18 + [105, 105])
        self.assertTrue(compare(rows)["passesGate"])
        for r in rows[1::2]:
            r.update(totalMs=1652, trialMs=[80] * 18 + [106, 106])
        self.assertFalse(compare(rows)["passesGate"])

    def test_full_grid_reuses_workloads_across_machines_and_balances_each_suite(self):
        rows = []
        for machine in ("linux", "studio"):
            for suite in ("batch", "single"):
                for r in paired():
                    r.update(source=machine, suite=suite, block=machine + suite + r["block"],
                             session=machine + suite + r["session"])
                    rows.append(r)
        result = audit(rows, ["base"], expected_blocks=20, expected_sources=["linux", "studio"],
                       expected_suites=["single", "batch"], resamples=100)
        self.assertTrue(result["comparisons"]["new"]["passesGate"])
        self.assertEqual(len(result["segments"]), 4)
        with self.assertRaisesRegex(ValueError, "grid"):
            audit(rows[10:], ["base"], expected_blocks=15, expected_sources=["linux", "studio"],
                  expected_suites=["single", "batch"])

    def test_incomplete_holdouts_and_relabelled_blocks_cannot_pass(self):
        rows = paired()
        exploratory = audit(rows, ["base"], resamples=100)
        self.assertFalse(exploratory["comparisons"]["new"]["passesGate"])
        self.assertIn("No expected block count declared", exploratory["comparisons"]["new"]["reasons"])
        for count in (4, 6, 0, 5.0, True):
            with self.assertRaises(ValueError):
                audit(rows, ["base"], expected_blocks=count)
        for key in ("seed", "workload"):
            invalid = paired()
            for r in invalid[-2:]:
                r[key] = invalid[0][key]
            with self.assertRaisesRegex(ValueError, f"Repeated {key}"):
                compare(invalid)

    def test_segment_p95_prevents_pooled_tail_from_hiding_a_regression(self):
        rows = []
        # The aggregate comparator is A. On the small machine B is fastest.
        for i in range(10):
            for policy, big, small in (("A", 100, 20), ("B", 200, 10), ("new", 50, 11)):
                r = row(i, policy, big if i < 5 else small)
                r["source"] = "desktop" if i < 5 else "pi"
                rows.append(r)
        result = audit(rows, ["A", "B"], expected_blocks=10, expected_sources=["pi", "desktop"],
                       expected_suites=["mixed"], resamples=500)
        comparison = result["comparisons"]["new"]
        self.assertEqual(result["bestComparator"], "A")
        self.assertLess(comparison["p95DeltaMs"], 0)
        self.assertGreater(comparison["gainCI95"][0], 0.1)
        self.assertFalse(comparison["passesGate"])
        self.assertEqual(comparison["reasons"], ["Observed p95 exceeds B by more than 5% for pi/mixed"])
        self.assertEqual([s["bestComparator"] for s in result["segments"]], ["A", "B"])
        for sources, suites in ((["pi"], ["mixed"]), (["pi", "desktop"], ["mixed", "batch"])):
            with self.assertRaisesRegex(ValueError, "grid"):
                audit(rows, ["A", "B"], expected_blocks=10,
                      expected_sources=sources, expected_suites=suites)
        sparse = rows[:-3]
        with self.assertRaisesRegex(ValueError, "Unequal block"):
            audit(sparse, ["A", "B"], expected_blocks=9, expected_suites=["mixed"])
        reasons = audit(sparse, ["A", "B"], expected_blocks=9, resamples=200)["comparisons"]["new"]["reasons"]
        self.assertIn("Fewer than five paired blocks for pi/mixed", reasons)

    def test_verification_and_lane_counts_cover_every_attempt(self):
        for change in (
            dict(verified=0), dict(verified=2), dict(verified=True), dict(calibrationCalls=-1),
            dict(calibrationCalls=1), dict(calibrationSentBytes=1, sentBytes=1),
            dict(calibrationMs=1, calibrationCalls=1, verified=2, calibrationSentBytes=5,
                 sentBytes=4, totalMs=120),
            dict(lanes={}), dict(lanes={"device-0": 1}), dict(lanes={"device-257": 1}),
            dict(lanes={"device-8": True}), dict(lanes={"device-1": 2}),
            dict(machineCalibrationMs=2), dict(estimatedCostMicros=float("nan")),
            dict(modelMs=12), dict(rankedCalls=0, modelMs=11), dict(rankedCalls=2, modelMs=1),
            dict(rankedCalls=1, modelMs=1, explored=1),
            dict(configuration={"kind": "neural"}), dict(conditions={}),
            dict(conditions={"warm": {"verified": 0, "failures": 1, "timeouts": 0}}),
            dict(estimatedCostMicros=-1), dict(trialMs=[0]), dict(violations=2),
        ):
            with self.subTest(change=change):
                rows = paired()
                rows[1].update(change)
                with self.assertRaises(ValueError):
                    compare(rows)

    def test_rejects_incomplete_duplicate_and_invalid_sessions(self):
        for field, value in (
            ("source", "laptop"), ("suite", "other"), ("policy", "base"), ("block", "extra"),
            ("session", "0-base"), ("trialMs", [1, 2]), ("trialMs", []), ("trialMs", [float("nan")]),
            ("totalMs", float("inf")), ("totalMs", 0), ("setupMs", -1), ("calibrationMs", 1),
            ("wrong", True), ("sentBytes", 1.5), ("timeouts", -1), ("failures", None),
            ("seed", 1), ("seed", -1), ("seed", 2**32), ("seed", False),
            ("workload", "a" * 64), ("workload", "g" * 64), ("workload", ""), ("workload", None),
        ):
            with self.subTest(field=field, value=value):
                rows = paired()
                rows[1][field] = value
                with self.assertRaises(ValueError):
                    compare(rows)
        for rows in ([], paired()[:-1], paired() + paired()):
            with self.assertRaises(ValueError):
                compare(rows)
        for comparators, contenders in (
            (["base"], ["missing"]), (["base"], ["base"]), (["base", "base"], None),
            (["missing"], ["new"]), ([], ["new"]),
        ):
            with self.assertRaises(ValueError):
                audit(paired(), comparators, contenders=contenders)

    def test_multifile_cli_reports_json(self):
        with tempfile.TemporaryDirectory() as directory:
            paths = []
            for i in range(2):
                path = Path(directory) / f"part{i}.jsonl"
                path.write_text("".join(json.dumps(r) + "\n" for r in paired()[i::2]))
                paths.append(str(path))
            cmd = [sys.executable, "-B", "-m", "learning.audit", "--input", *paths,
                   "--comparators", "base", "--contenders", "new", "--resamples", "1000"]
            result = json.loads(subprocess.check_output(cmd, timeout=10))
            self.assertFalse(result["comparisons"]["new"]["passesGate"])
            cmd.extend(["--expected-blocks", "5", "--expected-sources", "desk", "--expected-suites", "mixed"])
            result = json.loads(subprocess.check_output(cmd, timeout=10))
            self.assertTrue(result["comparisons"]["new"]["passesGate"])
            Path(paths[1]).write_text("[bad-json]\n")
            bad = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn("part1.jsonl:1", bad.stderr)
