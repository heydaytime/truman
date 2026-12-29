"""Exercise cross-host checks with a real catalog and disposable generated files."""
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

import handoff


class Handoff(unittest.TestCase):
    def setUp(self):
        root = Path.cwd()
        scratch = tempfile.TemporaryDirectory(dir=root / "target")
        self.addCleanup(scratch.cleanup)
        self.addCleanup(os.chdir, root)
        os.chdir(scratch.name)
        Path("target").mkdir()
        Path("truman").symlink_to(root / "target/debug/truman")
        shutil.copytree(root / "dist", "dist")
        self.swift = Path("mobile/target/swift/Truman.swift")
        self.swift.parent.mkdir(parents=True)
        self.swift.write_text("fixture")
        self.system = self.enterContext(patch("platform.system", return_value="Linux"))
        self.revision = "a" * 40
        self.enterContext(patch.object(handoff, "git", side_effect=lambda cmd, *_:
                                     self.revision if cmd == "rev-parse" else ""))
        handoff.main("record", "catalog", self.revision)
        handoff.main("record", "mobile")
        handoff.main("export", "mobile")
        self.archive = next(Path("target").glob("*.zip"))
        self.sha = handoff.digest(self.archive)
        self.system.return_value = "Darwin"

    def test_exact_inputs(self):
        self.swift.unlink()
        handoff.main("import", "mobile", self.archive, self.sha)
        self.assertEqual(self.swift.read_text(), "fixture")
        self.swift.write_text("changed")
        with self.assertRaisesRegex(SystemExit, "stale"):
            handoff.main("verify", "mobile")
        self.system.return_value = "Linux"
        with self.assertRaisesRegex(SystemExit, "Rebuild"):
            handoff.main("export", "mobile")

    def test_rejected_import_keeps_previous_files(self):
        with self.assertRaisesRegex(SystemExit, "checksum"):
            handoff.main("import", "mobile", self.archive, "bad")
        self.revision = "b" * 40
        with self.assertRaisesRegex(SystemExit, "revision"):
            handoff.main("import", "mobile", self.archive, self.sha)
        self.revision = "a" * 40
        with ZipFile(self.archive, "a") as package:
            package.writestr("dist/../../outside", "bad")
        with self.assertRaisesRegex(SystemExit, "Unexpected archive"):
            handoff.main("import", "mobile", self.archive, handoff.digest(self.archive))
        self.assertFalse(Path("target/outside").exists())
        self.assertEqual(self.swift.read_text(), "fixture")


if __name__ == "__main__":
    unittest.main()
