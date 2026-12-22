"""가치 축 정의·셀 플랜 계약 테스트 (docs/value_axes_redesign_plan_20260726.md)."""

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "pipeline"))

from value_axes import (  # noqa: E402
    DEFAULT_CATEGORY_RATIOS,
    UNIVERSAL_AXIS_IDS,
    ValueAxisConfigError,
    build_axis_cell_plan,
    bucket_vocab_by_axis,
    load_value_axes,
    match_axis_id,
)


def brand_with_axes(*axes, weights=None):
    config = {"value_axes": list(axes)}
    if weights is not None:
        config["value_axis_weights"] = weights
    return config


class TestLoadValueAxes(unittest.TestCase):
    def test_universal_pool_is_always_present(self):
        axes = load_value_axes({})
        self.assertEqual([a["id"] for a in axes], UNIVERSAL_AXIS_IDS)
        self.assertTrue(all(a["weight"] == 2 for a in axes))

    def test_brand_axes_append_after_universal(self):
        axes = load_value_axes(
            brand_with_axes(
                {"id": "ems_tech", "label": "EMS 기술", "weight": 3},
                weights={"value": 3},
            )
        )
        self.assertEqual(len(axes), 6)
        self.assertEqual(axes[-1]["id"], "ems_tech")
        self.assertEqual(axes[-1]["kind"], "brand")
        by_id = {a["id"]: a for a in axes}
        self.assertEqual(by_id["value"]["weight"], 3)

    def test_invalid_axes_fail_closed(self):
        # 보편 축 id 충돌
        with self.assertRaises(ValueAxisConfigError):
            load_value_axes(brand_with_axes({"id": "safety", "label": "안전"}))
        # 슬러그 형식 위반
        with self.assertRaises(ValueAxisConfigError):
            load_value_axes(brand_with_axes({"id": "EMS-Tech", "label": "기술"}))
        # 라벨 누락
        with self.assertRaises(ValueAxisConfigError):
            load_value_axes(brand_with_axes({"id": "ems_tech"}))
        # 중복 id
        with self.assertRaises(ValueAxisConfigError):
            load_value_axes(
                brand_with_axes(
                    {"id": "ems_tech", "label": "기술"},
                    {"id": "ems_tech", "label": "기술2"},
                )
            )


