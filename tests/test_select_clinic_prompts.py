"""병원 측정 질문 30개 선별. 네트워크·유료 호출 없음."""
from __future__ import annotations

from common import config_fallback  # noqa: E402  (config.py 없을 때 sample 대체)

config_fallback.install()

import csv
import json
import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))

from pipeline.tools import select_clinic_prompts as sel  # noqa: E402
from promptgen import artifacts  # noqa: E402

AXES = ["effect", "value", "safety", "usability", "trust"]
# 서로 다른 문장이 되도록 (i%20, i%7) 두 낱말을 조합한다 — 선별이 토큰 자카드로 비슷한 질문을 거르기 때문.
W1 = ["감기", "야간", "주차", "검진", "예약", "주말", "설명", "대기", "초진", "동네",
      "가족", "직장인", "수액", "처방", "상담", "후기", "노인", "학생", "퇴근", "점심"]
W2 = ["친절", "깔끔", "조용", "넓은", "가까운", "꼼꼼", "빠른"]
FIELDS = ["prompt_id", "category_code", "category", "subcategory", "prompt_text",
          "target_competitor", "value_axis", "lang", "location_tier"]


OFFSET = {"NEUTRAL": 0, "BRAND_ONLY": 40, "COMP_ONLY": 60, "H2H": 80}


def make_pool(**counts):
    rows = []
    for code, count in counts.items():
        for i in range(count):
            k = i + OFFSET.get(code, 0)
            rows.append({
                "prompt_id": f"{code}_{i:03d}",
                "category_code": code,
                "category": code,
                "subcategory": "",
                "prompt_text": f"{code} {W1[k % 20]} {W2[k % 7]} 질문 {i}번 어디가 좋아요?",
                "target_competitor": f"경쟁{i % 3}" if code in {"H2H", "COMP_ONLY"} else "",
                "value_axis": AXES[i % len(AXES)],
                "lang": "ko",
                "location_tier": "강남구",
            })
    return rows


def write_pool(brand_dir: Path, rows):
    with (brand_dir / "prompts.csv").open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=FIELDS, quoting=csv.QUOTE_ALL)
        writer.writeheader()
        writer.writerows(rows)
    meta = artifacts._prompt_artifact_metadata(brand_dir / "prompts.csv")
    report = {"generation_input_hash": "HASH", "total_prompts": len(rows),
              "category_counts": dict(Counter(r["category_code"] for r in rows)),
              "usage": {"calls": 45}, **meta}
    (brand_dir / "prompt_generation_report.json").write_text(json.dumps(report), encoding="utf-8")


