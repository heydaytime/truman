"""CPU tests use generated traces whose fastest machine depends on work size."""

import copy
import io
import json
import math
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from threading import Event
from unittest.mock import patch

import numpy as np
import torch

from . import neural
from . import torch_router as rt
from .sweep import subset
from .traces import load_traces


def example(seq=0, session="training"):
    wide = seq % 2 == 1
    units = (4_000 if wide else 20) + seq % 5
    size = 48 + seq
    options, measurements = [], []
    for i, (target, elapsed) in enumerate((
        ("office/device", 40 if wide else 1),
        ("lab:node", 4 if wide else 12),
        ("lab/extra", 60),
    )):
        if i == 2 and seq % 3 == 0:
            continue
        route = dict(target=target, implementation="worker:v1")
        resources = dict(**route, local=i == 0, memoryMiB=256, baseMs=4, uploadMbps=500)
        options.append(dict(**route, local=i == 0, parallelism=1, resources=resources))
        measurements.append(dict(**route, parallelism=1, elapsedMs=elapsed, status="ok",
                                 sentBytes=0 if i == 0 else size))
    context = dict(operation="sample-task", source="device", version="a1", bytes=size,
                   workUnits=units, invocations=1, largestInputBytes=size, options=options)
    return dict(schema=1, session=session, seq=seq, phase="trial", condition="ordinary",
                context=context, measurements=measurements[::-1])


