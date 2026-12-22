"""brand_config 로더 단일화 회귀 테스트.

tech_audit·blog_audit 수집기와 pipeline/tools 의 읽기 전용 소비자가 정본 로더
(pipeline/_brandcfg.load_brand_config)를 거치는지, 그리고 Supabase env 가 없을 때
기존과 똑같이 파일 전용으로 동작하는지 검증한다. 네트워크는 쓰지 않는다
(_supabase_settings·_get_json 을 패치).
"""

from __future__ import annotations

import importlib.util
import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

from tech_audit import _config as tech_config  # pipeline/ 을 sys.path 에 주입한다
from tech_audit import collect as tech_collect
from blog_audit import collect as blog_collect

import _brandcfg  # noqa: E402  (tech_audit._config 가 주입한 pipeline/ 경로)


ROOT = Path(__file__).resolve().parents[1]

FILE_BRAND = {
    "brand_name": "파일브랜드",
    "brand_keywords": ["파일키워드"],
    "product_category": "파일카테고리",
    "competitors": [{"name": "파일경쟁사", "keywords": ["파일경쟁키"]}],
    "site": {"blog_url": "https://blog.example.com/file"},
}


def _no_env():
    return mock.patch.object(_brandcfg, "_supabase_settings", return_value=("", ""))


def _no_network():
    return mock.patch.object(
        _brandcfg, "_get_json", side_effect=AssertionError("file-only mode must not query Supabase")
    )


def _fake_db(table_rows):
    """_get_json 대체 — 테이블명별 고정 응답(네트워크 없음)."""

    def _get_json(_url, _key, table, _params):
        return True, table_rows.get(table, [])

    return mock.patch.object(_brandcfg, "_get_json", side_effect=_get_json)


