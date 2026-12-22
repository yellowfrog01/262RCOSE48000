"""02 v9 — 언어 혼합 네이티브 생성·경쟁사 프로필·고객 인사이트 주입 단위 테스트."""
from __future__ import annotations

from common import config_fallback  # noqa: E402  (config.py 없을 때 sample 대체)

config_fallback.install()

import importlib.util
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))


def load_generator():
    spec = importlib.util.spec_from_file_location("gen02_lang", ROOT / "pipeline/02_generate_prompts.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules["gen02_lang"] = module
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


class TestLanguageMix(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.m = load_generator()

    def test_default_mix_is_korean_only(self):
        self.assertEqual(self.m.get_language_mix({}), {"ko": 1.0})

    def test_allocator_converges_to_weights(self):
        alloc = self.m.LanguageAllocator({"ko": 0.4, "ja": 0.4, "en": 0.2})
        total = {}
        for n in [3, 2] * 10:
            for lang, cnt in alloc.take(n).items():
                total[lang] = total.get(lang, 0) + cnt
        self.assertEqual(total, {"ko": 20, "ja": 20, "en": 10})

    def test_mix_and_localization_matrix_are_exclusive(self):
        with self.assertRaises(self.m.GenerationCompletenessError):
            self.m.get_language_mix({"language_mix": {"ja": 1}, "languages": ["ko", "en"]})

    def test_category_override(self):
        settings = {"language_mix_by_category": {"H2H": {"ko": 0.7, "en": 0.3}}}
        self.assertEqual(self.m.language_mix_for_category(settings, "H2H", {"ko": 1.0}), {"ko": 0.7, "en": 0.3})
        self.assertEqual(self.m.language_mix_for_category(settings, "NEUTRAL", {"ko": 1.0}), {"ko": 1.0})

    def test_filters_are_language_aware(self):
        m = self.m
        self.assertTrue(m.passes_question_form("ダウンタイムが少ない施術を教えて", "ja"))
        self.assertFalse(m.passes_question_form("これは施術です", "ja"))
        self.assertTrue(m.passes_question_form("Which Gangnam clinic does XERF", "en"))
        self.assertFalse(m.passes_question_form("Ultherapy is good.", "en"))
        self.assertTrue(m.passes_formality("料金表はありますか？", "ja"))
        self.assertFalse(m.passes_formality("Which 강남 clinic?", "en"))  # 한글 섞인 영어는 탈락
        self.assertFalse(m.passes_formality("알려주세요", "ko"))
        self.assertTrue(m.passes_length("I'm visiting Seoul in October, which Gangnam clinic does XERF?", "en"))

    def test_validation_accepts_mixed_base_languages_only_when_declared(self):
        m = self.m
        rows = [
            m.make_row(prompt_id=f"NEUTRAL-00{i}", category_code="NEUTRAL", subcategory="CAT",
                       prompt_text="x", target_competitor="", intent_id="i", intent_source="TEMPLATE", lang=lang)
            for i, lang in enumerate(["ko", "ja", "en"])
        ]
        ok = m.validate_generation_completeness(
            base_rows=rows, localized_rows=[], languages=["ko"], targets={"NEUTRAL": 3},
            base_languages=["ko", "ja", "en"],
        )
        self.assertTrue(ok["complete"])
        with self.assertRaises(m.GenerationCompletenessError):
            m.validate_generation_completeness(
                base_rows=rows, localized_rows=[], languages=["ko"], targets={"NEUTRAL": 3},
            )

    def test_competitor_profile_and_insight_reach_the_prompt(self):
        m = self.m
        brand = {
            "brand_name": "하늘결피부과", "brand_name_ja": "ハヌルギョル皮膚科",
            "competitors": [{"name": "FINE의원", "keywords": [], "profile": "신사역 5번 출구, 런던 지점"}],
            "customer_insight": ["환자는 '울프라임' 대신 '울쎄라'라고 부른다"],
        }
        rules = m.category_specific_rules_for("H2H", "FINE의원", m.competitor_profile_for(brand, "FINE의원"))
        self.assertIn("런던 지점", rules)
        self.assertEqual(m.category_specific_rules_for("NEUTRAL", "", "x"), "")
        msg = m.build_prompt_message(
            brand=brand, category_code="H2H", category_label="직접 비교", target_competitor="FINE의원",
            persona_desc="p", angle_hint="a",
            mention_rules=m.mention_rules_for("H2H", "하늘결피부과", "FINE의원", ["파인의원", "FINE Clinic"], ["FINE의원"], lang="ja"),
            count=3, category_specific_rules=rules, few_shot_block="", anti_example_block="", lang="ja",
        )
        self.assertIn("반드시 **일본어**", msg)
        self.assertIn("울쎄라", msg)
        self.assertIn("ハヌルギョル皮膚科", msg)
        self.assertTrue(msg.startswith("당신은 일본 소비자"))


if __name__ == "__main__":
    unittest.main()


class TestPersonaBoundLanguage(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.m = load_generator()

    def test_persona_mode_binds_language_to_speaker(self):
        m = self.m
        personas = m.get_personas({"personas": [
            {"id": "JA", "desc": "일본 거주 여행자", "langs": ["ja"], "weight": 40},
            {"id": "KO", "desc": "한국 직장인", "langs": ["ko"], "weight": 40},
            {"id": "EN", "desc": "영어권 방문자", "langs": ["en"], "weight": 20},
        ]})
        alloc = m.CellAllocator(personas, {"ko": 1.0})
        self.assertTrue(alloc.persona_mode)
        total = {}
        for n in [3, 2] * 10:
            for lang, cnt, block in alloc.take(n):
                total[lang] = total.get(lang, 0) + cnt
                # 페르소나 블록은 그 언어의 화자만 담는다
                if lang == "ja":
                    self.assertIn("일본 거주 여행자", block); self.assertNotIn("한국 직장인", block)
                if lang == "ko":
                    self.assertIn("한국 직장인", block); self.assertNotIn("일본 거주", block)
        self.assertEqual(total, {"ja": 20, "ko": 20, "en": 10})

    def test_without_persona_langs_falls_back_to_language_mix(self):
        m = self.m
        personas = m.get_personas({"personas": [{"id": "A", "desc": "아무나"}]})
        alloc = m.CellAllocator(personas, {"ko": 0.5, "ja": 0.5})
        self.assertFalse(alloc.persona_mode)
        langs = sorted(lang for lang, _, _ in alloc.take(2))
        self.assertEqual(langs, ["ja", "ko"])

    def test_make_row_has_prompt_text_ko_column(self):
        m = self.m
        self.assertIn("prompt_text_ko", m.PROMPT_OUTPUT_FIELDS)
        row = m.make_row(prompt_id="X", category_code="NEUTRAL", subcategory="CAT", prompt_text="ウルセラ",
                         target_competitor="", intent_id="X", intent_source="TEMPLATE", lang="ja", prompt_text_ko="울쎄라")
        self.assertEqual(row["prompt_text_ko"], "울쎄라")
