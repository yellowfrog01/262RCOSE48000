"""병원 질문 품질 규칙(시범 QA 2026-11-07 B6~B13). 유료 호출 없음 — LLM 은 promptgen.runtime.call_llm 을 가짜로.

픽스처 문장은 첫 시범(강남 피부과 하늘결피부과)에서 실제로 나온 나쁜 질문들이다.
"""
from __future__ import annotations

from common import config_fallback  # noqa: E402  (config.py 없을 때 sample 대체)

config_fallback.install()

import contextlib
import csv
import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))
spec = importlib.util.spec_from_file_location("pipeline_02_clinic_rules", ROOT / "pipeline/02_generate_prompts.py")
generator = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = generator
spec.loader.exec_module(generator)

from promptgen import clinic, generation, runtime, settings, trend_vocab  # noqa: E402
from pipeline.tools import select_clinic_prompts as sel  # noqa: E402

BRAND = {
    "brand_slug": "c_e825762d",
    "brand_name": "하늘결피부과",
    "brand_keywords": ["하늘결피부과"],
    "product_category": "피부과",
    "prompt_domain": "clinic",
    "differentiators": ["대표 시술 세르프(XERF) 리프팅", "신논현·강남역 가까운 위치"],
    "location_tiers": [{"name": "서울 강남구", "type": "district", "weight": 8}],
    "competitors": [{"name": "온유의원", "keywords": []}],
}
GENERIC = {"brand_name": "예시브랜드", "product_category": "골프 거리측정기", "competitors": []}


def violations(text, **kw):
    return clinic.row_violations(text, **kw)


class AgeTests(unittest.TestCase):  # B6
    def test_age_without_persona_evidence_is_rejected(self):
        for text in ("40대인데 리프팅 잘하는 피부과 어디야?", "40대 직장인인데 강남역 근처 피부과 추천해줘"):
            self.assertIn("age_unsupported", violations(text), text)

    def test_age_backed_by_persona_passes(self):
        ages = clinic.allowed_ages({"personas": [{"desc": "30~40대 직장 여성"}]})
        self.assertEqual(ages, frozenset({30, 40}))
        self.assertNotIn("age_unsupported", violations("40대인데 리프팅 잘하는 피부과 어디야?", ages=ages))
        self.assertIn("age_unsupported", violations("50대인데 리프팅 잘하는 피부과 어디야?", ages=ages))

    def test_clinic_default_personas_have_no_age_and_generic_is_unchanged(self):
        personas = settings.get_personas({"prompt_domain": "clinic"})
        self.assertEqual(personas, clinic.CLINIC_DEFAULT_PERSONAS)
        self.assertFalse(any(clinic.mentioned_ages(p["desc"]) for p in personas))
        self.assertEqual(settings.get_personas(GENERIC), settings.DEFAULT_PERSONAS)

    def test_selection_caps_age_mentions_at_20_percent(self):
        brand = dict(BRAND, personas=[{"desc": "40대 직장인"}])
        rows = _pool(NEUTRAL=[f"40대인데 {w} {v} 피부과 어디야?" for w, v in _pairs(20)]
                     + [f"{w} {v} 피부과 처음 가보려는데 어디가 괜찮아?" for w, v in _pairs(20, 20)],
                     BRAND_ONLY=4, COMP_ONLY=4, H2H=2)
        picked, report = sel.select_with_report(rows, brand=brand)
        self.assertEqual(len(picked), 30)
        self.assertLessEqual(report["age_rows"], 6)


