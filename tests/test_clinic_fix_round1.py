"""리뷰 1차 수정: 공유 호스트 소유 판정, 180콜 고정, value_axis 왕복."""
from __future__ import annotations

from common import config_fallback  # noqa: E402

config_fallback.install()

import contextlib
import csv
import importlib.util
import io
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))

from common.shared_hosts import SHARED_HOSTS, is_shared_host, owned_prefix_from_url, url_matches_prefix  # noqa: E402

import _brandcfg  # noqa: E402


def _load(name, rel):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


audit = _load("pipeline_03_fix_round1", "pipeline/03_run_audit.py")
parser = _load("pipeline_04_fix_round1", "pipeline/04_parse_responses.py")
export_prompts = _load("export_prompts_fix_round1", "pipeline/tools/export_prompts.py")

ENGINES = ["openai", "gemini", "searchapi"]
SETTINGS = {"repeat_count": 2, "category_repeat_count": {"*": 2}, "secondary_sample_size": 0}
MIX = {"NEUTRAL": 20, "BRAND_ONLY": 4, "COMP_ONLY": 4, "H2H": 2}


def thirty_prompts():
    return [
        {"prompt_id": f"{code}_{i}", "category_code": code, "prompt_text": f"{code} {i}", "subcategory": "", "lang": "ko"}
        for code, count in MIX.items() for i in range(count)
    ]


class SharedHostOwnershipTests(unittest.TestCase):
    def test_prefix_is_exact_about_the_blog(self):
        prefix = owned_prefix_from_url("https://blog.naver.com/clinic")
        self.assertEqual(prefix, "blog.naver.com/clinic")
        for own in ("https://blog.naver.com/clinic/223", "https://m.blog.naver.com/Clinic/223",
                    "https://blog.naver.com/PostView.naver?blogId=clinic&logNo=1"):
            self.assertTrue(url_matches_prefix(own, prefix), own)
        for other in ("https://blog.naver.com/other/223", "https://blog.naver.com/clinic2/1",
                      "https://blog.naver.com/PostView.naver?blogId=other&logNo=1", "https://clinic.example/clinic"):
            self.assertFalse(url_matches_prefix(other, prefix), other)

    def test_own_host_is_not_a_prefix(self):
        self.assertIsNone(owned_prefix_from_url("https://clinic.example/about"))
        self.assertIsNone(owned_prefix_from_url("https://blog.naver.com/"))

    def test_04_owned_only_for_own_blog(self):
        domains = parser.get_official_domains({"owned_url_prefixes": ["blog.naver.com/clinic"], "official_domains": []})
        self.assertTrue(parser._is_owned_url("https://blog.naver.com/clinic/1", domains))
        self.assertFalse(parser._is_owned_url("https://blog.naver.com/other/1", domains))

    def test_04_ignores_a_bare_shared_host_and_keeps_normal_domains(self):
        self.assertFalse(parser._is_owned_url("https://blog.naver.com/other/1", ["blog.naver.com"]))
        self.assertTrue(parser._is_owned_url("https://www.clinic.example/a", ["clinic.example"]))
        self.assertTrue(parser._is_owned_url("https://sub.clinic.example/a", ["clinic.example"]))

    def test_db_row_never_makes_a_shared_host_official(self):
        brand = {}
        _brandcfg._apply_brand_row(
            brand, {"name": "예시의원", "brand_url": "https://blog.naver.com/clinic", "domains": ["blog.naver.com"]}, {})
        self.assertEqual(brand["official_domains"], [])
        self.assertNotIn("brand_url", brand)
        self.assertEqual(brand["owned_url_prefixes"], ["blog.naver.com/clinic"])

    def test_normal_site_row_is_unchanged(self):
        brand = {}
        _brandcfg._apply_brand_row(
            brand, {"name": "예시의원", "brand_url": "https://clinic.example/", "domains": ["clinic.example"]}, {})
        self.assertEqual(brand["official_domains"], ["clinic.example"])
        self.assertEqual(brand["brand_url"], "clinic.example")
        self.assertNotIn("owned_url_prefixes", brand)

    def test_host_list_matches_dashboard(self):
        source = (ROOT / "dashboard/lib/brands/shared-hosts.ts").read_text(encoding="utf-8")
        block = re.search(r"SHARED_HOSTS = \[(.*?)\]", source, re.S).group(1)
        self.assertEqual(set(re.findall(r'"([^"]+)"', block)), set(SHARED_HOSTS))
        self.assertTrue(is_shared_host("m.blog.naver.com"))


class ClinicCallPlanTests(unittest.TestCase):
    def test_real_plan_is_exactly_180_and_max_calls_truncates_nothing(self):
        tasks, meta = audit.build_call_plan(thirty_prompts(), ENGINES, "openai", 2, SETTINGS)
        self.assertEqual(len(tasks), 180)
        for engine in ENGINES:
            self.assertEqual(meta["engines"][engine]["planned_calls"], 60)
        self.assertEqual(len(tasks[:180]), len(tasks))
        self.assertEqual(sum(1 for t in tasks if t[0] not in ENGINES), 0)

    def test_filter_drops_other_enabled_engines(self):
        self.assertIn("anthropic", audit._ENGINES_CFG, "sample 에 켜진 다른 엔진이 있어야 이 시험이 의미 있다")
        env = {"OPENAI_API_KEY": "k", "GEMINI_API_KEY": "k", "GOOGLE_API_KEY": "k", "SEARCHAPI_API_KEY": "k",
               "SEARCHAPI_KEY": "k", "ANTHROPIC_API_KEY": "k", "PERPLEXITY_API_KEY": "k"}
        with mock.patch.dict(os.environ, env), contextlib.redirect_stdout(io.StringIO()):
            everything = audit.resolve_engines(None)
            pinned = audit.resolve_engines(ENGINES)
        self.assertTrue(set(pinned) <= set(ENGINES), pinned)
        self.assertGreater(len(everything), len(pinned) - 1)
        self.assertNotIn("anthropic", pinned)


class ValueAxisExportTests(unittest.TestCase):
    def test_export_selects_and_writes_value_axis(self):
        response = mock.Mock(status_code=200)
        response.json.return_value = [{
            "prompt_id": "N1", "category_code": "NEUTRAL", "category": "중립", "subcategory": "",
            "prompt_text": "질문?", "target_competitor": "", "persona": "", "intent_id": "", "intent_source": "",
            "source_volume": None, "is_longtail": False, "lang": "ko", "value_axis": "trust",
        }]
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch("requests.get", return_value=response) as get, \
                mock.patch.object(export_prompts, "_supabase_settings", return_value=("https://x.supabase.co", "k")), \
                mock.patch.object(sys, "argv", ["export", "--brand", tmp]), \
                contextlib.redirect_stdout(io.StringIO()):
            export_prompts.main()
            with (Path(tmp) / "prompts.csv").open(encoding="utf-8", newline="") as handle:
                rows = list(csv.DictReader(handle))
        self.assertIn("value_axis", get.call_args.kwargs["params"]["select"])
        self.assertEqual(rows[0]["value_axis"], "trust")


if __name__ == "__main__":
    unittest.main()