def _load_tool(name: str):
    path = ROOT / "pipeline" / "tools" / f"{name}.py"
    spec = importlib.util.spec_from_file_location(f"_unify_{name}", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class BrandConfigUnificationTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.brand_dir = Path(self._tmp.name) / "unify_brand"
        self.brand_dir.mkdir()
        self.cfg_path = self.brand_dir / "brand_config.json"
        self.cfg_path.write_text(json.dumps(FILE_BRAND, ensure_ascii=False), encoding="utf-8")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    # ── tech_audit / blog_audit ─────────────────────────────────────────

    def test_collectors_share_the_single_canonical_wrapper(self) -> None:
        self.assertIs(tech_collect.load_brand_config, tech_config.load_brand_config)
        self.assertIs(blog_collect.load_brand_config, tech_config.load_brand_config)
        sentinel = {"brand_name": "sentinel"}
        with mock.patch.object(_brandcfg, "load_brand_config", return_value=sentinel) as canonical:
            self.assertIs(tech_collect.load_brand_config(str(self.cfg_path)), sentinel)
            self.assertIs(blog_collect.load_brand_config(str(self.cfg_path)), sentinel)
        self.assertEqual(canonical.call_count, 2)

    def test_file_only_without_supabase_env_matches_file(self) -> None:
        with _no_env(), _no_network(), redirect_stdout(io.StringIO()):
            tech_cfg = tech_collect.load_brand_config(str(self.cfg_path))
            blog_cfg = blog_collect.load_brand_config(str(self.cfg_path))
        for cfg in (tech_cfg, blog_cfg):
            for key, value in FILE_BRAND.items():
                self.assertEqual(cfg[key], value)
            self.assertEqual(cfg["_config_sources"]["mode"], "file")
            self.assertEqual(cfg["brand_slug"], "unify_brand")
        # 파일 전용이면 blog 용어 사전도 파일 값 그대로.
        terms = blog_collect._build_terms(blog_cfg)
        self.assertIn("파일경쟁사", json.dumps(terms, ensure_ascii=False))

    def test_db_canonical_values_reach_tech_and_blog_collectors(self) -> None:
        db = {
            "brands": [{"name": "DB브랜드", "brand_keywords": ["DB키워드"], "category": "DB카테고리"}],
            "competitors": [{"name": "DB경쟁사", "keywords": ["DB경쟁키"], "active": True}],
        }
        with mock.patch.object(_brandcfg, "_supabase_settings", return_value=("https://db.invalid", "k")), \
                _fake_db(db), redirect_stdout(io.StringIO()):
            tech_cfg = tech_collect.load_brand_config(str(self.cfg_path))
            blog_cfg = blog_collect.load_brand_config(str(self.cfg_path))
        for cfg in (tech_cfg, blog_cfg):
            self.assertEqual(cfg["brand_name"], "DB브랜드")
            self.assertEqual(cfg["product_category"], "DB카테고리")
            self.assertEqual([c["name"] for c in cfg["competitors"]], ["DB경쟁사"])
            # DB 스키마에 없는 파일 전용 필드(site)는 캐시 값이 유지된다.
            self.assertEqual(cfg["site"], FILE_BRAND["site"])
        terms = json.dumps(blog_collect._build_terms(blog_cfg), ensure_ascii=False)
        self.assertIn("DB경쟁사", terms)
        self.assertNotIn("파일경쟁사", terms)

    def test_db_miss_keeps_file_competitors(self) -> None:
        # 브랜드 행이 DB 에 없으면(온보딩 전) 빈 competitors 조회로 파일 경쟁사를 지우지 않는다.
        with mock.patch.object(_brandcfg, "_supabase_settings", return_value=("https://db.invalid", "k")), \
                _fake_db({"brands": [], "competitors": []}), redirect_stdout(io.StringIO()):
            cfg = _brandcfg.load_brand_config(str(self.cfg_path))
        self.assertEqual(
            [c["name"] for c in cfg["competitors"]],
            [c["name"] for c in FILE_BRAND["competitors"]],
        )
        self.assertEqual(cfg["_config_sources"]["competitors"], "file(db_miss)")

    def test_tech_run_loads_config_through_canonical_loader(self) -> None:
        no_site = {"brand_name": "x"}
        with mock.patch.object(_brandcfg, "load_brand_config", return_value=no_site) as canonical, \
                redirect_stdout(io.StringIO()), mock.patch("sys.stderr", new=io.StringIO()):
            self.assertIsNone(tech_collect.run(str(self.cfg_path)))
        canonical.assert_called_once_with(str(self.cfg_path))

    def test_blog_run_loads_config_through_canonical_loader(self) -> None:
        no_blog = {"brand_name": "x", "site": {}}
        with mock.patch.object(_brandcfg, "load_brand_config", return_value=no_blog) as canonical, \
                redirect_stdout(io.StringIO()), mock.patch("sys.stderr", new=io.StringIO()):
            self.assertIsNone(blog_collect.run(str(self.cfg_path)))
        canonical.assert_called_once_with(str(self.cfg_path))

    def test_collect_modules_have_no_private_file_loader(self) -> None:
        for rel in ("tech_audit/collect.py", "blog_audit/collect.py"):
            src = (ROOT / rel).read_text(encoding="utf-8")
            self.assertNotIn("def load_brand_config", src, rel)

    # ── pipeline/tools 읽기 전용 소비자 ────────────────────────────────────

    def test_mine_intents_dry_run_reads_canonical_category(self) -> None:
        tool = _load_tool("mine_intents_to_brand")
        db = {"brands": [{"name": "DB브랜드", "category": "DB카테고리"}], "competitors": []}
        buf = io.StringIO()
        with mock.patch.object(_brandcfg, "_supabase_settings", return_value=("https://db.invalid", "k")), \
                _fake_db(db), mock.patch.object(sys, "argv", ["x", str(self.brand_dir)]), redirect_stdout(buf):
            self.assertEqual(tool.main(), 0)
        self.assertIn("DB카테고리", buf.getvalue())
        buf = io.StringIO()
        with _no_env(), _no_network(), mock.patch.object(sys, "argv", ["x", str(self.brand_dir)]), \
                redirect_stdout(buf):
            self.assertEqual(tool.main(), 0)
        self.assertIn("파일카테고리", buf.getvalue())
        # 읽기 전용 — brand_config.json 은 그대로.
        self.assertEqual(json.loads(self.cfg_path.read_text(encoding="utf-8")), FILE_BRAND)

    def test_mine_trends_collect_candidates_uses_passed_or_canonical_cfg(self) -> None:
        tool = _load_tool("mine_trends_to_brand")
        passed = {"brand_keywords": ["전달키워드"], "competitors": []}
        with _no_network(), mock.patch.object(_brandcfg, "_supabase_settings",
                                              side_effect=AssertionError("cfg 전달 시 재로드 금지")):
            out = tool.collect_candidates(self.brand_dir, None, 50, cfg=passed)
        self.assertIn("전달키워드", out)
        self.assertNotIn("파일키워드", out)
        with _no_env(), _no_network(), redirect_stdout(io.StringIO()):
            out = tool.collect_candidates(self.brand_dir, None, 50)
        self.assertIn("파일키워드", out)
        self.assertIn("파일경쟁키", out)


if __name__ == "__main__":
    unittest.main()