class FocusTests(unittest.TestCase):  # B7
    def test_focus_comes_from_selected_strengths(self):
        focus = clinic.clinic_focus(BRAND)
        self.assertEqual(focus["treatments"], [["세르프", "XERF"]])
        self.assertEqual(focus["places"], [["신논현역", "신논현"], ["강남역"]])
        self.assertTrue(clinic.mentions_any("XERF 받으려는데 어디가 잘해?", focus["treatments"]))
        self.assertFalse(clinic.mentions_any("강남구 피부과 어디야?", focus["places"]), "'강남구'는 '강남역'이 아니다")

    def test_context_block_puts_strengths_in_the_prompt(self):
        block = clinic.clinic_context_block(BRAND, "NEUTRAL")
        for term in ("세르프", "신논현역", "강남역", "나이(○○대·○○살)를 넣지 말 것"):
            self.assertIn(term, block)
        self.assertNotIn("대표 시술", clinic.clinic_context_block(BRAND, "COMP_ONLY"))

    def test_selection_swaps_in_focus_rows_to_20_percent(self):
        plain = [f"{w} {v} 피부과 처음 가보려는데 어디가 괜찮아?" for w, v in _pairs(30)]
        treat = [f"세르프 {w} {v} 잘하는 곳 있어?" for w, v in _pairs(8, 30)]
        place = [f"신논현역 {w} {v} 들를 피부과 있어?" for w, v in _pairs(8, 38)]
        rows = _pool(NEUTRAL=plain + treat + place, BRAND_ONLY=4, COMP_ONLY=4, H2H=2)
        picked, report = sel.select_with_report(rows, brand=BRAND)
        self.assertEqual(Counter(r["category_code"] for r in picked), Counter(sel.CLINIC_MIX))
        focus = clinic.clinic_focus(BRAND)
        self.assertGreaterEqual(sum(clinic.mentions_any(r["prompt_text"], focus["treatments"]) for r in picked), 6)
        self.assertGreaterEqual(sum(clinic.mentions_any(r["prompt_text"], focus["places"]) for r in picked), 6)
        self.assertEqual(report["focus_shortfall"], {})

    def test_selection_reports_focus_shortfall_when_pool_lacks_it(self):
        rows = _pool(NEUTRAL=[f"{w} {v} 피부과 처음 가보려는데 어디가 괜찮아?" for w, v in _pairs(30)],
                     BRAND_ONLY=4, COMP_ONLY=4, H2H=2)
        _picked, report = sel.select_with_report(rows, brand=BRAND)
        self.assertEqual(report["focus_shortfall"], {"treatments": 6, "places": 6})


class ProductVocabTests(unittest.TestCase):  # B8
    def test_shopping_words_rejected(self):
        for text in ("피부과 제품 뭐가 있을까?", "강남역 근처에서 리프팅 제품 추천해줘", "AS 깔끔한 곳 어디야?"):
            self.assertIn("product_vocab", violations(text), text)
        self.assertEqual(violations("주름살 만 신경 쓰이는데 강남역 근처 피부과 어디가 잘해?"), [])
        self.assertEqual(violations("정품 정량 확인되는 피부과 있어?"), [], "정품 정량은 병원에서도 실제로 묻는다")

    def test_clinic_prompt_uses_clinic_template_and_generic_is_unchanged(self):
        def message(brand, code="NEUTRAL"):
            return generation.build_prompt_message(
                brand=brand, category_code=code, category_label="중립", target_competitor="",
                persona_desc="", angle_hint="각도", mention_rules="규칙", count=5,
                category_specific_rules="", few_shot_block="", anti_example_block="",
            )
        clinic_msg = message(BRAND)
        self.assertIn("병원을 고르기 전에", clinic_msg)
        self.assertIn("=== 이 병원 정보와 추가 규칙 ===", clinic_msg)
        self.assertNotIn("예산 30만원", clinic_msg)
        generic_msg = message(GENERIC)
        self.assertIn("소비자가 ChatGPT에 직접 입력할 법한", generic_msg)
        self.assertNotIn("이 병원 정보", generic_msg)

    def test_clinic_barriers_and_axis_wording_have_no_shopping_words(self):
        barriers = trend_vocab.load_barriers({"prompt_domain": "clinic"})
        self.assertEqual([b["barrier_key"] for b in barriers], [k for k, _ in clinic.CLINIC_BARRIER_TEMPLATES])
        self.assertIn("DELIVERY", [b["barrier_key"] for b in trend_vocab.load_barriers(GENERIC)])
        axes = clinic.apply_clinic_axis_focus([{"id": "trust", "kind": "universal", "question_focus": "AS·교환"}])
        self.assertEqual(clinic.row_violations(axes[0]["question_focus"]).count("product_vocab"), 1,
                         "축 문구는 쇼핑 어휘를 금지어로만 언급")
        for angle in clinic.CLINIC_NEUTRAL_ANGLES.values():
            self.assertNotIn("살지", angle)


