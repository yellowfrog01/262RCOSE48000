"""Regression tests for the Dashboard-facing cost estimate CLI contract."""

from __future__ import annotations

from common import config_fallback  # noqa: E402  (config.py 없을 때 sample 대체)

config_fallback.install()

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "pipeline"))

import cost_utils  # noqa: E402


class CostUtilsCliTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.brand_dir = Path(self.temp.name) / "sample"
        self.brand_dir.mkdir()
        self.config = self.brand_dir / "brand_config.json"
        self.config.write_text(
            json.dumps({"brand_name": "Sample", "audit_settings": {"category_targets": {"NEUTRAL": 9}}}),
            encoding="utf-8",
        )

    def tearDown(self) -> None:
        self.temp.cleanup()

    def test_prompt_csv_is_the_executable_count_source(self) -> None:
        (self.brand_dir / "prompts.csv").write_text(
            "prompt_id,prompt_text\np1,one\np2,two\n", encoding="utf-8"
        )
        self.assertEqual(cost_utils._prompt_count(str(self.brand_dir), {}), 2)

    def test_json_cli_has_one_stable_payload_without_inline_python(self) -> None:
        fake_cycle = {
            "n_prompts": 9,
            "n_calls": 9,
            "audit_model": "multi-engine",
            "parse_model": "category-routed",
            "stages": {
                "02_generate": 0.1,
                "02_model": "model",
                "02_basis": "fixture",
                "03_audit": 0.2,
                "03_basis": "fixture",
                "04_parse": 0.3,
            },
            "total_usd": 0.6,
        }
        with (
            mock.patch.object(cost_utils, "estimate_cycle", return_value=fake_cycle),
            mock.patch.object(cost_utils, "estimate_audit_only", return_value={"n_calls": 3}),
            mock.patch.object(cost_utils, "actual_cost_from_audit_metadata", return_value=None),
            io.StringIO() as stdout,
            contextlib.redirect_stdout(stdout),
        ):
            code = cost_utils.main(
                ["--brand", str(self.config), "--n-calls", "3", "--json"]
            )
            payload = json.loads(stdout.getvalue())

        self.assertEqual(code, 0)
        self.assertEqual(payload["n_prompts"], 9)
        self.assertEqual(payload["audit_only"], {"n_calls": 3})
        self.assertEqual(payload["cycle"]["total_usd"], 0.6)


if __name__ == "__main__":
    unittest.main()
