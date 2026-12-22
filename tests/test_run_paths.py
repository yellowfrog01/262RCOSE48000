from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

from pipeline.run_paths import is_safe_run_id, resolve_run_dir


class RunPathSafetyTests(unittest.TestCase):
    def test_run_id_rejects_dot_segments_paths_and_unbounded_values(self) -> None:
        self.assertTrue(is_safe_run_id("20260710-120000-000001-brand"))
        for value in ("", ".", "..", ".hidden", "../outside", "a/b", "a\\b"):
            self.assertFalse(is_safe_run_id(value), value)
        self.assertFalse(is_safe_run_id("a" + "x" * 128))

    def test_resolved_run_must_be_a_real_direct_child(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            runs = root / "runs"
            valid = runs / "run-1"
            outside = root / "outside"
            valid.mkdir(parents=True)
            outside.mkdir()
            os.symlink(outside, runs / "run-link")

            self.assertEqual(
                resolve_run_dir(str(runs), "run-1", require_directory=True),
                str(valid),
            )
            self.assertIsNone(resolve_run_dir(str(runs), ".."))
            self.assertIsNone(
                resolve_run_dir(str(runs), "run-link", require_directory=True)
            )


if __name__ == "__main__":
    unittest.main(verbosity=2)