class DistrictTests(unittest.TestCase):  # B9
    def test_full_admin_name_rejected_colloquial_ok(self):
        self.assertIn("admin_fullname", violations("서울 강남구에서 세르프 잘하는 곳 있어?"))
        self.assertIn("admin_fullname", violations("서울시 강남구 피부과 추천해줘"))
        self.assertEqual(violations("강남역 근처에서 세르프 잘하는 피부과 어디야?"), [])

    def test_location_instruction_uses_spoken_names(self):
        text = clinic.clinic_location_instruction(BRAND, "서울 강남구")
        self.assertIn("'신논현역 근처'", text)
        self.assertIn("'강남 근처'", text.replace("'강남에서'", "'강남 근처'"))
        self.assertIn("통째로 쓰지 말 것", text)
        self.assertEqual(clinic.colloquial_place("서울 강남구"), "강남")
        self.assertEqual(clinic.clinic_location_instruction(BRAND, ""), "")

    def test_selection_caps_district_mentions(self):
        rows = _pool(NEUTRAL=[f"강남구 {w} {v} 피부과 어디야?" for w, v in _pairs(20)]
                     + [f"{w} {v} 피부과 처음 가보려는데 어디가 괜찮아?" for w, v in _pairs(20, 20)],
                     BRAND_ONLY=4, COMP_ONLY=4, H2H=2)
        picked, report = sel.select_with_report(rows, brand=BRAND)
        self.assertEqual(len(picked), 30)
        self.assertLessEqual(report["district_rows"], 6)


class SimilarityTests(unittest.TestCase):  # B10
    PILOT = [
        "40대인데 리프팅 효과 좋은 서울 강남구 피부과 어디야?",
        "40대 직장인인데 서울 강남구에서 리프팅 효과 좋은 곳 추천해줘",
    ]

    def test_token_jaccard_catches_reworded_repeat(self):
        stop = clinic.category_stopwords(BRAND)
        a, b = (clinic.content_tokens(t, stop) for t in self.PILOT)
        self.assertGreaterEqual(clinic.token_jaccard(a, b), clinic.NEAR_DUP_TOKEN_JACCARD)
        other = clinic.content_tokens("퇴근하고 들를 수 있는 신논현역 근처 피부과 있어?", stop)
        self.assertLess(clinic.token_jaccard(a, other), clinic.NEAR_DUP_TOKEN_JACCARD)

    def test_guard_drops_similar_and_generate_batch_refills(self):
        guard = clinic.ClinicGuard(dict(BRAND, personas=[{"desc": "40대 직장인"}]))
        repeat = ["40대인데 리프팅 효과 좋은 강남역 근처 피부과 어디야?",
                  "40대 직장인인데 강남역에서 리프팅 효과 좋은 곳 추천해줘"]
        replies = iter([
            "\n".join(repeat + ["강남역 근처에서 다닐 만한 피부과 제품 뭐가 있을까?"]),
            "\n".join(["퇴근하고 들를 수 있는 신논현역 근처 피부과 있어?", "세르프 상담을 꼼꼼하게 해주는 신논현 피부과 어디야?"]),
        ])
        with mock.patch.object(runtime, "call_llm", side_effect=lambda *a, **k: next(replies)), \
                contextlib.redirect_stdout(io.StringIO()):
            out = generation.generate_batch(
                None, BRAND, category_code="NEUTRAL", target_count=3, angle_hint="각도", mention_rules="",
                persona_desc="", target_competitor="", category_specific_rules="", label_for_log="t",
                brand_tokens=["하늘결피부과"], all_competitor_tokens=["온유의원"], target_competitor_tokens=[],
                few_shot_examples=[], anti_examples=[],
                extra_check=guard.checker(category_code="NEUTRAL", subcategory="CAT"),
            )
        self.assertEqual(out["prompts"], [repeat[0], "퇴근하고 들를 수 있는 신논현역 근처 피부과 있어?",
                                          "세르프 상담을 꼼꼼하게 해주는 신논현 피부과 어디야?"])
        self.assertEqual(out["drops"]["rule"], 2)
        self.assertEqual(guard.rejected, {"near_duplicate": 1, "product_vocab": 1})

    def test_generic_filters_unchanged_without_check(self):
        result = generation.apply_filters(
            ["30대 직장인인데 거리측정기 제품 뭐가 좋아?"], "NEUTRAL", [], [], [],
        )
        self.assertEqual(result["survivors"], ["30대 직장인인데 거리측정기 제품 뭐가 좋아?"])
        self.assertEqual(result["drops"]["rule"], 0)


