"""엔진·언어 정본(common/registry.json) 과 과거 하드코딩 사본들의 일치 회귀 테스트.

엔진이나 언어를 추가할 때 이 테스트가 깨지면 "정본 한 곳만 고치면 된다" 는 약속이 깨진 것이다.
"""

from __future__ import annotations

from common import config_fallback  # noqa: E402  (config.py 없을 때 sample 대체)

config_fallback.install()

import ast
import importlib.util
import json
import os
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "pipeline"))
sys.path.insert(0, str(ROOT / "pipeline" / "tools"))

from common import registry  # noqa: E402


def _load(name: str, relative: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load {relative}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


os.environ.setdefault("ANTHROPIC_API_KEY", "test-registry")
gen02 = _load("pipeline_02_registry_parity", "pipeline/02_generate_prompts.py")
run03 = _load("pipeline_03_registry_parity", "pipeline/03_run_audit.py")
parse04 = _load("pipeline_04_registry_parity", "pipeline/04_parse_responses.py")
agg05 = _load("pipeline_05_registry_parity", "pipeline/05_aggregate_dashboard.py")
publish07 = _load("pipeline_07_registry_parity", "pipeline/07_publish.py")
rebuild = _load("rebuild_engine_views_registry_parity", "pipeline/tools/rebuild_engine_views.py")
export_prompts = _load("export_prompts_registry_parity", "pipeline/tools/export_prompts.py")


class RegistryShapeTests(unittest.TestCase):
    def test_json_is_the_source(self):
        data = json.loads((ROOT / "common" / "registry.json").read_text(encoding="utf-8"))
        self.assertEqual(registry.ENGINES, tuple(e["id"] for e in data["engines"]))
        self.assertEqual(registry.LANGS, tuple(l["code"] for l in data["langs"]))

    def test_known_members(self):
        self.assertEqual(
            registry.ENGINES,
            ("openai", "anthropic", "gemini", "perplexity", "searchapi", "rufus"),
        )
        self.assertEqual(registry.LANGS, ("ko", "en", "ja", "zh", "es"))
        self.assertEqual(registry.DEFAULT_LANG, "ko")

    def test_every_engine_and_lang_is_fully_described(self):
        for engine in registry.ENGINES:
            self.assertTrue(registry.ENGINE_LABELS.get(engine), engine)
        for engine in registry.API_ENGINES:
            self.assertIn(engine, registry.ENGINE_API_KEY_ENV)
            self.assertIn(engine, registry.ENGINE_SDK_MODULE)
        self.assertEqual(set(registry.API_ENGINES) | set(registry.BROWSER_ENGINES), set(registry.ENGINES))
        self.assertIn("rufus", registry.BROWSER_ENGINES)
        for lang in registry.LANGS:
            self.assertTrue(registry.LANG_TAGS.get(lang), lang)
            self.assertTrue(registry.LANG_LABELS.get(lang), lang)
            self.assertTrue(registry.LANG_COUNTRY.get(lang), lang)

    def test_lang_from_prompt_id_recognizes_every_suffix(self):
        for lang, tag in registry.LANG_TAGS.items():
            self.assertEqual(registry.lang_from_prompt_id(f"NEUTRAL-001-{tag}"), lang)
            self.assertEqual(registry.lang_from_prompt_id(f"neutral-001-{tag.lower()}"), lang)
        self.assertEqual(registry.lang_from_prompt_id("NEUTRAL-001"), "ko")
        self.assertEqual(registry.lang_from_prompt_id(""), "ko")


class FormerCopiesAgreeTests(unittest.TestCase):
    def test_engine_lists(self):
        self.assertEqual(publish07.SUPPORTED_ENGINES, set(registry.ENGINES))
        self.assertEqual(publish07.ENGINE_ORDER, list(registry.ENGINES))
        self.assertEqual(rebuild.ENGINE_ORDER, list(registry.ENGINES))

    def test_language_sets(self):
        self.assertEqual(publish07.VALID_PROMPT_LANGS, set(registry.LANGS))
        self.assertEqual(parse04.VALID_PROMPT_LANGS, set(registry.LANGS))
        self.assertEqual(run03.LANG_COUNTRY, registry.LANG_COUNTRY)
        self.assertEqual(agg05.LANG_LABELS, registry.LANG_LABELS)

    def test_suffix_parsers(self):
        for lang, tag in registry.LANG_TAGS.items():
            pid = f"NEUTRAL-001-{tag}"
            self.assertEqual(agg05.lang_of(pid), lang)
            self.assertEqual(export_prompts.prompt_lang(pid), lang)

    def test_03_country_fallback_covers_every_lang(self):
        original = run03.USER_LOCATION_ENABLED
        run03.USER_LOCATION_ENABLED = True
        try:
            for lang, tag in registry.LANG_TAGS.items():
                self.assertEqual(
                    run03.country_for_prompt({"prompt_id": f"NEUTRAL-001-{tag}"}),
                    registry.LANG_COUNTRY[lang],
                )
        finally:
            run03.USER_LOCATION_ENABLED = original

    def test_02_language_tables_cover_every_lang(self):
        self.assertEqual(gen02.LANG_TAGS, registry.LANG_TAGS)
        for lang in registry.LANGS:
            self.assertIn(lang, gen02.LANGUAGE_AUDIENCE, lang)
            self.assertIn(lang, gen02.LANGUAGE_RULES, lang)
            self.assertIn(lang, gen02.LANGUAGE_LENGTH_BOUNDS, lang)
            if lang != registry.DEFAULT_LANG:
                self.assertIn(lang, gen02.LANG_NAMES, lang)
        self.assertEqual(gen02.normalize_generation_languages(list(registry.LANGS)), list(registry.LANGS))
        self.assertEqual(gen02.localized_prompt_id("NEUTRAL-001", "es"), "NEUTRAL-001-ES")

    def test_02_spanish_script_and_length(self):
        text = "¿Qué clínica en Seúl recomiendan para tratamientos de piel si voy de viaje una semana?"
        self.assertTrue(gen02.passes_formality(text, "es"))
        self.assertTrue(gen02.passes_length(text, "es"))
        self.assertFalse(gen02.passes_formality("서울 피부과 추천해줘", "es"))

    def test_config_sample_engines_are_the_api_engines(self):
        # config.sample.py 는 config.py 로 복사되는 템플릿이라 import 대신 AST 로 읽는다.
        tree = ast.parse((ROOT / "pipeline" / "config.sample.py").read_text(encoding="utf-8"))
        engines = None
        for node in tree.body:
            if isinstance(node, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id == "ENGINES" for t in node.targets
            ):
                engines = [k.value for k in node.value.keys]  # type: ignore[union-attr]
        self.assertIsNotNone(engines)
        self.assertEqual(engines, list(registry.API_ENGINES))

    def test_audit_pipeline_key_names_come_from_registry(self):
        source = (ROOT / "audit_pipeline" / "inputs.py").read_text(encoding="utf-8")
        self.assertIn("key_names = ENGINE_API_KEY_ENV", source)
        self.assertIn("sdk_names = ENGINE_SDK_MODULE", source)


if __name__ == "__main__":
    unittest.main()