class TestCellPlan(unittest.TestCase):
    def axes(self, brand_axis_count=3):
        brand_axes = [
            {"id": f"brand_axis_{i}", "label": f"브랜드축{i}", "weight": 3}
            for i in range(1, brand_axis_count + 1)
        ]
        return load_value_axes({"value_axes": brand_axes})

    def test_fixed_ratios_at_100(self):
        # 고정 비율(2026-09-02 합의): NEUTRAL 45 / H2H 20 / COMP_ONLY 20 / BRAND_ONLY 15
        plan = build_axis_cell_plan(self.axes(), ["A사", "B사"], {})
        summary = plan["summary"]
        self.assertEqual(summary["total"], 100)
        self.assertEqual(summary["by_category"]["NEUTRAL"], 45)
        self.assertEqual(summary["by_category"]["BRAND_ONLY"], 15)
        self.assertEqual(summary["by_category"]["H2H"], 20)
        self.assertEqual(summary["by_category"]["COMP_ONLY"], 20)
        # 균등 배분 후 나머지는 weight 높은 브랜드 축 NEUTRAL부터 보강된다
        neutral_by_axis = {
            c["axis_id"]: c["count"]
            for c in plan["cells"]
            if c["category_code"] == "NEUTRAL"
        }
        self.assertGreater(neutral_by_axis["brand_axis_1"], neutral_by_axis["trust"])
        self.assertEqual(sum(neutral_by_axis.values()), 45)

    def test_every_cell_has_axis_and_exposure(self):
        plan = build_axis_cell_plan(self.axes(), ["A사"], {})
        for cell in plan["cells"]:
            self.assertIn(cell["kb_exposure"], ("none", "brand"))
            self.assertTrue(cell["axis_id"])
        # 보편 축의 NEUTRAL 셀은 KB 미노출, BRAND_ONLY는 항상 노출
        exposures = {
            (c["category_code"], c["axis_id"]): c["kb_exposure"] for c in plan["cells"]
        }
        self.assertEqual(exposures[("NEUTRAL", "effect")], "none")
        self.assertEqual(exposures[("NEUTRAL", "brand_axis_1")], "brand")
        self.assertEqual(exposures[("BRAND_ONLY", "effect")], "brand")

    def test_many_competitors_do_not_shrink_neutral(self):
        # 핵심 계약: 경쟁사가 많아도 카테고리 예산은 고정 — 중립이 쪼그라들지 않는다.
        plan = build_axis_cell_plan(self.axes(), ["A", "B", "C", "D", "E"], {})
        summary = plan["summary"]
        self.assertEqual(summary["total"], 100)
        self.assertEqual(summary["by_category"]["NEUTRAL"], 45)
        self.assertEqual(summary["by_category"]["H2H"], summary["by_category"]["COMP_ONLY"])
        self.assertLess(summary["by_category"]["BRAND_ONLY"], summary["by_category"]["H2H"])
        # 경쟁 예산은 weight 상위(브랜드) 축부터 배분된다
        h2h_axes = {c["axis_id"] for c in plan["cells"] if c["category_code"] == "H2H"}
        self.assertIn("brand_axis_1", h2h_axes)

    def test_no_competitors_absorbs_budget_into_neutral(self):
        plan = build_axis_cell_plan(self.axes(), [], {})
        summary = plan["summary"]
        self.assertEqual(summary["total"], 100)
        self.assertEqual(summary["by_category"]["NEUTRAL"], 85)
        self.assertNotIn("H2H", summary["by_category"])

    def test_invalid_config_fails_loudly(self):
        # 비율 원칙을 깨는 오버라이드는 명시적으로 실패한다 (조용한 보정 금지)
        with self.assertRaises(ValueAxisConfigError):
            build_axis_cell_plan(
                self.axes(), ["A"],
                {"category_ratios": {"NEUTRAL": 45, "H2H": 25, "COMP_ONLY": 20, "BRAND_ONLY": 10}},
            )
        with self.assertRaises(ValueAxisConfigError):
            build_axis_cell_plan(
                self.axes(), ["A"],
                {"category_ratios": {"NEUTRAL": 20, "H2H": 30, "COMP_ONLY": 30, "BRAND_ONLY": 20}},
            )
        # 총량이 축 수 대비 너무 작으면 실패
        with self.assertRaises(ValueAxisConfigError):
            build_axis_cell_plan(self.axes(), ["A"], {"total_prompts": 10})
        # 기본 비율 자체가 원칙을 만족하는지 회귀 가드
        self.assertEqual(DEFAULT_CATEGORY_RATIOS["H2H"], DEFAULT_CATEGORY_RATIOS["COMP_ONLY"])
        self.assertGreater(DEFAULT_CATEGORY_RATIOS["NEUTRAL"], DEFAULT_CATEGORY_RATIOS["H2H"])
        self.assertLess(DEFAULT_CATEGORY_RATIOS["BRAND_ONLY"], DEFAULT_CATEGORY_RATIOS["H2H"])


class TestAxisMatching(unittest.TestCase):
    def test_match_axis_by_keywords(self):
        axes = load_value_axes({})
        self.assertEqual(match_axis_id("가성비 좋은 제품 예산 30만원", axes), "value")
        self.assertEqual(match_axis_id("부작용 없이 안전 인증 받은", axes), "safety")
        self.assertIsNone(match_axis_id("전혀 무관한 문장", axes))

    def test_bucket_vocab(self):
        axes = load_value_axes({})
        buckets = bucket_vocab_by_axis(["가성비", "소음", "후기", "무관어"], axes)
        self.assertIn("가성비", buckets["value"])
        self.assertIn("소음", buckets["usability"])
        self.assertIn("후기", buckets["trust"])
        self.assertNotIn("무관어", sum(buckets.values(), []))


if __name__ == "__main__":
    unittest.main()