class CompetitorStoryTests(unittest.TestCase):  # B11
    def test_unfounded_negative_story_rejected(self):
        for text in (
            "온유의원 6개월 받았는데 큰 변화 없어서 다른 피부과 찾고 있어. 어디가 좋아?",
            "온유의원은 인증받은 장비인지 확실치 않아서 다른 데 알아보는데 어디가 있어?",
            "온유의원 다녀왔는데 불친절해서 다른 데 가려고. 강남역 근처 어디 있어?",
        ):
            self.assertIn("competitor_story", violations(text, category_code="COMP_ONLY"), text)

    def test_neutral_comparison_passes(self):
        self.assertEqual(
            violations("온유의원 알아보는 중인데 비슷하게 상담 꼼꼼한 피부과 또 어디 있어?", category_code="COMP_ONLY"), [])

    def test_clinic_comp_only_rules_do_not_ask_for_visit_stories(self):
        text = generation.category_specific_rules_for("COMP_ONLY", "온유의원", "필러 위주", clinic=True)
        self.assertNotIn("다녀온 사람", text)
        self.assertIn("지어내지 말 것", text)
        self.assertIn("다녀온 사람", generation.category_specific_rules_for("COMP_ONLY", "X", "특성"))


class LanguageTests(unittest.TestCase):  # B12
    def test_english_text_marked_ko_is_rejected(self):
        text = "Which clinic near Gangnam station is good for XERF lifting?"
        self.assertIn("lang_mismatch", violations(text, lang="ko"))
        self.assertNotIn("lang_mismatch", violations(text, lang="en"))
        self.assertEqual(violations("XERF 리프팅 강남역 근처 어디가 잘해?", lang="ko"), [])

    def test_selection_drops_mislabelled_row(self):
        rows = _pool(NEUTRAL=[f"{w} {v} 피부과 처음 가보려는데 어디가 괜찮아?" for w, v in _pairs(25)],
                     BRAND_ONLY=4, COMP_ONLY=4, H2H=2)
        rows[0]["prompt_text"] = "Which clinic near Gangnam station is good for XERF lifting?"
        picked, report = sel.select_with_report(rows, brand=BRAND)
        self.assertNotIn(rows[0], picked)
        self.assertEqual(report["rule_rejections"], {"lang_mismatch": 1})


class PriceAndSubcategoryTests(unittest.TestCase):  # B13
    def test_invented_price_rejected(self):
        for text in ("리프팅 50만원대로 받을 수 있는 피부과 있어?", "100만원 이내로 세르프 되는 곳 어디야?",
                     "세르프 오십만 원 정도면 어디가 괜찮아?"):
            self.assertIn("invented_price", violations(text, category_code="NEUTRAL", subcategory="PRC"), text)
        self.assertEqual(violations("가격표 공개된 강남역 피부과 어디 있어?", category_code="NEUTRAL", subcategory="PRC"), [])

    def test_subcategory_must_match_content(self):
        self.assertIn("subcategory_mismatch", violations(
            "후기 좋은 피부과 중에 비용 부담 적은 곳 어디야?", category_code="NEUTRAL", subcategory="TRUST"))
        self.assertIn("subcategory_mismatch", violations(
            "강남역 근처 피부과 어디가 잘해?", category_code="NEUTRAL", subcategory="TREND"))
        self.assertIn("subcategory_mismatch", violations(
            "강남역 근처 피부과 어디가 잘해?", category_code="NEUTRAL", subcategory="PRC"))
        self.assertEqual(violations(
            "요즘 강남역 근처에서 많이들 가는 피부과 어디야?", category_code="NEUTRAL", subcategory="TREND"), [])

    def test_value_axis_cells_use_price_style_only(self):
        self.assertEqual({clinic.clinic_style_for("value", i) for i in range(10)}, {"PRC"})
        self.assertNotIn("PRC", {clinic.clinic_style_for("trust", i) for i in range(10)})


