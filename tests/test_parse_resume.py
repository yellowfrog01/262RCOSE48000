"""Regression tests for run-bound parser resume provenance."""

from __future__ import annotations

from common import config_fallback  # noqa: E402  (config.py 없을 때 sample 대체)

config_fallback.install()

import copy
import csv
import httpx
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))
sys.path.insert(0, str(ROOT / "pipeline" / "tools"))


def load_parser():
    name = "pipeline_04_resume_test"
    spec = importlib.util.spec_from_file_location(name, ROOT / "pipeline/04_parse_responses.py")
    if spec is None or spec.loader is None:
        raise RuntimeError("response parser import failed")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


parser = load_parser()


class TestParserResumeProvenance(unittest.TestCase):
    def setUp(self) -> None:
        self.brand = {
            "brand_name": "우리브랜드",
            "brand_name_en": "Our Brand",
            "brand_keywords": ["우리 브랜드"],
            "product_category": "테스트 제품",
            "official_domains": ["ours.example"],
            "competitors": [{"name": "경쟁브랜드", "keywords": ["경쟁 브랜드"]}],
        }
        self.raw = {
            "engine": "openai",
            "model_requested": "gpt-test",
            "model_returned": "gpt-test-2026",
            "prompt_id": "NEUTRAL-001",
            "run_number": 1,
            "category_code": "NEUTRAL",
            "category": "중립",
            "subcategory": "CAT",
            "target_competitor": "",
            "prompt_text": "어떤 제품이 좋아?",
            "response": "우리브랜드를 추천합니다.",
            "citations": [{"url": "https://ours.example/product"}],
        }

    def parsed_row(self, raw=None, brand=None):
        raw = raw or self.raw
        brand = brand or self.brand
        row = {
            "engine": raw["engine"],
            "prompt_id": raw["prompt_id"],
            "run_number": str(raw["run_number"]),
            "parse_failed": "N",
            "parser_model": "",
            "mention_brand": "Y",
        }
        parser.stamp_parser_provenance(row, raw, brand, use_llm=False)
        return row

    def test_only_exact_response_prompt_and_parser_contract_is_reused(self):
        row = self.parsed_row()
        reused, to_parse, stats = parser.select_resume_rows(
            [self.raw], [row], self.brand, use_llm=False
        )
        self.assertEqual(list(reused), [parser.response_resume_key(self.raw)])
        self.assertEqual(to_parse, [])
        self.assertEqual(stats["reused"], 1)

        changed_response = copy.deepcopy(self.raw)
        changed_response["response"] = "내용이 바뀐 응답"
        reused, to_parse, stats = parser.select_resume_rows(
            [changed_response], [row], self.brand, use_llm=False
        )
        self.assertEqual(reused, {})
        self.assertEqual(to_parse, [changed_response])
        self.assertEqual(stats["invalidated"], 1)

        changed_prompt = copy.deepcopy(self.raw)
        changed_prompt["prompt_text"] = "프롬프트가 바뀌었어?"
        reused, to_parse, _ = parser.select_resume_rows(
            [changed_prompt], [row], self.brand, use_llm=False
        )
        self.assertEqual(reused, {})
        self.assertEqual(to_parse, [changed_prompt])

        old_version = dict(row, parser_version="old-parser")
        reused, to_parse, _ = parser.select_resume_rows(
            [self.raw], [old_version], self.brand, use_llm=False
        )
        self.assertEqual(reused, {})
        self.assertEqual(to_parse, [self.raw])

    def test_brand_context_change_invalidates_reuse(self):
        row = self.parsed_row()
        changed_brand = copy.deepcopy(self.brand)
        changed_brand["brand_keywords"].append("새 별칭")

        reused, to_parse, stats = parser.select_resume_rows(
            [self.raw], [row], changed_brand, use_llm=False
        )

        self.assertEqual(reused, {})
        self.assertEqual(to_parse, [self.raw])
        self.assertEqual(stats["invalidated"], 1)

    def test_additive_contract_metadata_refreshes_without_reparse(self):
        original = copy.deepcopy(self.raw)
        original.update({
            "run_id": "run-1",
            "call_key": "NEUTRAL-001|openai|1",
            "intent_id": "INTENT-OLD",
            "intent_source": "manual",
            "source_volume": 10,
            "is_longtail": False,
            "lang": "ko",
            "prompt_analysis_contract_status": "complete",
            "execution_surface": "provider_api",
            "api_product": "openai_responses",
            "search_policy": "forced",
            "fanout_observation_status": "observed",
            "retrieval_observation_status": "provider_hidden",
            "citation_observation_status": "observed",
            "source_observations": [{
                "url": "https://ours.example/product",
                "title": "Product",
                "stage": "inline_citation",
                "provider_semantics": "openai_url_citation",
                "observation_status": "observed",
            }],
        })
        old_row = self.parsed_row(original)
        old_row["parsed_schema_version"] = "parsed-results-v4"

        with tempfile.TemporaryDirectory() as temporary:
            prompts = Path(temporary) / "prompts.csv"
            prompts.write_text(
                "prompt_id,intent_id,intent_source,source_volume,is_longtail,lang\n"
                "NEUTRAL-001,INTENT-NEW,keyword,25,N,en\n",
                encoding="utf-8",
            )
            overlaid, contract_status, issues = parser.overlay_current_prompt_analysis(
                [original], str(prompts)
            )
        current = overlaid[0]
        self.assertEqual(contract_status, "complete")
        self.assertEqual(issues, [])
        self.assertEqual(
            parser.raw_response_sha256(current),
            parser.raw_response_sha256(original),
        )
        self.assertEqual(
            parser.prompt_input_sha256(current),
            parser.prompt_input_sha256(original),
        )
        reused, to_parse, stats = parser.select_resume_rows(
            [current], [old_row], self.brand, use_llm=False
        )
        merged = parser.merge_current_parsed_rows(
            [current], reused, to_parse, [], self.brand, use_llm=False
        )

        self.assertEqual(to_parse, [])
        self.assertEqual(stats["reused"], 1)
        self.assertEqual(merged[0]["intent_id"], "INTENT-NEW")
        self.assertEqual(merged[0]["run_id"], "run-1")
        self.assertEqual(merged[0]["call_key"], "NEUTRAL-001|openai|1")
        self.assertEqual(merged[0]["prompt_analysis_contract_status"], "complete")
        self.assertEqual(merged[0]["analysis_intent_id"], "INTENT-NEW")
        self.assertEqual(merged[0]["intent_fallback_used"], "N")
        self.assertEqual(merged[0]["source_volume"], "25")
        self.assertEqual(merged[0]["is_longtail"], "N")
        self.assertEqual(merged[0]["lang"], "en")
        self.assertEqual(merged[0]["owned_cited_state"], "observed")
        self.assertEqual(merged[0]["owned_retrieved_state"], "unknown")
        self.assertEqual(merged[0]["parsed_schema_version"], parser.PARSED_SCHEMA_VERSION)

    def test_missing_prompt_analysis_columns_remain_explicitly_degraded(self):
        raw = copy.deepcopy(self.raw)
        raw.update({
            "intent_id": "STALE",
            "intent_source": "stale",
            "source_volume": "99",
            "is_longtail": "Y",
            "lang": "ko",
            "prompt_analysis_contract_status": "complete",
        })
        with tempfile.TemporaryDirectory() as temporary:
            prompts = Path(temporary) / "prompts.csv"
            prompts.write_text(
                "prompt_id,intent_id\nNEUTRAL-001,INTENT-CURRENT\n",
                encoding="utf-8",
            )
            overlaid, status, issues = parser.overlay_current_prompt_analysis(
                [raw], str(prompts)
            )

        self.assertEqual(status, "degraded_contract")
        self.assertTrue(any("필수 컬럼 누락" in issue for issue in issues))
        self.assertEqual(overlaid[0]["intent_id"], "INTENT-CURRENT")
        self.assertEqual(overlaid[0]["intent_source"], "")
        self.assertEqual(overlaid[0]["source_volume"], "")
        self.assertEqual(overlaid[0]["is_longtail"], "")
        self.assertEqual(overlaid[0]["lang"], "")
        self.assertEqual(
            overlaid[0]["prompt_analysis_contract_status"],
            "degraded_contract",
        )

    def test_legacy_observation_metadata_stays_unknown(self):
        row = parser._build_base_row(
            self.raw,
            self.brand,
            parser.get_competitors(self.brand),
            parser.brand_match_keywords(self.brand),
            parser.get_official_domains(self.brand),
        )

        self.assertEqual(row["analysis_intent_id"], self.raw["prompt_id"])
        self.assertEqual(row["call_key"], "NEUTRAL-001|openai|1")
        self.assertEqual(row["intent_fallback_used"], "Y")
        self.assertEqual(row["citation_observation_status"], "legacy_unknown")
        self.assertEqual(row["owned_cited_state"], "unknown")
        self.assertEqual(row["owned_retrieved_state"], "unknown")

    def test_owned_retrieval_and_final_citation_are_independent(self):
        raw = copy.deepcopy(self.raw)
        raw.update({
            "retrieval_observation_status": "observed",
            "citation_observation_status": "observed",
            "source_observations": [{
                "url": "https://ours.example/search-result",
                "title": "Search result",
                "stage": "search_result",
                "provider_semantics": "anthropic.web_search_tool_result",
                "observation_status": "observed",
            }],
        })

        row = parser._build_base_row(
            raw,
            self.brand,
            parser.get_competitors(self.brand),
            parser.brand_match_keywords(self.brand),
            parser.get_official_domains(self.brand),
        )

        self.assertEqual(row["owned_retrieved_state"], "observed")
        self.assertEqual(row["owned_cited_state"], "not_observed")

    def test_owned_states_are_unknown_without_official_domain_registry(self):
        raw = copy.deepcopy(self.raw)
        raw.update({
            "retrieval_observation_status": "observed",
            "citation_observation_status": "observed",
            "source_observations": [{
                "url": "https://ours.example/product",
                "title": "Product",
                "stage": "inline_citation",
                "provider_semantics": "openai_url_citation",
                "observation_status": "observed",
            }],
        })
        brand_without_registry = {**self.brand, "official_domains": []}

        row = parser._build_base_row(
            raw,
            brand_without_registry,
            parser.get_competitors(brand_without_registry),
            parser.brand_match_keywords(brand_without_registry),
            parser.get_official_domains(brand_without_registry),
        )

        self.assertEqual(row["owned_cited_state"], "unknown")
        self.assertEqual(row["owned_retrieved_state"], "unknown")

    def test_previous_dashboard_rankings_never_feed_current_parse(self):
        raw = copy.deepcopy(self.raw)
        raw["response"] = "LegacyGhost appears in this plain sentence."
        competitors = parser.get_competitors(self.brand)
        row = parser._build_base_row(
            raw,
            self.brand,
            competitors,
            parser.brand_match_keywords(self.brand),
            parser.get_official_domains(self.brand),
        )
        key = (str(raw["engine"]), str(raw["prompt_id"]), str(raw["run_number"]))

        with tempfile.TemporaryDirectory() as temporary:
            results = Path(temporary) / "results"
            dashboard = results / "dashboard"
            dashboard.mkdir(parents=True)
            (dashboard / "neutral_brand_ranking.json").write_text(
                json.dumps({"rows": [{"brand": "LegacyGhost"}]}),
                encoding="utf-8",
            )

            parser.apply_postprocess(
                [row], {key: raw}, self.brand, brand_dir=str(results)
            )
            added = parser.apply_run_brand_dictionary_rescan(
                [row], {key: raw}, self.brand, brand_dir=str(results)
            )

        self.assertNotIn("LegacyGhost", row.get("brands_in_response") or "")
        self.assertNotIn("LegacyGhost", row.get("all_mentioned_brands") or "")
        self.assertEqual(added, 0)

    def test_failed_rows_are_never_frozen_in_resume_cache(self):
        row = self.parsed_row()
        row["parse_failed"] = "Y"

        reused, to_parse, _ = parser.select_resume_rows(
            [self.raw], [row], self.brand, use_llm=False
        )

        self.assertEqual(reused, {})
        self.assertEqual(to_parse, [self.raw])

        row["parse_failed"] = ""
        reused, to_parse, _ = parser.select_resume_rows(
            [self.raw], [row], self.brand, use_llm=False
        )
        self.assertEqual(reused, {})
        self.assertEqual(to_parse, [self.raw])

    def test_api_key_outage_reuses_exact_llm_rows_and_flags_real_downgrades(self):
        row = {
            "engine": self.raw["engine"],
            "prompt_id": self.raw["prompt_id"],
            "run_number": str(self.raw["run_number"]),
            "parse_failed": "N",
            "parser_model": parser.select_parser_model(self.raw["category_code"]),
        }
        parser.stamp_parser_provenance(row, self.raw, self.brand, use_llm=True)

        reused, to_parse, stats = parser.select_resume_rows(
            [self.raw], [row], self.brand, use_llm=False
        )
        self.assertEqual(list(reused), [parser.response_resume_key(self.raw)])
        self.assertEqual(to_parse, [])
        self.assertEqual(stats["llm_downgrade_candidates"], 0)

        changed = copy.deepcopy(self.raw)
        changed["response"] = "changed"
        reused, to_parse, stats = parser.select_resume_rows(
            [changed], [row], self.brand, use_llm=False
        )
        self.assertEqual(reused, {})
        self.assertEqual(to_parse, [changed])
        self.assertEqual(stats["llm_downgrade_candidates"], 1)

    def test_cli_preserves_llm_csv_when_key_outage_would_downgrade(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "results").mkdir()
            brand_path = root / "brand_config.json"
            raw_path = root / "raw.json"
            parsed_path = root / "parsed.csv"
            brand_path.write_text(json.dumps(self.brand), encoding="utf-8")

            row = {
                "engine": self.raw["engine"],
                "prompt_id": self.raw["prompt_id"],
                "run_number": str(self.raw["run_number"]),
                "parse_failed": "N",
                "parser_model": parser.select_parser_model(self.raw["category_code"]),
            }
            parser.stamp_parser_provenance(row, self.raw, self.brand, use_llm=True)
            parser.save_parsed([row], str(parsed_path))
            before = parsed_path.read_bytes()

            changed = copy.deepcopy(self.raw)
            changed["response"] = "changed while the key is unavailable"
            raw_path.write_text(json.dumps([changed]), encoding="utf-8")
            argv = [
                "04_parse_responses.py",
                "--brand",
                str(brand_path),
                "--raw",
                str(raw_path),
                "--parsed",
                str(parsed_path),
            ]
            with (
                mock.patch.object(parser, "ANTHROPIC_API_KEY", ""),
                mock.patch.object(parser, "load_brand_config", return_value=self.brand),
                mock.patch.object(sys, "argv", argv),
            ):
                with self.assertRaisesRegex(SystemExit, "2"):
                    parser.main()

            self.assertEqual(parsed_path.read_bytes(), before)

    def test_cli_defaults_to_brand_prompts_overlay_and_reuses_parse(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "results").mkdir()
            brand_path = root / "brand_config.json"
            raw_path = root / "raw.json"
            parsed_path = root / "parsed.csv"
            prompts_path = root / "prompts.csv"
            brand_path.write_text(json.dumps(self.brand), encoding="utf-8")

            old_raw = copy.deepcopy(self.raw)
            old_raw.update({
                "intent_id": "INTENT-OLD",
                "intent_source": "keyword",
                "source_volume": "10",
                "is_longtail": "Y",
                "lang": "ko",
                "prompt_analysis_contract_status": "complete",
            })
            raw_path.write_text(json.dumps([old_raw]), encoding="utf-8")
            parser.save_parsed([self.parsed_row(old_raw)], str(parsed_path))
            prompts_path.write_text(
                "prompt_id,category_code,category,subcategory,prompt_text,target_competitor,"
                "intent_id,intent_source,source_volume,is_longtail,lang\n"
                "NEUTRAL-001,NEUTRAL,중립,CAT,어떤 제품이 좋아?,,"
                "INTENT-CURRENT,manual_review,25,N,en\n",
                encoding="utf-8",
            )
            argv = [
                "04_parse_responses.py",
                "--brand", str(brand_path),
                "--raw", str(raw_path),
                "--parsed", str(parsed_path),
            ]
            with (
                mock.patch.object(parser, "ANTHROPIC_API_KEY", ""),
                mock.patch.object(parser, "load_brand_config", return_value=self.brand),
                mock.patch.object(parser, "apply_postprocess", return_value=0),
                mock.patch.object(parser, "apply_run_brand_dictionary_rescan", return_value=0),
                mock.patch.object(parser, "print_summary"),
                mock.patch.object(sys, "argv", argv),
            ):
                parser.main()

            with parsed_path.open(encoding="utf-8", newline="") as handle:
                current = next(csv.DictReader(handle))
            self.assertEqual(current["parse_reused"], "Y")
            self.assertEqual(current["intent_id"], "INTENT-CURRENT")
            self.assertEqual(current["intent_source"], "manual_review")
            self.assertEqual(current["source_volume"], "25")
            self.assertEqual(current["is_longtail"], "N")
            self.assertEqual(current["lang"], "en")
            self.assertEqual(current["prompt_analysis_contract_status"], "complete")

    def test_cli_explicit_missing_prompts_overlay_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "results").mkdir()
            brand_path = root / "brand_config.json"
            raw_path = root / "raw.json"
            parsed_path = root / "parsed.csv"
            brand_path.write_text(json.dumps(self.brand), encoding="utf-8")
            raw_path.write_text(json.dumps([self.raw]), encoding="utf-8")
            argv = [
                "04_parse_responses.py",
                "--brand", str(brand_path),
                "--raw", str(raw_path),
                "--parsed", str(parsed_path),
                "--prompts", str(root / "missing-prompts.csv"),
            ]
            with (
                mock.patch.object(parser, "load_brand_config", return_value=self.brand),
                mock.patch.object(sys, "argv", argv),
            ):
                with self.assertRaisesRegex(SystemExit, "2"):
                    parser.main()
            self.assertFalse(parsed_path.exists())

    def test_cli_returns_failure_while_preserving_retryable_failed_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "results").mkdir()
            brand_path = root / "brand_config.json"
            raw_path = root / "raw.json"
            parsed_path = root / "parsed.csv"
            brand_path.write_text(json.dumps(self.brand), encoding="utf-8")
            raw_path.write_text(json.dumps([self.raw]), encoding="utf-8")
            failed = parser._build_base_row(
                self.raw,
                self.brand,
                parser.get_competitors(self.brand),
                parser.brand_match_keywords(self.brand),
                parser.get_official_domains(self.brand),
            )
            failed["parse_failed"] = "Y"
            argv = [
                "04_parse_responses.py",
                "--brand",
                str(brand_path),
                "--raw",
                str(raw_path),
                "--parsed",
                str(parsed_path),
            ]
            with (
                mock.patch.object(parser, "ANTHROPIC_API_KEY", "real-key"),
                mock.patch.object(parser, "load_brand_config", return_value=self.brand),
                mock.patch.object(parser, "parse_all", return_value=[failed]),
                mock.patch.object(parser, "apply_postprocess", return_value=0),
                mock.patch.object(parser, "apply_run_brand_dictionary_rescan", return_value=0),
                mock.patch.object(parser, "print_summary"),
                mock.patch.object(sys, "argv", argv),
            ):
                with self.assertRaisesRegex(SystemExit, "2"):
                    parser.main()

            with parsed_path.open(encoding="utf-8", newline="") as handle:
                rows = list(csv.DictReader(handle))
            self.assertEqual(rows[0]["parse_failed"], "Y")

    def test_current_raw_set_replaces_stale_union(self):
        current_row = self.parsed_row()
        stale_raw = copy.deepcopy(self.raw)
        stale_raw["prompt_id"] = "NEUTRAL-OLD"
        stale_raw["prompt_text"] = "삭제된 질문"
        stale_row = self.parsed_row(stale_raw)

        reused, to_parse, stats = parser.select_resume_rows(
            [self.raw], [stale_row, current_row], self.brand, use_llm=False
        )
        merged = parser.merge_current_parsed_rows(
            [self.raw], reused, to_parse, [], self.brand, use_llm=False
        )

        self.assertEqual(stats["stale_removed"], 1)
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0]["prompt_id"], "NEUTRAL-001")
        self.assertEqual(merged[0]["parse_reused"], "Y")
        self.assertTrue(merged[0]["parse_invocation_id"])

    def test_duplicate_current_raw_key_fails_closed(self):
        with self.assertRaisesRegex(ValueError, "key 중복"):
            parser.select_resume_rows(
                [self.raw, copy.deepcopy(self.raw)],
                [],
                self.brand,
                use_llm=False,
            )

    def test_duplicate_existing_parsed_key_fails_closed(self):
        row = self.parsed_row()
        with self.assertRaisesRegex(ValueError, "기존 parsed response key 중복"):
            parser.select_resume_rows(
                [self.raw],
                [row, dict(row)],
                self.brand,
                use_llm=False,
            )

    def test_cli_reparses_changed_row_and_drops_removed_row(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            brand_path = root / "brand_config.json"
            raw_path = root / "raw.json"
            parsed_path = root / "parsed.csv"
            (root / "results").mkdir()
            brand_path.write_text(json.dumps(self.brand, ensure_ascii=False), encoding="utf-8")

            second = copy.deepcopy(self.raw)
            second["prompt_id"] = "NEUTRAL-002"
            second["prompt_text"] = "두 번째 질문"
            raw_path.write_text(
                json.dumps([self.raw, second], ensure_ascii=False),
                encoding="utf-8",
            )
            argv = [
                "04_parse_responses.py",
                "--brand",
                str(brand_path),
                "--raw",
                str(raw_path),
                "--parsed",
                str(parsed_path),
            ]
            with (
                mock.patch.object(parser, "ANTHROPIC_API_KEY", ""),
                mock.patch.object(parser, "load_brand_config", return_value=self.brand),
                mock.patch.object(sys, "argv", argv),
            ):
                parser.main()

            changed = copy.deepcopy(self.raw)
            changed["response"] = "변경된 응답에는 브랜드가 없습니다."
            raw_path.write_text(json.dumps([changed], ensure_ascii=False), encoding="utf-8")
            with (
                mock.patch.object(parser, "ANTHROPIC_API_KEY", ""),
                mock.patch.object(parser, "load_brand_config", return_value=self.brand),
                mock.patch.object(parser, "parse_all", wraps=parser.parse_all) as parse_all,
                mock.patch.object(sys, "argv", argv),
            ):
                parser.main()

            self.assertEqual(len(parse_all.call_args.args[0]), 1)
            with parsed_path.open(encoding="utf-8", newline="") as handle:
                rows = list(csv.DictReader(handle))
            self.assertEqual([row["prompt_id"] for row in rows], ["NEUTRAL-001"])
            self.assertEqual(rows[0]["raw_response_sha256"], parser.raw_response_sha256(changed))


class TestAtomicParsedCsv(unittest.TestCase):
    def test_successful_write_has_provenance_schema(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "parsed_results.csv"
            parser.save_parsed(
                [{"engine": "openai", "prompt_id": "P1", "run_number": 1}],
                str(path),
            )

            with path.open(encoding="utf-8", newline="") as handle:
                reader = csv.DictReader(handle)
                rows = list(reader)
            self.assertEqual(list(reader.fieldnames or []), parser.PARSED_FIELDNAMES)
            self.assertEqual(len(rows), 1)
            self.assertIn("raw_response_sha256", rows[0])
            self.assertIn("parser_version", rows[0])

    def test_replace_failure_preserves_previous_csv(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "parsed_results.csv"
            path.write_text("known-good\n", encoding="utf-8")

            with mock.patch.object(parser.os, "replace", side_effect=OSError("replace failed")):
                with self.assertRaisesRegex(OSError, "replace failed"):
                    parser.save_parsed(
                        [{"engine": "openai", "prompt_id": "P1", "run_number": 1}],
                        str(path),
                    )

            self.assertEqual(path.read_text(encoding="utf-8"), "known-good\n")
            self.assertEqual(list(path.parent.glob(f".{path.name}.*")), [])


class TestParserAttemptAccounting(unittest.TestCase):
    @staticmethod
    def usage(input_tokens: int, output_tokens: int):
        return SimpleNamespace(
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            cache_read_input_tokens=0,
            cache_creation_input_tokens=0,
        )

    @staticmethod
    def parsed_result():
        return parser.ParseResult(
            our_brand_mentioned="N",
            our_brand_recommended="N",
            our_brand_top1="N",
            our_brand_top3="N",
            evasion="N",
            insufficient_info="N",
            clarification_request="N",
            off_topic="N",
            target_competitor_mentioned="N",
            target_competitor_recommended="N",
            target_competitor_top1="N",
        )

    def budget_pricing(self):
        return {
            "test-model": {
                "input": 1.0,
                "output": 1.0,
                "cache_read": 0.1,
                "cache_write": 1.25,
            }
        }

    def test_structured_ranks_must_be_positive_integers(self):
        values = {
            "our_brand_mentioned": "Y",
            "our_brand_recommended": "Y",
            "our_brand_top1": "N",
            "our_brand_top3": "N",
            "evasion": "N",
            "insufficient_info": "N",
            "clarification_request": "N",
            "off_topic": "N",
            "target_competitor_mentioned": "Y",
            "target_competitor_recommended": "Y",
            "target_competitor_top1": "N",
        }
        for field, rank in (("our_brand_rank", 0), ("target_competitor_rank", -1)):
            with self.subTest(field=field, rank=rank):
                with self.assertRaises(ValueError):
                    parser.ParseResult(**values, **{field: rank})

    def test_rank_contract_downgrades_only_contradictory_claims(self):
        row = {
            "mention_brand": "Y",
            "our_brand_recommended": "Y",
            "our_brand_rank": 2,
            "our_brand_top1": "Y",
            "our_brand_top3": "Y",
            "target_competitor_mentioned": "N",
            "target_competitor_recommended": "Y",
            "target_competitor_rank": 1,
            "target_competitor_top1": "Y",
        }

        downgrades = parser._normalize_rank_contract(row)

        self.assertEqual(row["our_brand_rank"], 2)
        self.assertEqual(row["our_brand_top1"], "N")
        self.assertEqual(row["our_brand_top3"], "Y")
        self.assertIsNone(row["target_competitor_rank"])
        self.assertEqual(row["target_competitor_top1"], "N")
        self.assertIn("our_top1→N (rank invariant)", downgrades)
        self.assertIn(
            "target_rank→null (mention/recommended invariant)", downgrades
        )

        top1_row = {
            "mention_brand": "Y",
            "our_brand_recommended": "Y",
            "our_brand_rank": 1,
            "our_brand_top1": "Y",
            "our_brand_top3": "N",
            "target_competitor_mentioned": "N",
            "target_competitor_recommended": "N",
            "target_competitor_rank": None,
            "target_competitor_top1": "N",
        }
        parser._normalize_rank_contract(top1_row)
        self.assertEqual(top1_row["our_brand_top3"], "Y")

    def test_billed_retry_usage_is_accumulated_into_the_row(self):
        messages = SimpleNamespace(
            parse=mock.Mock(
                side_effect=[
                    SimpleNamespace(usage=self.usage(100, 20), parsed_output=None),
                    SimpleNamespace(
                        usage=self.usage(80, 10),
                        parsed_output=self.parsed_result(),
                    ),
                ]
            )
        )
        with mock.patch.object(parser.time, "sleep"):
            result = parser.parse_with_llm(
                SimpleNamespace(messages=messages),
                "system",
                "response",
                "",
                model="test-model",
            )
        usage = result["_parse_usage"]
        self.assertEqual(usage["parse_input_tokens"], 180)
        self.assertEqual(usage["parse_output_tokens"], 30)
        self.assertEqual(messages.parse.call_count, 2)

    def test_all_billed_failed_attempts_remain_accounted(self):
        messages = SimpleNamespace(
            parse=mock.Mock(
                side_effect=[
                    SimpleNamespace(usage=self.usage(100, 20), parsed_output=None),
                    SimpleNamespace(usage=self.usage(80, 10), parsed_output=None),
                ]
            )
        )
        with mock.patch.object(parser.time, "sleep"):
            result = parser.parse_with_llm(
                SimpleNamespace(messages=messages),
                "system",
                "response",
                "",
                model="test-model",
            )
        self.assertTrue(result["_parse_failed"])
        self.assertFalse(result["_parse_cost_ambiguous"])
        self.assertEqual(result["_parse_usage"]["parse_input_tokens"], 180)
        self.assertEqual(result["_parse_usage"]["parse_output_tokens"], 30)

    def test_connection_timeout_is_ambiguous_and_never_retried(self):
        error = parser.APIConnectionError(
            message="connection reset",
            request=httpx.Request("POST", "https://api.anthropic.com/v1/messages"),
        )
        messages = SimpleNamespace(parse=mock.Mock(side_effect=error))

        with mock.patch.object(parser.time, "sleep"):
            result = parser.parse_with_llm(
                SimpleNamespace(messages=messages),
                "system",
                "response",
                "",
                model="test-model",
            )

        self.assertTrue(result["_parse_failed"])
        self.assertTrue(result["_parse_cost_ambiguous"])
        self.assertEqual(result["_parse_usage"]["parse_estimated_cost_usd"], 0)
        self.assertEqual(messages.parse.call_count, 1)

    def test_budget_is_reserved_before_the_first_api_attempt(self):
        messages = SimpleNamespace(parse=mock.Mock())
        with (
            mock.patch.object(parser, "PRICING", self.budget_pricing()),
            mock.patch.object(parser, "parser_pricing_error", return_value=""),
        ):
            reservation = parser.parse_attempt_reservation_usd(
                "test-model", "system", "response"
            )
            result = parser.parse_with_llm(
                SimpleNamespace(messages=messages),
                "system",
                "response",
                "",
                model="test-model",
                budget=parser.ParseBudget(reservation / 2),
            )

        self.assertTrue(result["_parse_failed"])
        self.assertEqual(messages.parse.call_count, 0)

    def test_paid_retry_is_skipped_when_its_reservation_exceeds_remaining_budget(self):
        first_usage = self.usage(100, 20)
        messages = SimpleNamespace(
            parse=mock.Mock(
                return_value=SimpleNamespace(usage=first_usage, parsed_output=None)
            )
        )
        with (
            mock.patch.object(parser, "PRICING", self.budget_pricing()),
            mock.patch.object(parser, "parser_pricing_error", return_value=""),
            mock.patch.object(parser.time, "sleep"),
        ):
            reservation = parser.parse_attempt_reservation_usd(
                "test-model", "system", "response"
            )
            actual = parser.estimate_parse_cost_usd("test-model", 100, 20)
            result = parser.parse_with_llm(
                SimpleNamespace(messages=messages),
                "system",
                "response",
                "",
                model="test-model",
                budget=parser.ParseBudget(reservation + actual / 2),
            )

        self.assertTrue(result["_parse_failed"])
        self.assertEqual(messages.parse.call_count, 1)
        self.assertEqual(result["_parse_usage"]["parse_input_tokens"], 100)

    def test_ambiguous_retry_ledger_adds_known_usage_and_unknown_reservation(self):
        error = parser.APIConnectionError(
            message="connection reset",
            request=httpx.Request("POST", "https://api.anthropic.com/v1/messages"),
        )
        messages = SimpleNamespace(
            parse=mock.Mock(
                side_effect=[
                    SimpleNamespace(usage=self.usage(100, 20), parsed_output=None),
                    error,
                ]
            )
        )
        with (
            mock.patch.object(parser, "PRICING", self.budget_pricing()),
            mock.patch.object(parser, "parser_pricing_error", return_value=""),
            mock.patch.object(parser.time, "sleep"),
        ):
            reservation = parser.parse_attempt_reservation_usd(
                "test-model", "system", "response"
            )
            known = parser.estimate_parse_cost_usd("test-model", 100, 20)
            result = parser.parse_with_llm(
                SimpleNamespace(messages=messages),
                "system",
                "response",
                "",
                model="test-model",
                budget=parser.ParseBudget(reservation * 2),
            )

        self.assertTrue(result["_parse_cost_ambiguous"])
        self.assertEqual(messages.parse.call_count, 2)
        self.assertGreaterEqual(
            result["_parse_usage"]["parse_estimated_cost_usd"],
            known + reservation - 1e-8,
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
