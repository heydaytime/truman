"""Train a teacher and check the exported student in Python and the actual JS SDK."""

import json
import math
import subprocess
import tempfile
import unittest
from pathlib import Path

import torch

from . import compact
from .study import DATA, read
from .test_torch_router import example
from .torch_router import train
from .traces import aligned, load_traces


class CompactTest(unittest.TestCase):
    def test_project_exports_match_validation_and_held_out_javascript(self):
        runs = read("project-training")
        validation = load_traces([DATA / "val.jsonl.gz", DATA / "wval.jsonl.gz"])
        held = [r for r in load_traces([DATA / "wtest.jsonl.gz"]) if r["phase"] == "trial"]
        self.assertEqual(len(runs), 6)
        for label, name in (("direct", "project"), ("pooled", "taught")):
            seeds = [runs[f"{label}-{seed}"] for seed in (19, 37, 53)]
            for r in seeds:
                self.assertEqual((r["trainingRows"], r["validationRows"], r["parameters"]), (7564, 2472, 8770))
            selected = min(seeds, key=lambda r: r["validation"]["score"])
            self.assertEqual(selected["seed"], 53)
            model = read(name)
            estimates = compact.reference(model, validation)
            errors, slowdowns = [], []
            for row, group in zip(validation, estimates, strict=True):
                times = [max(0.001, m["elapsedMs"]) for m in aligned(row)]
                choice = min(range(len(group)), key=lambda i: group[i]["ms"])
                slowdowns.append(math.log(times[choice] / min(times)))
                errors.extend(abs(math.log(p["ms"] / t)) for p, t in zip(group, times, strict=True))
            score = math.fsum(slowdowns) / len(slowdowns) + 0.2 * math.fsum(errors) / len(errors)
            self.assertAlmostEqual(score, selected["validation"]["score"], places=5)
            self.check_js(model, held, compact.reference(model, held))

    def test_project_checkpoint_uses_only_chosen_timings(self):
        from .personal import sessions
        from .replay import score
        rows = sessions("test")
        model = read("lookup")
        predictions = compact.reference(model, rows)
        self.assertIsNone(model["temperature"])
        self.assertTrue(all("probabilityFastest" not in p for group in predictions for p in group))
        self.assertEqual(score(rows, predictions=predictions)["groups"]["all"], read("lookup-cpu")["heldOut"])
        self.check_js(model, rows, predictions)

    def test_native_cpu_gpu_scores_with_exported_network(self):
        rows = [r for r in load_traces([DATA / "native.jsonl.gz"]) if "ranking" in r]
        self.assertEqual(len(rows), 960)
        for row, scores in zip(rows, compact.reference(read("distilled"), rows), strict=True):
            rank = row["ranking"]
            self.assertEqual(rank["index"], min(range(len(scores)), key=lambda i: scores[i]["ms"]))
            for native, trained in zip(rank["predictions"], scores, strict=True):
                for field in ("ms", "uncertainty", "probabilityFastest"):
                    self.assertTrue(math.isclose(native[field], trained[field], rel_tol=1e-4, abs_tol=1e-5),
                                    (field, native[field], trained[field]))

    def test_transfer_and_reference(self):
        threads = torch.get_num_threads()
        self.addCleanup(torch.set_num_threads, threads)
        torch.set_num_threads(1)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        teacher = Path(directory.name) / "teacher.npz"
        path = Path(directory.name) / "network.json"
        rows = [example(i) for i in range(100)]
        tune = [example(i, "tune") for i in range(24)]
        train(rows, teacher, size="tiny", epochs=5, validation=tune)
        with self.assertRaisesRegex(ValueError, "disjoint"):
            train(rows, path, size="compact", epochs=1)
        unseen = [example(i, "unrelated") for i in range(10)]
        for row in unseen:
            row["context"]["operation"] = "new"
        with self.assertRaisesRegex(ValueError, "identifiers"):
            train(unseen, path, size="compact", epochs=1, teachers=[teacher], validation=tune)
        report = train(rows, path, validation=tune, size="compact", seed=17, batch_size=16,
                       epochs=20, teachers=[teacher])
        self.assertEqual(report["parameters"], 7106)
        text = path.read_text()
        self.assertNotIn("sample-task", text)
        model = json.loads(text)
        test = unseen + [example(17, "final")]
        first = test[0]["context"]
        first.update(invocations=3, workUnits=38911, bytes=80, largestInputBytes=65)
        first["options"][1]["parallelism"] = 3
        first["options"][1]["resources"].update(queueMs=3, msPerKiB=2, msPerUnit=0.01, startupMs=0.5,
                                                 slots=5, cpus=8, gpus=1, requiredGpus=1, shardMs=2.1)
        first["options"][0]["machine"] = dict(ageMs=12.3, cpus=2, cpuBusy=0.33, freeMiB=987,
                                               gpuBusy=1, gpuFreeMiB=2, cpuUnitsPerMs=12, memoryMiBPerMs=1.4)
        reference = compact.reference(model, test)
        for predictions in reference:
            self.assertAlmostEqual(sum(p["probabilityFastest"] for p in predictions), 1, places=5)
        for i, predictions in enumerate(reference[1:10], 1):
            self.assertEqual(min(range(len(predictions)), key=lambda j: predictions[j]["ms"]), i % 2)

        self.check_js(model, test, reference)
        train(rows, path, validation=tune, size="project", seed=17, batch_size=16,
              epochs=5, teachers=[teacher])
        text = path.read_text()
        self.assertNotIn("sample-task", text)
        projected = json.loads(text)
        self.assertGreater(len(projected["embeddings"]), 1)
        self.check_js(projected, test, compact.reference(projected, test))

    def check_js(self, model, test, reference):
        root = Path(__file__).resolve().parents[1]
        sdk = root / "boxes/dist/node.js"
        if not sdk.exists():
            self.skipTest("Build the Box SDK to check JS inference")
        js = """
          import { readFileSync } from 'node:fs';
          const { CompactPredictor, ProjectPredictor } = await import(process.argv[1]);
          const { model, rows } = JSON.parse(readFileSync(0, 'utf8'));
          const Predictor = model.format === 'truman.project/1' ? ProjectPredictor : CompactPredictor;
          const predictor = new Predictor(model);
          console.log(JSON.stringify(rows.map(r => predictor.predict(r.context))));
        """
        result = subprocess.run(["node", "--input-type=module", "-e", js, sdk.as_uri()],
                                input=json.dumps(dict(model=model, rows=test)),
                                text=True, capture_output=True, check=True, timeout=15)
        for expected, actual in zip(reference, json.loads(result.stdout), strict=True):
            for p, q in zip(expected, actual, strict=True):
                for key in p:
                    self.assertTrue(math.isclose(p[key], q[key], rel_tol=0.0001, abs_tol=0.00001),
                                    (key, p[key], q[key]))