class ClinicGenerationRunTests(unittest.TestCase):
    """02 main 전체 경로 — 검사 콜백이 모든 배치에 꽂히고, 대표 시술·역이 모자라면 보충한다."""

    def tearDown(self):
        runtime.GEN_ATTEMPT_REPORT = None

    def test_every_batch_gets_guard_and_focus_is_supplemented(self):
        calls = []
        counter = Counter()

        def batch(client, brand, *, category_code, target_count, lang="ko", **kwargs):
            calls.append((category_code, kwargs.get("label_for_log", ""), kwargs.get("extra_check")))
            label = kwargs.get("label_for_log", "")
            style = label.rsplit("/", 1)[-1]
            signal = {"PRC": "비용 안내", "TREND": "요즘", "DEC": "한 곳만"}.get(style, "")
            focus = "세르프" if "대표 시술" in label else ("신논현역" if "가까운 역" in label else "")
            out = []
            for _ in range(target_count):
                counter["n"] += 1
                n = counter["n"]
                out.append(f"{focus} {_W1[n % 20]} {_W2[n % 7]} {signal} {n}번 {category_code} 어디가 괜찮아?".strip())
            return {"prompts": out, "drops": {}}

        with tempfile.TemporaryDirectory() as tmp:
            brand_dir = Path(tmp) / "c_e825762d"
            brand_dir.mkdir()
            cfg = dict(BRAND, competitors=[], audit_settings={"total_prompts": 60, "allow_no_competitors": True})
            path = brand_dir / "brand_config.json"
            path.write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
            env = {k: v for k, v in os.environ.items() if not k.startswith("SUPABASE")}
            env.update({"ANTHROPIC_API_KEY": "sk-ant-test", "SUPABASE_URL": "", "SUPABASE_SERVICE_ROLE_KEY": ""})
            out = io.StringIO()
            with mock.patch.dict(os.environ, env, clear=True), \
                    mock.patch.object(sys, "argv", ["02", "--brand", str(path), "--budget-usd", "1000"]), \
                    mock.patch.object(generator, "generate_batch", batch), \
                    mock.patch.object(generator, "load_brand_config",
                                      lambda p: json.loads(Path(p).read_text(encoding="utf-8"))), \
                    contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                self.assertEqual(generator.main(), 0, out.getvalue())
            with (brand_dir / "prompts.csv").open(encoding="utf-8", newline="") as handle:
                rows = list(csv.DictReader(handle))
            report = json.loads((brand_dir / "prompt_generation_report.json").read_text(encoding="utf-8"))
            selection = sel.rewrite_brand_prompts(brand_dir)["clinic_selection"]

        self.assertTrue(all(check is not None for _code, _label, check in calls), "모든 배치에 병원 검사")
        supplements = [(label, check) for _code, label, check in calls if label.startswith("보충/")]
        self.assertEqual([label for label, _ in supplements], ["보충/대표 시술", "보충/가까운 역·동네"])
        self.assertEqual(supplements[0][1]("강남역 근처 피부과 처음 가보려는데 어디가 괜찮아?", "ko"), "missing_focus")
        focus = clinic.clinic_focus(BRAND)
        self.assertGreaterEqual(sum(clinic.mentions_any(r["prompt_text"], focus["treatments"]) for r in rows), 8)
        self.assertIn("clinic_guard", report)
        neutral_styles = Counter(r["subcategory"] for r in rows if r["category_code"] == "NEUTRAL")
        prc_axes = {r["value_axis"] for r in rows if r["subcategory"] == "PRC"}
        self.assertEqual(prc_axes, {"value"}, "가격 스타일은 가격 축에만")
        self.assertGreater(neutral_styles["PRC"], 0)
        self.assertEqual(selection["total"], 30)
        self.assertEqual(selection["focus_shortfall"], {})


_W1 = ["감기", "야간", "주차", "검진", "예약", "주말", "설명", "대기", "초진", "동네",
       "가족", "직장인", "수액", "처방", "상담", "후기", "노인", "학생", "퇴근", "점심"]
_W2 = ["친절", "깔끔", "조용", "넓은", "가까운", "꼼꼼", "빠른"]


def _pairs(count, start=0):
    return [(_W1[k % 20], _W2[k % 7]) for k in range(start, start + count)]


def _pool(NEUTRAL, BRAND_ONLY=0, COMP_ONLY=0, H2H=0):
    rows = []
    for i, text in enumerate(NEUTRAL):
        rows.append(_row(f"NEUTRAL-{i:03d}", "NEUTRAL", text, axis=["effect", "safety", "usability", "trust"][i % 4],
                         subcategory="CAT"))
    for code, count, offset in (("BRAND_ONLY", BRAND_ONLY, 100), ("COMP_ONLY", COMP_ONLY, 110), ("H2H", H2H, 120)):
        for i in range(count):
            w, v = _pairs(1, offset + i)[0]
            name = {"BRAND_ONLY": "하늘결피부과", "COMP_ONLY": "온유의원", "H2H": "하늘결피부과랑 온유의원"}[code]
            rows.append(_row(f"{code}-{i:03d}", code, f"{name} {w} {v} 상담 어디가 나아?",
                             competitor="온유의원" if code != "BRAND_ONLY" else ""))
    return rows


def _row(pid, code, text, *, axis="effect", subcategory="", competitor=""):
    return {"prompt_id": pid, "category_code": code, "category": code, "subcategory": subcategory,
            "prompt_text": text, "target_competitor": competitor, "value_axis": axis, "lang": "ko",
            "location_tier": "서울 강남구"}


if __name__ == "__main__":
    unittest.main()