class RouterTest(unittest.TestCase):
    def test_scaling_subsets_are_exact_nested_and_chronological(self):
        values = list(range(6408))
        quarter, half, all_rows = [subset(values, k) for k in (4, 2, 1)]
        self.assertEqual(all_rows, values)
        self.assertEqual(len(quarter), 1602)
        self.assertEqual(len(half), 3204)
        self.assertEqual(quarter, sorted(set(quarter)))
        self.assertLess(set(quarter), set(half))
        self.assertEqual(quarter, subset(values, 4))

    def test_rank_widths_for_the_same_machine(self):
        ctx = example()["context"]
        ctx["invocations"] = 2
        ctx["options"].append(dict(ctx["options"][0], parallelism=2))
        a, _, b = neural.encode(ctx)
        self.assertEqual(a.ids, b.ids)
        self.assertNotEqual(a.features, b.features)
        ctx["options"][-1]["parallelism"] = 1
        with self.assertRaisesRegex(ValueError, "Duplicate implementation"):
            neural.encode(ctx)

    @classmethod
    def setUpClass(cls):
        threads = torch.get_num_threads()
        torch.set_num_threads(1)
        cls.addClassCleanup(torch.set_num_threads, threads)
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        cls.folder = Path(folder.name)
        cls.checkpoint = cls.folder / "model.npz"
        cls.rows = [example(i) for i in range(96)]
        for row in cls.rows:
            row["sessionRows"] = len(cls.rows)
        validation = [example(i, "tuning") for i in range(24)]
        for row in validation:
            row["context"]["source"] = "unseen"
        cls.report = rt.train(cls.rows, cls.checkpoint, size="small", seed=42,
                              epochs=20, batch_size=32, validation=validation)

    def predictor(self, state=None):
        predictor = rt.Predictor(self.checkpoint, state=state)
        self.addCleanup(predictor.close)
        return predictor

    def test_saved_personal_checkpoint_only_saw_shadow_labels(self):
        from .personal import sessions
        from .replay import frozen_predictions, score
        from .study import DATA, read

        predictor = rt.Predictor(DATA / "personal.npz")
        self.addCleanup(predictor.close)
        logs, test = sessions("shadow"), sessions("test")
        self.assertIsNone(predictor.model.calibration)
        self.assertEqual(predictor.vocab, neural.vocabulary(neural.encode(r["context"]) for r in logs))
        predictions = frozen_predictions(test, predictor)
        self.assertFalse(any("probabilityFastest" in p for group in predictions for p in group))
        replay = score(test, predictions=predictions)
        self.assertEqual(replay["groups"]["all"], read("personal-cpu")["heldOut"])

        # Live pins use the method name as target. Keep all other features and labels fixed.
        renamed = copy.deepcopy(test)
        for row in renamed:
            for option in row["context"]["options"]:
                option["target"] = option["resources"]["target"] = option["implementation"]
        live = frozen_predictions(renamed, predictor)
        changed = [(r["context"]["source"], r["context"]["workUnits"])
                   for r, before, after in zip(test, predictions, live, strict=True)
                   if (before[0]["ms"] < before[1]["ms"]) != (after[0]["ms"] < after[1]["ms"])]
        self.assertEqual(changed, [("linux", 80)] * 12)
        self.assertEqual(score(test, predictions=live)["groups"]["all"]["meanMs"],
                         read("personal")["shadow"]["line"]["meanMs"])

    def test_trainer_rejects_overwriting_its_inputs(self):
        for source in ("--observed", "--train", "--validation", "--teachers"):
            args = ["train", "--output", "input", source, "./input"]
            if source not in ("--observed", "--train"):
                args.extend(["--train", "other"])
            with patch.object(sys, "argv", ["router", *args]), patch.object(sys, "stderr", io.StringIO()) as err:
                with self.assertRaises(SystemExit):
                    rt.main()
                self.assertIn("separate from all input files", err.getvalue())

    def test_learns_crossover_without_validation_identity(self):
        predictor = self.predictor()
        self.assertEqual(self.report["trainingRows"], 96)
        self.assertEqual(self.report["validationRows"], 24)
        self.assertEqual(predictor.vocab, neural.vocabulary(neural.encode(r["context"]) for r in self.rows))
        for seq in range(12):
            context = example(seq)["context"]
            context.update(source="unseen", operation="new-task", version="b2")
            times = predictor.predict(context)
            self.assertEqual(min(range(len(times)), key=lambda i: times[i]["ms"]), seq % 2)
            self.assertTrue(all(math.isfinite(x) and x >= 0 for t in times for x in t.values()))
            self.assertAlmostEqual(sum(t["probabilityFastest"] for t in times), 1)

    def test_stream_uses_only_recent_successful_timings_and_cannot_read_a_body(self):
        context = example()["context"]
        context["payload"] = "private!"
        worker = rt.StreamingPredictor(every=4, window=6, epochs=2)
        self.addCleanup(worker.close)
        for status in ("failed", "cancelled", "timeout"):
            worker.observe(context, 1, {"status": status})
        self.assertFalse(worker.rows)
        outcome = dict(status="ok", elapsedMs=15, selectionMs=2, calibrationMs=3)
        for _ in range(3):
            worker.observe(context, 0, outcome)
        self.assertEqual([p["samples"] for p in worker.predict(context)], [0, 0])
        self.assertNotIn("private!", repr(worker.rows))
        self.assertEqual(worker.rows[0][-1], 10)
        worker.observe(context, 1, outcome)
        self.assertEqual([p["samples"] for p in worker.predict(context)], [3, 1])
        self.assertEqual(worker.fits, 1)
        first = worker.scorer.model
        for _ in range(4):
            worker.observe(context, 1, outcome)
        self.assertIsNot(first, worker.scorer.model)
        self.assertEqual([p["samples"] for p in worker.predict(context)], [1, 5])
        self.assertNotIn("probabilityFastest", worker.predict(context)[0])
        self.assertEqual(len(worker.rows), 6)
        with patch.object(rt.time, "monotonic", return_value=worker.rows[-1][0] + rt.HEAD_TTL_SECONDS + 1):
            self.assertEqual([p["samples"] for p in worker.predict(context)], [0, 0])
            self.assertFalse(worker.rows)
            self.assertIsNone(worker.scorer)
        with self.assertRaisesRegex(ValueError, "match"):
            worker.observe(context, 1, {**outcome, "target": "unknown"})
        with self.assertRaises(ValueError):
            rt.StreamingPredictor(every=20, window=10)

    def test_background_fit_keeps_serving_then_publishes_the_latest_complete_window(self):
        worker = rt.StreamingPredictor(every=4, window=4, epochs=1, background=True)
        self.addCleanup(worker.close)
        context = example()["context"]
        outcome = dict(status="ok", elapsedMs=8)
        for _ in range(4):
            worker.observe(context, 0, outcome)
        self.assertEqual(worker.flush()["fits"], 1)
        self.assertEqual([p["samples"] for p in worker.predict(context)], [4, 0])
        entered, resume = Event(), Event()
        fit = worker._fit

        def pause(snapshot):
            entered.set()
            if not resume.wait(10):
                raise TimeoutError("Training never resumed")
            return fit(snapshot)

        with patch.object(worker, "_fit", pause):
            try:
                for _ in range(4):
                    worker.observe(context, 1, outcome)
                self.assertTrue(entered.wait(5))
                for i in range(8):
                    worker.observe(context, int(i >= 5), outcome)
                self.assertEqual([p["samples"] for p in worker.predict(context)], [4, 0])
            finally:
                resume.set()
            worker.active.result(timeout=10)
            self.assertEqual(worker.fits, 3)
            stats = worker.flush()
        self.assertEqual((stats["fits"], stats["coalesced"], stats["lastWindow"]), (3, 1, 4))
        self.assertGreater(stats["ms"], 0)
        self.assertEqual([p["samples"] for p in worker.predict(context)], [1, 3])

    def test_background_training_failure_reaches_close(self):
        worker = rt.StreamingPredictor(every=1, window=1, epochs=1, background=True)
        with patch.object(worker, "_fit", side_effect=ValueError("broken training")):
            worker.observe(example()["context"], 0, dict(status="ok", elapsedMs=8))
            for _ in range(2):
                with self.assertRaisesRegex(ValueError, "broken training"):
                    worker.flush()
            with self.assertRaisesRegex(ValueError, "broken training"):
                worker.close()
            self.assertEqual(len(worker.rows), 0)

    @unittest.skipUnless(torch.cuda.is_available(), "requires CUDA")
    @torch.inference_mode()
    def test_graph_replay_matches_eager_across_shapes(self):
        p = rt.Predictor(self.checkpoint, "cuda")
        self.addCleanup(p.close)
        for count in (2, 3, 1, 4, 3, 5, 31, 32, 128, 99, 2, 1):
            c = example(count)["context"]
            prototype = c["options"][0]
            c["options"] = [
                dict(prototype, target=str(i),
                     resources=dict(prototype["resources"], target=str(i), queueMs=i + 1))
                for i in range(count)
            ]
            options = neural.encode(c)
            eager = rt.forward(p.model, neural.batch([options], p.vocab, "cuda"))[0].cpu().numpy()
            predictions = p.predict(c)
            self.assertEqual(len(predictions), count)
            for row, (mu, radius, hidden) in zip(eager, p.pending[options], strict=True):
                np.testing.assert_allclose(row, [mu, radius, *hidden[1:]], rtol=2e-4, atol=1e-5)
        self.assertEqual(set(p.graphs), {1, 2, 4, 8, 32, 128})

    def test_batched_predictions_preserve_order_masks_and_feedback(self):
        contexts = [example(i)["context"] for i in (0, 1, 4, 6, 1, 3)]
        devices = ["cpu"]
        if torch.cuda.is_available():
            devices.append("cuda")
        if torch.backends.mps.is_available():
            devices.append("mps")
        for device in devices:
            p = rt.Predictor(self.checkpoint, device)
            self.addCleanup(p.close)
            single = [p.predict(c) for c in contexts]
            together = p.predict_many(contexts)
            self.assertEqual(len(together), len(contexts))
            self.assertEqual(len(p.pending), 5)
            for a, b in zip(single, together, strict=True):
                for field in ("ms", "uncertainty", "probabilityFastest"):
                    np.testing.assert_allclose([v[field] for v in a], [v[field] for v in b],
                                               rtol=0.002, atol=1e-6)
            with patch.object(p, "_features", side_effect=AssertionError("unexpected second inference")):
                p.observe(contexts[1], 0, dict(status="ok", elapsedMs=200))
            self.assertGreater(p.predict_many(contexts)[1][0]["ms"], together[1][0]["ms"])
            with self.assertRaisesRegex(ValueError, "padded choices"):
                p.predict_many([contexts[1]]*43)
            with self.assertRaisesRegex(ValueError, "simultaneous"):
                p.predict_many([contexts[0]]*65)

    @unittest.skipUnless(torch.backends.mps.is_available(), "requires Metal")
    def test_metal_latency_matches_cpu(self):
        metal = rt.Predictor(self.checkpoint, "mps")
        self.addCleanup(metal.close)
        cpu = self.predictor()
        for i in range(6):
            context = example(i)["context"]
            left = metal.predict(context)
            right = cpu.predict(context)
            np.testing.assert_allclose([p["ms"] for p in left], [p["ms"] for p in right], rtol=1e-3)

    def test_interval_calibration_needs_two_successes_for_a_winner_probability(self):
        p = self.predictor()
        rows = [example(i) for i in range(8)]
        for row in rows:
            for outcome in row["measurements"][1:]:
                outcome.update(status="failed", elapsedMs=0)
        tensors, _ = rt.data(rows, "cpu", p.vocab)
        calibration = neural.calibrate(p.model, tensors)
        self.assertIsNone(calibration["temperature"])
        self.assertGreater(calibration["radiusScale"], 0)

    def test_uses_predecision_features_and_equivariant_sets(self):
        context = example(1)["context"]
        predictor = self.predictor()
        before = predictor.predict(context)
        for o in context["options"]:
            o.update(estimatedMs=1e6, reason="pinned", measured=True, estimatedCostMicros=921)
        context.update(condition="late", session="holdout", payload="opaque", measurements=[])
        self.assertEqual(before, predictor.predict(context))
        context["options"].reverse()
        for expected, after in zip(reversed(before), predictor.predict(context), strict=True):
            for key, value in expected.items():
                # A low temperature magnifies relative logit noise in vanishing tails.
                tolerance = 1e-7 if key == "probabilityFastest" else value * 1e-5
                self.assertAlmostEqual(value, after[key], delta=tolerance)
        context["options"] = context["options"][:1]
        self.assertEqual(len(predictor.predict(context)), 1)

    def test_unobserved_sensor_columns_cannot_change_predictions(self):
        p = self.predictor()
        c = example(4)["context"]
        predictions = p.predict(c)
        c["options"][0]["machine"] = dict(ageMs=32, gpuBusy=1, gpuFreeMiB=5000)
        self.assertEqual(p.predict(c), predictions)
        for index in self.report["maskedFeatures"]:
            self.assertEqual(torch.count_nonzero(p.model.encoder.weight[:, index]).item(), 0)

    def test_telemetry_and_bad_context(self):
        context = example()["context"]
        initial = neural.encode(context)
        context["options"][0]["machine"] = dict(ageMs=0, cpuBusy=0)
        self.assertNotEqual(initial, neural.encode(context))
        context["options"][0]["machine"]["cpuBusy"] = 2
        with self.assertRaises(ValueError):
            neural.encode(context)
        for field, value in (("workUnits", True), ("bytes", math.inf), ("options", [])):
            with self.assertRaises(ValueError):
                neural.encode({**example()["context"], field: value})
        context = example()["context"]
        context["options"][0]["resources"]["baseMs"] = math.nan
        with self.assertRaises(ValueError):
            neural.encode(context)

    def test_disjoint_sessions_and_complete_pairs(self):
        with self.assertRaisesRegex(ValueError, "disjoint"):
            rt.train(self.rows, self.folder / "bad.npz", validation=[example()])
        row = example()
        row["measurements"][0]["parallelism"] = 3
        with self.assertRaises(ValueError):
            rt.data([row], "cpu")
        row = example()
        for measurement in row["measurements"]:
            measurement.update(status="failed", elapsedMs=0)
        with self.assertRaisesRegex(ValueError, "successful"):
            rt.data([row], "cpu")

    def test_observed_training_separates_executed_labels_from_legal_alternatives(self):
        row = example(session="selected")
        first, second = row["context"]["options"]
        row["context"]["invocations"] = 2
        row["context"]["options"].append(dict(first, parallelism=2))
        row.update(measurements=[], auto=dict(target=first["target"], implementation=first["implementation"],
                                              parallelism=2, elapsedMs=7, status="ok", sentBytes=0))
        failed = dict(row, seq=1, auto=dict(row["auto"], status="failed"))
        history = [row, failed, dict(row, seq=2, phase="calibration")]
        tensors, _ = rt.data([], "cpu", observed=history)
        _, _, legal, log_ms, ok = tensors
        self.assertEqual(legal.tolist(), [[True, True, True]])
        self.assertEqual(ok.tolist(), [[False, False, True]])
        self.assertAlmostEqual(log_ms[ok].item(), math.log(7), places=6)
        forecast = torch.tensor([[100., -100., 1.]], requires_grad=True)
        neural.loss(forecast, torch.ones_like(forecast), log_ms, ok).backward()
        self.assertEqual(forecast.grad[0, :2].tolist(), [0., 0.])
        self.assertLess(forecast.grad[0, 2].item(), 0)
        wrong = dict(row, auto=dict(row["auto"], target=second["target"]))
        with self.assertRaisesRegex(ValueError, "executed"):
            rt.data([], "cpu", observed=[wrong])
        with self.assertRaisesRegex(ValueError, "chosen"):
            rt.data([], "cpu", observed=[example()])
        with self.assertRaisesRegex(ValueError, "successful observed"):
            rt.train(self.rows, self.folder / "bad.npz", observed=[failed])
        with self.assertRaisesRegex(ValueError, "disjoint"):
            rt.train(self.rows, self.folder / "bad.npz", observed=[row], validation=[example(3, "selected")])
        with self.assertRaisesRegex(ValueError, "disjoint"):
            rt.train([example(3, "selected")], self.folder / "bad.npz", observed=[row])
        stats = rt.train(self.rows, self.folder / "mixed.npz", observed=history, size="tiny", epochs=1)
        self.assertEqual(stats["observedRows"], 1)
        self.assertEqual(stats["trainingRows"], len(self.rows) + 1)

    def test_loss_ignores_failed_labels_and_padding(self):
        mu = torch.tensor([[0., 0., 2.], [1., 0., 1.]], requires_grad=True)
        mask = torch.tensor([[True, False, False], [True, True, False]])
        loss = neural.loss(mu, torch.ones_like(mu), torch.full_like(mu, -1), mask)
        loss.backward()
        self.assertTrue(torch.isfinite(mu.grad).all())
        self.assertEqual(mu.grad[~mask].abs().sum(), 0)
        self.assertGreater(mu.grad[mask].abs().sum(), 0)


    def test_success_only_selected_path_and_restart(self):
        state = self.folder / "state.sqlite"
        predictor = self.predictor(state)
        context = example()["context"]
        initial = predictor.predict(context)
        for status in ("cancelled", "failed", "timeout"):
            predictor.observe(context, 0, dict(status=status, elapsedMs=1e5))
        self.assertEqual(initial, predictor.predict(context))
        with self.assertRaises(ValueError):
            predictor.observe(context, 0, example()["measurements"][0])
        with self.assertRaises(ValueError):
            predictor.observe(context, -1, {"status": "ok", "elapsedMs": 0.2})
        # The previous prediction can belong to a concurrently dispatched job.
        predictor.predict(example(1)["context"])
        elapsed = initial[0]["ms"] * 5
        predictor.observe(context, 0, dict(status="ok", elapsedMs=elapsed + 1, selectionMs=1))
        learned = predictor.predict(context)
        self.assertGreater(learned[0]["ms"], initial[0]["ms"])
        for key in ("ms", "uncertainty"):
            self.assertEqual(learned[1][key], initial[1][key])
        self.assertLessEqual(learned[0]["probabilityFastest"], initial[0]["probabilityFastest"])
        predictor.close()
        self.assertEqual(learned, self.predictor(state).predict(context))
        self.assertEqual(initial, self.predictor().predict(context))
        other = self.predictor()
        other.predict(context)
        other.observe(context, 0, dict(status="ok", elapsedMs=elapsed))
        self.assertAlmostEqual(learned[0]["ms"], other.predict(context)[0]["ms"])
        for path in (self.checkpoint, state):
            self.assertNotIn(b"office/device", path.read_bytes())
        with self.assertRaisesRegex(ValueError, "separate"):
            rt.Predictor(self.checkpoint, state=self.checkpoint)
        changed = self.folder / "changed.npz"
        with torch.no_grad():
            other.model.head.bias[0].add_(1)
        rt.save_model(changed, other.model, other.vocab, "small")
        with self.assertRaisesRegex(ValueError, "different checkpoint"):
            rt.Predictor(changed, state=state)

    def test_checkpoint_replacement_during_load_cannot_relabel_online_state(self):
        path = self.folder / "replaced.npz"
        state = self.folder / "atomic.sqlite"
        path.write_bytes(self.checkpoint.read_bytes())
        original = rt.load_model

        def replace_after_load(source, device):
            net, vocab = original(source, device)
            rt.save_model(path, neural.Router("tiny", len(vocab), neural.FIELDS), vocab, "tiny")
            return net, vocab

        with patch.object(rt, "load_model", side_effect=replace_after_load):
            p = rt.Predictor(path, state=state)
        p.observe(example()["context"], 0, dict(status="ok", elapsedMs=200))
        p.close()
        with self.assertRaisesRegex(ValueError, "different checkpoint"):
            rt.Predictor(path, state=state)
        rt.Predictor(self.checkpoint, state=state).close()

    def test_neural_state_uses_a_private_database_and_expires_idle_paths(self):
        if os.name == "posix":
            public = self.folder / "public.sqlite"
            public.touch()
            public.chmod(0o644)
            with self.assertRaisesRegex(ValueError, "private neural state"):
                self.predictor(public)
            self.assertEqual(public.read_bytes(), b"")
        path = self.folder / "unrelated.sqlite"
        db = sqlite3.connect(path)
        try:
            db.execute("CREATE TABLE unrelated(x TEXT)")
            with self.assertRaisesRegex(ValueError, "dedicated"):
                self.predictor(path)
            self.assertEqual(db.execute("SELECT name FROM sqlite_schema").fetchall(), [("unrelated",)])
        finally:
            db.close()
        path = self.folder / "private.sqlite"
        p = self.predictor(path)
        self.assertEqual(path.stat().st_mode & 0o077, 0)
        c = example()["context"]
        initial = p.predict(c)
        with patch.object(rt.time, "time", return_value=1000):
            p.observe(c, 0, dict(status="ok", elapsedMs=100))
            self.assertNotEqual(p.predict(c), initial)
        with patch.object(rt.time, "time", return_value=1000 + rt.HEAD_TTL_SECONDS):
            self.assertEqual(p.predict(c), initial)
            p.close()
            self.assertEqual(self.predictor(path).predict(c), initial)

    def test_invalid_checkpoint(self):
        with np.load(self.checkpoint, allow_pickle=False) as stored:
            arrays = dict(stored)
        path = self.folder / "invalid.npz"
        manifest = json.loads(arrays["manifest"].tobytes())
        manifest["calibration"]["temperature"] = 0
        bad = np.frombuffer(json.dumps(manifest).encode(), dtype=np.uint8)
        np.savez(path, **dict(arrays, manifest=bad))
        with self.assertRaisesRegex(ValueError, "numeric feature"):
            rt.Predictor(path)
        arrays["spread"][0] = math.nan
        np.savez(path, **arrays)
        with self.assertRaisesRegex(ValueError, "Invalid model tensor"):
            rt.Predictor(path)
        arrays["manifest"] = np.array([object()])
        np.savez(path, **arrays)
        with self.assertRaises(ValueError):
            rt.Predictor(path)

    def test_seeded_cli_training_and_jsonl_service(self):
        path = self.folder / "paired.jsonl"
        path.write_text("".join(json.dumps(r) + "\n" for r in self.rows))
        checkpoint = self.folder / "cli.npz"
        cmd = [sys.executable, "-B", "-m", "learning.torch_router"]
        report = json.loads(subprocess.check_output([
            *cmd, "train", "--train", str(path), "--output", str(checkpoint),
            "--epochs", "2", "--seed", "19", "--size", "tiny",
        ], timeout=60))
        other = self.folder / "same.npz"
        rerun = rt.train(load_traces([str(path)]), other, size="tiny", epochs=2, seed=19)
        self.assertEqual(report["history"], rerun["history"])
        context = example()["context"]
        batch = [
            dict(id=0, op="predict", context=context),
            dict(id=1, op="observe", context=context, index=-1, outcome={}),
            dict(id=2, op="observe", context=context, index=0, outcome={"status": "ok", "elapsedMs": 500}),
            dict(id=3, op="predict", context=context),
            [dict(id=4, op="predict", context={}),dict(id=5, op="predict", context=context)],
        ]
        output = subprocess.check_output([
            *cmd, "serve", "--checkpoint", str(checkpoint), "--state", str(self.folder / "cli.sqlite")
        ], input="".join(json.dumps(r) + "\n" for r in batch).encode(), timeout=60)
        ready, first, invalid, observed, final, failed, peer = map(json.loads, output.splitlines())
        self.assertEqual([failed["id"],peer["id"]],[4,5])
        self.assertTrue("error" in failed and "error" in peer)
        self.assertEqual(ready, {"ready": True})
        self.assertNotIn("probabilityFastest", first["predictions"][0])
        self.assertEqual(invalid["id"], 1)
        self.assertIn("error", invalid)
        self.assertEqual(observed, {"id": 2, "ok": True})
        self.assertGreater(final["predictions"][0]["ms"], first["predictions"][0]["ms"])
        self.assertEqual(first["predictions"], rt.Predictor(other).predict(context))