class SelectPromptsTests(unittest.TestCase):
    def test_selects_exact_mix_and_30_rows(self):
        rows = make_pool(NEUTRAL=27, BRAND_ONLY=9, COMP_ONLY=12, H2H=12)
        picked = sel.select_prompts(rows)
        self.assertEqual(len(picked), 30)
        self.assertEqual(sel.CLINIC_MIX, {"NEUTRAL": 20, "BRAND_ONLY": 4, "COMP_ONLY": 4, "H2H": 2})
        self.assertEqual(dict(Counter(r["category_code"] for r in picked)), sel.CLINIC_MIX)

    def test_diversifies_value_axes_and_keeps_order_stable(self):
        rows = make_pool(NEUTRAL=27, BRAND_ONLY=9, COMP_ONLY=12, H2H=12)
        picked = sel.select_prompts(rows)
        neutral = Counter(r["value_axis"] for r in picked if r["category_code"] == "NEUTRAL")
        self.assertEqual(set(neutral), set(AXES))
        self.assertLessEqual(max(neutral.values()) - min(neutral.values()), 1)
        h2h = [r["target_competitor"] for r in picked if r["category_code"] == "H2H"]
        self.assertEqual(len(set(h2h)), 2, "H2H 2개는 서로 다른 경쟁사")
        order = {r["prompt_id"]: i for i, r in enumerate(rows)}
        self.assertEqual([order[r["prompt_id"]] for r in picked],
                         sorted(order[r["prompt_id"]] for r in picked))
        self.assertEqual(picked, sel.select_prompts(rows))
        self.assertEqual(picked, sel.select_prompts(picked), "이미 고른 30개를 다시 돌려도 그대로")

    def test_keeps_every_column(self):
        rows = make_pool(NEUTRAL=27, BRAND_ONLY=9, COMP_ONLY=12, H2H=12)
        for row in rows:
            row["prompt_text_ko"] = "뜻"
        self.assertEqual(set(sel.select_prompts(rows)[0]), set(rows[0]))

    def test_shortage_in_category_backfills_from_neutral_and_reports(self):
        rows = make_pool(NEUTRAL=40, BRAND_ONLY=9)  # 경쟁사 0곳
        picked, report = sel.select_with_report(rows)
        self.assertEqual(len(picked), 30)
        counts = Counter(r["category_code"] for r in picked)
        self.assertEqual(counts, Counter({"NEUTRAL": 26, "BRAND_ONLY": 4}))
        self.assertEqual(report["backfilled"], {"COMP_ONLY": 4, "H2H": 2})
        self.assertEqual(report["selected_category_counts"], {"NEUTRAL": 26, "BRAND_ONLY": 4})
        self.assertEqual(report["total"], 30)
        self.assertEqual(report["pool_row_count"], 49)
        self.assertEqual(sel.select_prompts(picked), picked)

    def test_duplicate_texts_removed(self):
        rows = make_pool(NEUTRAL=27, BRAND_ONLY=9, COMP_ONLY=12, H2H=12)
        for i in range(10):
            rows[i + 1]["prompt_text"] = "  " + rows[0]["prompt_text"].replace(" ", "  ") + "\n"
        picked, report = sel.select_with_report(rows)
        keys = [sel.normalize_text(r["prompt_text"]) for r in picked]
        self.assertEqual(len(keys), len(set(keys)))
        self.assertEqual(report["duplicates_removed"], 10)

    def test_too_small_pool_is_reported_not_padded(self):
        picked, report = sel.select_with_report(make_pool(NEUTRAL=3))
        self.assertEqual(len(picked), 3)
        self.assertEqual(report["shortfall"], 27)


class RewriteArtifactsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.brand_dir = Path(tmp.name)

    def _read(self):
        with (self.brand_dir / "prompts.csv").open(encoding="utf-8", newline="") as handle:
            return list(csv.DictReader(handle))

    def test_rewrite_keeps_02_cache_contract(self):
        write_pool(self.brand_dir, make_pool(NEUTRAL=27, BRAND_ONLY=9, COMP_ONLY=12, H2H=12))
        sel.rewrite_brand_prompts(self.brand_dir)
        rows = self._read()
        self.assertEqual(len(rows), 30)
        report = json.loads((self.brand_dir / "prompt_generation_report.json").read_text(encoding="utf-8"))
        self.assertTrue(artifacts.generation_cache_hit(
            self.brand_dir / "prompts.csv", self.brand_dir / "prompt_generation_report.json", "HASH"))
        self.assertEqual(report["total_prompts"], 30)
        self.assertEqual(report["prompts_row_count"], 30)
        self.assertEqual(report["category_counts"], sel.CLINIC_MIX)
        self.assertEqual(report["clinic_selection"]["pool_row_count"], 60)
        self.assertEqual(report["usage"], {"calls": 45}, "비용 근거는 그대로")
        pool = self.brand_dir / "prompts_history" / "prompts_pool.csv"
        self.assertTrue(pool.exists())
        with pool.open(encoding="utf-8", newline="") as handle:
            self.assertEqual(len(list(csv.DictReader(handle))), 60)

    def test_rerun_is_byte_identical_and_keeps_the_pool(self):
        write_pool(self.brand_dir, make_pool(NEUTRAL=27, BRAND_ONLY=9, COMP_ONLY=12, H2H=12))
        sel.rewrite_brand_prompts(self.brand_dir)
        first = (self.brand_dir / "prompts.csv").read_bytes()
        sel.rewrite_brand_prompts(self.brand_dir)
        self.assertEqual((self.brand_dir / "prompts.csv").read_bytes(), first)
        with (self.brand_dir / "prompts_history" / "prompts_pool.csv").open(encoding="utf-8", newline="") as handle:
            self.assertEqual(len(list(csv.DictReader(handle))), 60)

    def test_short_pool_fails_without_touching_files(self):
        write_pool(self.brand_dir, make_pool(NEUTRAL=3))
        before = (self.brand_dir / "prompts.csv").read_bytes()
        with self.assertRaises(sel.SelectionError):
            sel.rewrite_brand_prompts(self.brand_dir)
        self.assertEqual((self.brand_dir / "prompts.csv").read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
