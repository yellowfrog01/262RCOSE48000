"""Regression tests for deterministic, cost-saving pipeline behavior."""

from __future__ import annotations

from common import config_fallback  # noqa: E402  (config.py 없을 때 sample 대체)

config_fallback.install()

import importlib.util
import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "pipeline"))


def load_prompt_generator():
    spec = importlib.util.spec_from_file_location("prompt_generator", ROOT / "pipeline/02_generate_prompts.py")
    if spec is None or spec.loader is None:
        raise RuntimeError("prompt generator import failed")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class TestPromptGenerationCache(unittest.TestCase):
    def test_hash_changes_with_source_and_cache_validates_prompt_artifact(self):
        generator = load_prompt_generator()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            brand = root / "brand_config.json"
            brand.write_text(json.dumps({"brand_name": "테스트"}), encoding="utf-8")
            first_hash = generator.generation_input_hash(brand, 42)

            prompts = root / "prompts.csv"
            generator._atomic_write_prompts(
                prompts,
                ["prompt_id", "category", "prompt_text"],
                [{"prompt_id": "P-1", "category": "중립 탐색", "prompt_text": "질문"}],
            )
            artifact = generator._prompt_artifact_metadata(prompts)
            self.assertIsNotNone(artifact)
            generator._atomic_write_json(
                root / "prompt_generation_report.json",
                {
                    "generation_input_hash": first_hash,
                    "total_prompts": 1,
                    **artifact,
                },
            )
            self.assertTrue(
                generator.generation_cache_hit(
                    prompts,
                    root / "prompt_generation_report.json",
                    first_hash,
                )
            )

            prompts.write_text(
                "prompt_id,category,prompt_text\nP-1,중립 탐색,변조된 질문\n",
                encoding="utf-8",
            )
            self.assertFalse(
                generator.generation_cache_hit(
                    prompts, root / "prompt_generation_report.json", first_hash,
                )
            )

            prompts.write_text("prompt_id\nP-1\n", encoding="utf-8")
            self.assertFalse(
                generator.generation_cache_hit(
                    prompts, root / "prompt_generation_report.json", first_hash,
                )
            )

            (root / "reviews.csv").write_text("text\n새 리뷰\n", encoding="utf-8")
            self.assertNotEqual(first_hash, generator.generation_input_hash(brand, 42))


class TestTrackedSecrets(unittest.TestCase):
    def test_tracked_text_files_do_not_contain_provider_keys(self):
        tracked = subprocess.run(
            ["git", "ls-files"],
            cwd=ROOT,
            check=True,
            capture_output=True,
            text=True,
        ).stdout.splitlines()
        patterns = [
            re.compile(rb"sk-proj-[A-Za-z0-9_-]{20,}"),
            re.compile(rb"sk-ant-[A-Za-z0-9_-]{20,}"),
        ]
        leaks = []
        for relative in tracked:
            path = ROOT / relative
            if not path.is_file() or path.stat().st_size > 2_000_000:
                continue
            raw = path.read_bytes()
            if any(pattern.search(raw) for pattern in patterns):
                leaks.append(relative)
        self.assertEqual(leaks, [], f"provider credentials found in tracked files: {leaks}")


class TestTechVerdicts(unittest.TestCase):
    def test_fixed_thresholds_and_measurement_error(self):
        from tech_audit.judge import evaluate_check

        missing_hsts = evaluate_check(
            {"id": "hsts", "category": "security", "status": "not_present", "observed": {"present": False}}
        )
        self.assertEqual(missing_hsts.level, "problem")

        alt = evaluate_check(
            {
                "id": "images_alt_coverage",
                "category": "page",
                "status": "ok_observed",
                "observed": {"coverage_pct": 75},
            }
        )
        self.assertEqual(alt.level, "warning")

        fetch_error = evaluate_check(
            {"id": "response_status", "category": "page", "status": "error", "observed": {"status_code": None}}
        )
        self.assertEqual(fetch_error.level, "error")

        invalid_sitemap = evaluate_check(
            {
                "id": "sitemap_valid_xml",
                "category": "crawlability",
                "status": "error",
                "observed": {"valid_xml": False, "is_index": False},
            }
        )
        self.assertEqual(invalid_sitemap.level, "problem")

        invalid_jsonld = evaluate_check(
            {
                "id": "jsonld_valid",
                "category": "page",
                "status": "error",
                "observed": {"valid_blocks": 0, "parse_errors": ["invalid JSON"]},
            }
        )
        self.assertEqual(invalid_jsonld.level, "problem")


class TestBlogVerdicts(unittest.TestCase):
    def test_strong_and_weak_metrics(self):
        from blog_audit.judge import evaluate

        data = {
            "blog": {"posts_crawled": 10},
            "frequency": {"posts_per_week": 1.2, "last_post_age_days": 10},
            "length": {"avg_chars": 1200},
            "keyword_coverage": [{"term": "브랜드", "type": "brand", "coverage_pct": 60}],
            "duplicates": {"near_dup_pairs": [], "exact_groups": []},
            "h1_pattern": {"zero_h1": 0, "single_h1": 10, "multi_h1": 0},
            "meta_status": [{"meta_desc_present": True}] * 10,
            "internal_link_graph": {"nodes": [str(i) for i in range(10)], "orphans": ["0"]},
        }
        by_metric = {row.metric: row for row in evaluate(data)}
        self.assertEqual(by_metric["frequency.posts_per_week"].level, "ok")
        self.assertEqual(by_metric["duplicates"].level, "ok")

        data["frequency"]["last_post_age_days"] = 120
        data["duplicates"]["exact_groups"] = [["a", "b"]]
        by_metric = {row.metric: row for row in evaluate(data)}
        self.assertEqual(by_metric["frequency.last_post_age_days"].level, "problem")
        self.assertEqual(by_metric["duplicates"].level, "problem")


if __name__ == "__main__":
    unittest.main()
