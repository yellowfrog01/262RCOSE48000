"""고객이 고친 질문이 측정용 prompts.csv 에 그대로 반영된다."""
from __future__ import annotations

import csv
import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("export_prompts_review_test", ROOT / "pipeline/tools/export_prompts.py")
export_prompts = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = export_prompts
spec.loader.exec_module(export_prompts)


def _row(pid, text, active=True):
    return {
        "prompt_id": pid, "category_code": "NEUTRAL", "category": "중립", "subcategory": "CUSTOMER",
        "prompt_text": text, "target_competitor": "", "persona": "", "intent_id": pid,
        "intent_source": "CUSTOMER", "source_volume": None, "is_longtail": False, "lang": "ko",
        "value_axis": "", "active": active,
    }


class ExportReflectsCustomerEditTests(unittest.TestCase):
    def test_edited_added_and_removed_prompts_reach_prompts_csv(self):
        db = [_row("N-001", "고객이 고친 문장입니다"), _row("N-002", "빼버린 질문입니다", active=False),
              _row("CUSTOMER-ab12cd34", "고객이 더한 질문입니다")]
        seen = {}

        def fake_get(url, headers=None, params=None, timeout=None):
            seen.update(params)
            rows = [r for r in db if str(r["active"]).lower() == params["active"].split(".")[-1]]  # eq.true 흉내
            resp = mock.Mock(status_code=200)
            resp.json.return_value = rows
            return resp

        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(export_prompts, "_supabase_settings", return_value=("https://x.supabase.co", "k")), \
                mock.patch("requests.get", fake_get), \
                mock.patch.object(sys, "argv", ["export_prompts", "--brand", tmp]):
            export_prompts.main()
            with open(Path(tmp) / "prompts.csv", encoding="utf-8", newline="") as f:
                rows = list(csv.DictReader(f))
        self.assertEqual(seen["active"], "eq.true")
        self.assertEqual([r["prompt_id"] for r in rows], ["N-001", "CUSTOMER-ab12cd34"])
        self.assertEqual(rows[0]["prompt_text"], "고객이 고친 문장입니다")
        self.assertEqual(rows[1]["intent_source"], "CUSTOMER")


if __name__ == "__main__":
    unittest.main()
