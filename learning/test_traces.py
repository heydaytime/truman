"""The order and identity of paired outcomes are part of the benchmark contract."""

import gzip
import json
import tempfile
import unittest
from pathlib import Path

from .replay import controls, frozen_predictions, score
from .traces import aligned, load_traces


class FrozenTest(unittest.TestCase):
    def test_batching_keeps_order_across_limits_and_omits_outcomes(self):
        groups = []

        class Check:
            def predict_many(self, contexts):
                groups.append(len(contexts))
                return [c["id"] for c in contexts]

        widths = [2] * 65 + [128, 4, 3, 65]
        rows = [{"context": {"id": i, "options": [0] * w}} for i, w in enumerate(widths)]
        self.assertEqual(frozen_predictions(rows, Check()), list(range(len(widths))))
        self.assertEqual(groups, [64, 1, 1, 2, 1])


def sample(seq=0, session="trial1", total=1):
    options = []
    measurements = []
    for local in (True, False):
        target = "edge" if local else "other"
        handler = {"local": local, "target": target, "implementation": "code/impl:v1"}
        options.append({**handler, "parallelism": 1, "resources": handler})
        measurements.append(dict(target=target, implementation="code/impl:v1", parallelism=1,
                                 status="ok", elapsedMs=9 if local else 5, sentBytes=0 if local else 20))
    return dict(schema=1, session=session, seq=seq, sessionRows=total, phase="trial", condition="normal",
                context=dict(operation="work", source="edge", version="a", bytes=20, invocations=1,
                             largestInputBytes=20, workUnits=500, options=options),
                measurements=measurements[::-1])


class TraceTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "session.jsonl.gz"

    def write(self, rows):
        with gzip.open(self.path, "wt") as stream:
            for row in rows:
                print(json.dumps(row), file=stream)
        return self.path

    def test_exact_alignment_and_chronology(self):
        rows = [sample(total=2), sample(1, total=2), sample(0, "new")]
        self.assertEqual(load_traces([self.write(rows)]), rows)
        self.assertEqual([m["target"] for m in aligned(rows[0])], ["edge", "other"])
        for invalid in [[], [sample(1, total=2)], [sample(), sample()],
                        [sample(total=3), sample(2, total=3)],
                        [sample(), sample(0, "new"), sample()],
                        [sample(total=2), dict(sample(1, total=2), phase="calibration")]]:
            with self.assertRaises(ValueError):
                load_traces([self.write(invalid)])
        with self.assertRaises(ValueError):
            load_traces([self.write(rows), self.path])

    def test_adjacent_sessions_are_complete_including_warmup_and_calibration(self):
        rows = [dict(sample(total=3), phase="calibration", condition="warmup"),
                dict(sample(1, total=3), phase="calibration"), sample(2, total=3),
                sample(0, "next", 2), sample(1, "next", 2)]
        rows[-2]["context"]["source"] = rows[-1]["context"]["source"] = "studio"
        self.assertEqual(load_traces([self.write(rows)]), rows)
        for prefix in (rows[:1], rows[:2], rows[:-1], rows[:2] + rows[3:]):
            with self.assertRaisesRegex(ValueError, "expected .* rows"):
                load_traces([self.write(prefix)])
        with self.assertRaisesRegex(ValueError, "no trials"):
            load_traces([self.write([dict(sample(), phase="calibration")])])
        rows[1]["context"]["source"] = "other"
        with self.assertRaisesRegex(ValueError, "Changed source"):
            load_traces([self.write(rows)])

    def test_widths_must_have_distinct_measurements(self):
        row = sample()
        row["context"]["invocations"] = 2
        options = row["context"]["options"]
        options.append(dict(options[0], parallelism=2))
        with self.assertRaisesRegex(ValueError, "paired measurement"):
            load_traces([self.write([row])])
        row["measurements"].insert(0, dict(row["measurements"][1], parallelism=2, elapsedMs=1.5))
        data = load_traces([self.write([row])])
        self.assertEqual([m["elapsedMs"] for m in aligned(data[0])], [9, 5, 1.5])

    def test_counts_are_required_exact_and_stable_even_in_live_mode(self):
        missing = sample()
        del missing["sessionRows"]
        for row in [missing, *(dict(sample(), sessionRows=n) for n in (0, -1, True, None, 1.0, 2**53))]:
            with self.assertRaisesRegex(ValueError, "sessionRows"):
                load_traces([self.write([row])])
        with self.assertRaisesRegex(ValueError, "Changed sessionRows"):
            load_traces([self.write([sample(total=2), sample(1, total=3)])])
        live = sample(total=2)
        live["auto"] = live["measurements"][0]
        live["measurements"] = []
        with self.assertRaisesRegex(ValueError, "incomplete session"):
            load_traces([self.write([live])], live=True)

    def test_bad_gzip_duplicate_fields_and_invalid_numbers_are_rejected(self):
        path = self.write([sample()])
        path.write_bytes(path.read_bytes()[:-5])
        with self.assertRaisesRegex(ValueError, "gzip"):
            load_traces([path])
        plain = path.with_suffix("")
        for extra in ['"seq": 0', '"sessionRows": 1', '"a": NaN', '"a": 1e999']:
            plain.write_text("{" + extra + "," + json.dumps(sample())[1:] + "\n")
            with self.assertRaisesRegex(ValueError, "Duplicate|Non-finite"):
                load_traces([plain])

    def test_rejects_broken_labels_and_choice_sets(self):
        for change in [dict(elapsedMs=float("nan")), dict(elapsedMs=-1), dict(elapsedMs=0), dict(status="unknown"),
                       dict(sentBytes=10), dict(target="edge"), dict(parallelism=2)]:
            row = sample()
            row["measurements"][0].update(change)
            with self.assertRaises(ValueError):
                load_traces([self.write([row])])
        row = sample()
        row["context"]["options"][0]["resources"]["target"] = "different"
        with self.assertRaisesRegex(ValueError, "mismatch"):
            load_traces([self.write([row])])

    def test_live_rows_never_create_unobserved_labels(self):
        row = sample()
        row["auto"] = row["measurements"][0]
        row["measurements"] = []
        self.assertEqual(load_traces([self.write([row])], live=True), [row])
        with self.assertRaisesRegex(ValueError, "paired"):
            load_traces([self.path])

    def test_full_width_baselines_select_the_widest_available_route_without_looking_at_times(self):
        row = sample()
        row["context"]["invocations"] = 5
        for idx, lanes, ms in ((0, 5, 12), (0, 3, 1), (1, 2, 7)):
            row["context"]["options"].append(dict(row["context"]["options"][idx], parallelism=lanes))
            row["measurements"].append(dict(row["measurements"][1-idx], parallelism=lanes, elapsedMs=ms))
        reports = controls(load_traces([self.write([row])]))
        self.assertEqual(reports["widestLocal"]["all"]["meanMs"], 12)
        self.assertEqual(reports["widestRemote"]["all"]["meanMs"], 7)
        self.assertEqual(reports["oracle"]["all"]["meanMs"], 1)

    def test_replay_resets_per_session_and_learns_only_chosen_outcomes(self):
        calls = []
        rows = [sample(total=2), sample(1, total=2), sample(0, "next")]
        rows[1]["measurements"][1]["status"] = "timeout"

        class Blind:
            def reset(self):
                calls.append("reset")

            def predict(self, context):
                self.fields = set(context)
                calls.append("predict")
                return [dict(ms=m, uncertainty=1) for m in (5, 10)]

            def observe(self, context, index, outcome):
                calls.append((index, outcome["status"]))

        p = Blind()
        scores = score(rows, p, adapt=True)
        report = scores["groups"]["all"]
        self.assertEqual((scores["coverageTrials"], scores["chosenCoverageTrials"]), (5, 2))
        self.assertEqual(calls, ["reset", "predict", (0, "ok"), "predict", (0, "timeout"),
                                 "reset", "predict", (0, "ok")])
        self.assertTrue(p.fields.isdisjoint({"seq", "condition", "auto", "measurements"}))
        self.assertEqual((report["trials"], report["failed"], report["meanRegretMs"]), (3, 1, 4))
        self.assertEqual(controls(rows)["oracle"]["all"]["failed"], 0)
        calls.clear()
        warmup = dict(sample(), phase="calibration", condition="warmup")
        batch = dict(warmup, context=dict(warmup["context"], invocations=8))
        score([warmup, batch], p, adapt=True)
        self.assertEqual(calls, ["reset", (0, "ok"), (1, "ok")])
