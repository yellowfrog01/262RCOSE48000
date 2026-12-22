"""05~07 downstream pipeline cost/idempotency regression tests."""

from __future__ import annotations

import importlib.util
import csv
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock


REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "pipeline"))
sys.path.insert(0, str(REPO_ROOT / "pipeline" / "tools"))


def load_script(name: str, relative: str):
    spec = importlib.util.spec_from_file_location(name, REPO_ROOT / relative)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load {relative}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


aggregate = load_script("pipeline_05_test", "pipeline/05_aggregate_dashboard.py")
ranking = load_script("pipeline_06_test", "pipeline/06_brand_ranking.py")
publish = load_script("pipeline_07_test", "pipeline/07_publish.py")


class TestAggregateOwnership(unittest.TestCase):
    def test_manifest_contains_only_outputs_from_this_invocation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            parsed = root / "parsed_results.csv"
            parsed.write_text("prompt_id,all_mentioned_brands\np1,\n", encoding="utf-8")
            output = root / "dashboard"
            output.mkdir()
            (output / "summary.json").write_text("{}", encoding="utf-8")
            (output / "by_language.csv").write_text("stale\n", encoding="utf-8")

            aggregate.write_dashboard_manifest(str(parsed), "", str(output), ["summary.json"])
            manifest = json.loads((output / "dashboard_manifest.json").read_text(encoding="utf-8"))

            self.assertEqual([item["path"] for item in manifest["artifacts"]], ["summary.json"])
            self.assertEqual(manifest["source"]["sha256"], aggregate.file_sha256(str(parsed)))

    def test_05_has_no_06_subprocess_owner(self):
        source = (REPO_ROOT / "pipeline/05_aggregate_dashboard.py").read_text(encoding="utf-8")
        self.assertNotIn("subprocess.run", source)
        self.assertNotIn("run_brand_ranking_after_aggregate", source)

    def test_citation_gap_uses_final_source_stages_for_m0b_raw(self):
        with tempfile.TemporaryDirectory() as tmp:
            brand = Path(tmp) / "brand"
            tech = brand / "tech_audit"
            tech.mkdir(parents=True)
            urls = [
                "https://ours.example/search-only",
                "https://ours.example/final",
                "https://ours.example/legacy",
            ]
            (tech / "tech_audit_20260712.json").write_text(
                json.dumps({
                    "inputs": {"site_url": "https://ours.example"},
                    "sitemap_urls": urls,
                }),
                encoding="utf-8",
            )
            raw = brand / "raw.json"
            raw.write_text(
                json.dumps([
                    {
                        "observation_contract_version": "m0b-v1",
                        "citations": [{"url": urls[0]}],
                        "source_observations": [{
                            "url": urls[0],
                            "stage": "search_result",
                        }],
                    },
                    {
                        "observation_contract_version": "m0b-v1",
                        "citations": [],
                        "source_observations": [{
                            "url": urls[1],
                            "stage": "inline_citation",
                        }],
                    },
                    {
                        "citations": [{"url": urls[2]}],
                    },
                ]),
                encoding="utf-8",
            )

            result = aggregate.build_citation_gap(str(brand), raw_path=str(raw))
            by_url = {item["url"]: item for item in result["rows"]}

            self.assertEqual(by_url[urls[0]]["status"], "uncited")
            self.assertEqual(by_url[urls[1]]["status"], "cited")
            self.assertEqual(by_url[urls[2]]["status"], "cited")


class TestOpportunitySemantics(unittest.TestCase):
    @staticmethod
    def _row(
        prompt_id: str,
        subcategory: str,
        *,
        mention: str = "N",
        engine: str = "openai",
        run_number: int = 1,
        intent_id: str = "",
    ):
        return {
            "prompt_id": prompt_id,
            "intent_id": intent_id,
            "engine": engine,
            "run_number": run_number,
            "category_code": "NEUTRAL",
            "subcategory": subcategory,
            "mention_brand": mention,
            "parse_failed": "N",
            "clarification_request": "N",
            "off_topic": "N",
        }

    def test_exact_duplicate_changes_only_raw_volume_and_quality_warning(self):
        rows = [
            self._row("CAT-001", "CAT", mention="Y"),
            self._row("CAT-002", "CAT"),
            self._row("CAT-003", "CAT"),
            self._row("TRUST-001", "TRUST"),
            self._row("TRUST-002", "TRUST"),
            self._row("TRUST-003", "TRUST"),
        ]
        baseline = {row["subcategory"]: row for row in aggregate.build_opportunity(rows)}
        duplicated_rows = rows + [dict(rows[0]), dict(rows[0]), dict(rows[3])]
        duplicated = {
            row["subcategory"]: row
            for row in aggregate.build_opportunity(duplicated_rows)
        }

        invariant_fields = {
            "valid_calls", "effective_n", "n_runs", "n_engines", "visibility",
            "gap_vs_portfolio", "gap_band", "confidence", "market_importance",
            "opportunity_band", "priority",
        }
        for subcategory in baseline:
            with self.subTest(subcategory=subcategory):
                for field in invariant_fields:
                    self.assertEqual(baseline[subcategory][field], duplicated[subcategory][field])
        self.assertEqual(duplicated["CAT"]["sample_rows"], baseline["CAT"]["sample_rows"] + 2)
        self.assertEqual(duplicated["CAT"]["duplicate_call_rows"], 2)
        self.assertEqual(duplicated["CAT"]["data_quality_warning"], "duplicate_call_rows=2")

    def test_audit_row_volume_never_creates_market_priority(self):
        rows = [self._row("TRUST-001", "TRUST")]
        rows.extend(self._row(f"CAT-{index:03d}", "CAT") for index in range(1, 11))

        by_subcategory = {
            row["subcategory"]: row for row in aggregate.build_opportunity(rows)
        }

        for result in by_subcategory.values():
            self.assertEqual(result["gap_band"], "critical_gap")
            self.assertEqual(result["market_importance"], "unknown")
            self.assertEqual(result["priority"], "미확정")
            self.assertEqual(result["priority_basis"], "not_available")
        self.assertEqual(by_subcategory["TRUST"]["effective_n"], 1)
        self.assertEqual(by_subcategory["CAT"]["effective_n"], 10)

    def test_business_weight_is_explicit_and_separate_from_gap(self):
        rows = [
            self._row(f"TRUST-{index:03d}", "TRUST")
            for index in range(1, 6)
        ]
        result = aggregate.build_opportunity(
            rows,
            business_weights={"TRUST": {"business_weight": 3}},
        )[0]

        self.assertEqual(result["gap_band"], "critical_gap")
        self.assertEqual(result["confidence"], "medium")
        self.assertEqual(result["market_importance"], "high")
        self.assertEqual(result["business_weight"], 3)
        self.assertEqual(result["priority"], "최우선")
        self.assertEqual(result["priority_basis"], "business_weight")

    def test_repeated_runs_and_engines_do_not_increase_effective_n(self):
        rows = []
        for prompt_index in range(1, 11):
            for engine in ("openai", "anthropic"):
                for run_number in (1, 2):
                    rows.append(self._row(
                        f"CAT-{prompt_index:03d}",
                        "CAT",
                        engine=engine,
                        run_number=run_number,
                    ))

        result = aggregate.build_opportunity(rows)[0]

        self.assertEqual(result["sample_rows"], 40)
        self.assertEqual(result["valid_calls"], 40)
        self.assertEqual(result["effective_n"], 10)
        self.assertEqual(result["n_runs"], 2)
        self.assertEqual(result["n_engines"], 2)
        self.assertEqual(result["confidence"], "high")

    def test_conflicting_call_rows_are_quarantined_independent_of_order(self):
        yes = self._row("CAT-001", "CAT", mention="Y")
        no = self._row("CAT-001", "CAT", mention="N")
        stable = [
            self._row("CAT-002", "CAT"),
            self._row("CAT-003", "CAT"),
        ]

        yes_first = aggregate.build_opportunity([yes, no, *stable])[0]
        no_first = aggregate.build_opportunity([no, yes, *stable])[0]

        for field in ("valid_calls", "effective_n", "visibility", "gap_band", "confidence"):
            self.assertEqual(yes_first[field], no_first[field])
        self.assertEqual(yes_first["valid_calls"], 2)
        self.assertEqual(yes_first["conflicting_call_count"], 1)
        self.assertEqual(yes_first["conflicting_call_rows"], 2)
        self.assertIn("conflicting_call_count=1", yes_first["data_quality_warning"])

    def test_customer_action_gate_uses_independent_conflict_free_questions(self):
        cards = [{
            "category_code": "NEUTRAL",
            "primary_metric_value": 100,
            "secondary_metric_value": 100,
        }]
        four = [self._row(f"CAT-{index:03d}", "CAT") for index in range(1, 5)]
        duplicated = [*four, dict(four[0])]
        five = [*four, self._row("CAT-005", "CAT")]

        four_summary = aggregate.aggregate_neutral_by_subcategory(four)
        duplicate_summary = aggregate.aggregate_neutral_by_subcategory(duplicated)
        five_summary = aggregate.aggregate_neutral_by_subcategory(five)
        four_actions = aggregate.build_diagnostics_and_actions(
            cards, [], [], neutral_by_subcategory=four_summary,
        )
        duplicate_actions = aggregate.build_diagnostics_and_actions(
            cards, [], [], neutral_by_subcategory=duplicate_summary,
        )
        five_actions = aggregate.build_diagnostics_and_actions(
            cards, [], [], neutral_by_subcategory=five_summary,
        )

        self.assertEqual(four_summary[0]["effective_n"], 4)
        self.assertEqual(duplicate_summary[0]["effective_n"], 4)
        self.assertEqual(
            four_actions["action_items"][0]["problem"],
            "현재 우선 개선 과제 없음",
        )
        self.assertEqual(duplicate_actions, four_actions)
        self.assertEqual(five_summary[0]["effective_n"], 5)
        self.assertIn("카테고리 일반", five_actions["action_items"][0]["problem"])

    def test_customer_action_rate_equal_weights_independent_questions(self):
        cards = [{
            "category_code": "NEUTRAL",
            "primary_metric_value": 100,
            "secondary_metric_value": 100,
        }]
        # One formulation has 100 legitimate repeated calls with no mention;
        # four other formulations each have one positive call. A pooled call
        # rate is 3.85%, while the question-macro rate is 80%.
        rows = [
            self._row("CAT-001", "CAT", run_number=run_number)
            for run_number in range(1, 101)
        ]
        rows.extend(
            self._row(f"CAT-{index:03d}", "CAT", mention="Y")
            for index in range(2, 6)
        )

        summary = aggregate.aggregate_neutral_by_subcategory(rows)
        actions = aggregate.build_diagnostics_and_actions(
            cards, [], [], neutral_by_subcategory=summary,
        )

        self.assertEqual(summary[0]["valid_calls"], 104)
        self.assertEqual(summary[0]["effective_n"], 5)
        self.assertEqual(summary[0]["effective_mention_rate"], 3.85)
        self.assertEqual(summary[0]["independent_mention_rate"], 80.0)
        self.assertEqual(
            actions["action_items"][0]["problem"],
            "현재 우선 개선 과제 없음",
        )


class TestTraceMetadataOverlay(unittest.TestCase):
    def test_current_prompt_metadata_refreshes_sidecar_identity_without_mutating_raw(self):
        raw = {
            "prompt_id": "P1",
            "intent_id": "OLD",
            "analysis_intent_id": "OLD",
            "intent_source": "manual",
        }

        overlaid = aggregate.overlay_trace_prompt_metadata(
            [raw],
            {"P1": {
                "intent_id": "NEW",
                "intent_source": "keyword",
                "source_volume": "120",
                "is_longtail": "T",
                "lang": "ko",
            }},
            "complete",
        )[0]

        self.assertEqual(raw["intent_id"], "OLD")
        self.assertEqual(overlaid["intent_id"], "NEW")
        self.assertEqual(overlaid["analysis_intent_id"], "NEW")
        self.assertFalse(overlaid["intent_fallback_used"])
        self.assertEqual(overlaid["prompt_analysis_contract_status"], "complete")

    def test_missing_current_headers_remain_degraded_and_use_prompt_fallback(self):
        overlaid = aggregate.overlay_trace_prompt_metadata(
            [{"prompt_id": "P1", "intent_id": "OLD"}],
            {"P1": {field: "" for field in aggregate.PROMPT_ANALYSIS_FIELDS}},
            "degraded_contract",
        )[0]

        self.assertEqual(overlaid["analysis_intent_id"], "P1")
        self.assertTrue(overlaid["intent_fallback_used"])
        self.assertEqual(overlaid["prompt_analysis_contract_status"], "degraded_contract")


class TestBrandRankingMode(unittest.TestCase):
    def test_empty_mentions_column_is_structured_schema(self):
        self.assertTrue(ranking.has_structured_mentions_schema(["prompt_id", "all_mentioned_brands"]))
        self.assertFalse(ranking.has_structured_mentions_schema(["prompt_id", "response_preview"]))

    def test_legacy_claude_result_is_persistently_cached(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache_path = str(Path(tmp) / "legacy-cache.json")
            expected = [{"canonical": "브랜드", "aliases": ["브랜드"]}]
            with mock.patch.object(ranking, "call_claude_filter", return_value=expected) as call:
                first = ranking.cached_claude_filter(
                    object(), "NEUTRAL", "테스트", ["브랜드"], cache_path
                )
                second = ranking.cached_claude_filter(
                    object(), "NEUTRAL", "테스트", ["브랜드"], cache_path
                )
            self.assertEqual(first, expected)
            self.assertEqual(second, expected)
            self.assertEqual(call.call_count, 1)

    def test_structured_mentions_promote_only_plausible_brand_entities(self):
        brand = {
            "brand_name": "브리즘",
            "brand_name_en": "BREEZM",
            "brand_keywords": ["브리즘"],
            "competitors": [
                {"name": "BRAGi", "keywords": ["브라기"]},
                # Config is authoritative even for a lexically generic name.
                {"name": "프레임", "keywords": ["FRAME"]},
            ],
        }
        rows = [{
            "all_mentioned_brands": (
                "브리즘; BRAGi; 프레임; 맞춤 안경; 있습니다.; 3D 얼굴 스캔; "
                "Low Bridge Fit; Warby Parker; HOYA; 아이닥안경; One Of One Eyewear"
            ),
        }]

        extracted = ranking.collect_parsed_brand_entries(rows, brand)
        entries = ranking.build_brand_entries(brand, extracted)
        by_name = {entry["canonical"]: entry for entry in entries}

        self.assertNotIn("맞춤 안경", by_name)
        self.assertNotIn("있습니다.", by_name)
        self.assertNotIn("3D 얼굴 스캔", by_name)
        self.assertNotIn("Low Bridge Fit", by_name)
        for actual in ("브리즘", "BRAGi", "프레임", "Warby Parker", "HOYA", "아이닥안경", "One Of One Eyewear"):
            self.assertIn(actual, by_name)
        self.assertTrue(by_name["프레임"]["is_known_competitor"])

    def test_unsampled_default_categories_emit_explicit_empty_rankings(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            brand_dir = root / "brand"
            brand_dir.mkdir()
            config_path = brand_dir / "brand_config.json"
            config_path.write_text("{}", encoding="utf-8")
            parsed = brand_dir / "parsed_results.csv"
            parsed.write_text(
                "prompt_id,category_code,all_mentioned_brands,off_topic\n"
                "BRAND_ONLY-003,BRAND_ONLY,,N\n",
                encoding="utf-8",
            )
            dashboard = brand_dir / "dashboard"
            dashboard.mkdir()
            (dashboard / ranking.DASHBOARD_MANIFEST_NAME).write_text(
                json.dumps(
                    {
                        "schema_version": "dashboard_artifacts_v1",
                        "source": {
                            "name": parsed.name,
                            "sha256": ranking.file_sha256(str(parsed)),
                            "bytes": parsed.stat().st_size,
                        },
                        "artifacts": [],
                    }
                ),
                encoding="utf-8",
            )
            brand = {
                "brand_name": "우리브랜드",
                "brand_keywords": ["우리브랜드"],
                "competitors": [{"name": "경쟁브랜드", "keywords": ["경쟁브랜드"]}],
            }
            with (
                mock.patch.object(ranking, "load_brand_config", return_value=brand),
                mock.patch.object(
                    sys,
                    "argv",
                    [
                        "06",
                        "--brand",
                        str(config_path),
                        "--parsed",
                        str(parsed),
                        "--output-dir",
                        str(dashboard),
                    ],
                ),
            ):
                ranking.main()

            for name in ("neutral_brand_ranking.json", "comp_only_brand_ranking.json"):
                payload = json.loads((dashboard / name).read_text(encoding="utf-8"))
                self.assertEqual(payload["measurement_status"], "not_sampled")
                self.assertEqual(payload["total_runs"], 0)
                self.assertEqual(payload["rows"], [])
            manifest = json.loads(
                (dashboard / ranking.DASHBOARD_MANIFEST_NAME).read_text(encoding="utf-8")
            )
            ranking_items = {
                item["path"]: item["owner"] for item in manifest["artifacts"]
            }
            self.assertEqual(
                ranking_items,
                {
                    "neutral_brand_ranking.json": "06_brand_ranking",
                    "comp_only_brand_ranking.json": "06_brand_ranking",
                },
            )


class TestPublishAllowlist(unittest.TestCase):
    def _write_dashboard_manifest(self, dashboard: Path, parsed: Path) -> None:
        artifacts = []
        for name in sorted(publish.DASHBOARD_REQUIRED_FILES):
            path = dashboard / name
            if name.endswith(".json"):
                path.write_text("{}", encoding="utf-8")
            else:
                path.write_text("value\n", encoding="utf-8")
            artifacts.append({"path": name, "sha256": publish.file_hash(path), "bytes": path.stat().st_size})
        (dashboard / publish.DASHBOARD_MANIFEST_NAME).write_text(
            json.dumps(
                {
                    "schema_version": "dashboard_artifacts_v1",
                    "source": {
                        "name": parsed.name,
                        "sha256": publish.file_hash(parsed),
                        "bytes": parsed.stat().st_size,
                    },
                    "artifacts": artifacts,
                }
            ),
            encoding="utf-8",
        )

    def test_only_primary_all_and_single_engine_scopes_are_selected(self):
        with tempfile.TemporaryDirectory() as tmp:
            results = Path(tmp)
            manifest = {"engines": {"openai": {}, "anthropic": {}}, "primary_engine": "openai"}
            for name in ["dashboard", "dashboard_all", "dashboard_openai", "dashboard_anthropic", "dashboard_openai_anthropic"]:
                path = results / name
                path.mkdir()
                (path / "summary.json").write_text("{}", encoding="utf-8")

            selected = [path.name for path in publish.selected_dashboard_dirs(results, manifest)]
            self.assertEqual(selected, ["dashboard", "dashboard_all", "dashboard_openai", "dashboard_anthropic"])

    def test_perplexity_is_supported_end_to_end(self):
        self.assertIn("perplexity", publish.SUPPORTED_ENGINES)
        self.assertIn("perplexity", publish.ENGINE_ORDER)
        rebuild = load_script("rebuild_engine_views_test", "pipeline/tools/rebuild_engine_views.py")
        self.assertIn("perplexity", rebuild.ENGINE_ORDER)

    def test_parsed_and_dashboard_manifests_are_exact_allowlists(self):
        with tempfile.TemporaryDirectory() as tmp:
            results = Path(tmp)
            parsed = results / "parsed_results_openai.csv"
            parsed.write_text("engine,prompt_id\nopenai,p1\n", encoding="utf-8")
            combo = results / "parsed_results_openai_anthropic.csv"
            combo.write_text("engine,prompt_id\nopenai,p1\n", encoding="utf-8")
            manifest = {"engines": {"openai": {}}}

            allowed = publish.allowed_parsed_csvs(results, manifest)
            self.assertEqual([path.name for path in allowed], ["parsed_results_openai.csv"])

            dashboard = results / "dashboard_openai"
            dashboard.mkdir()
            self._write_dashboard_manifest(dashboard, parsed)
            artifacts = publish.dashboard_manifest_files(dashboard, allowed)
            self.assertEqual({path.name for path in artifacts}, publish.DASHBOARD_REQUIRED_FILES)

            (dashboard / "summary.json").write_text('{"stale":true}', encoding="utf-8")
            with self.assertRaises(SystemExit):
                publish.dashboard_manifest_files(dashboard, allowed)

    def test_publish_prefers_manifest_bound_raw_all_over_latest_alias(self):
        with tempfile.TemporaryDirectory() as tmp:
            results = Path(tmp) / "results"
            run_dir = results / "runs" / "older-run"
            run_dir.mkdir(parents=True)
            manifest = {
                "run_scoped_downstream": True,
                "artifacts": {
                    "raw_all": "raw_all.json",
                    "raw_by_engine": {"openai": "raw_openai.json"},
                },
                "engines": {"openai": {}},
                "primary_engine": "openai",
            }
            run_raw_all = run_dir / "raw_all.json"
            run_raw_all.write_text('[{"run_id":"older-run"}]', encoding="utf-8")
            (run_dir / "raw_openai.json").write_text(
                '[{"run_id":"older-run"}]', encoding="utf-8"
            )
            responses = run_dir / "responses.jsonl"
            responses.write_text(
                '{"run_id":"older-run","status":"success"}\n',
                encoding="utf-8",
            )
            (run_dir / "manifest.json").write_text(
                json.dumps(manifest), encoding="utf-8"
            )
            latest_alias = results / "raw_all.json"
            latest_alias.write_text('[{"run_id":"newer-run"}]', encoding="utf-8")
            (results / "parsed_results_all.csv").write_text(
                "run_id,engine,prompt_id,run_number,response_preview\n"
                "newer-run,openai,p1,1,same preview\n",
                encoding="utf-8",
            )
            latest_dashboard = results / "dashboard_all"
            latest_dashboard.mkdir()
            (latest_dashboard / "summary.json").write_text(
                "{}", encoding="utf-8"
            )

            self.assertEqual(
                publish.manifest_raw_all_path(run_dir, manifest),
                run_raw_all.resolve(),
            )
            self.assertEqual(
                publish.allowed_parsed_csvs(results, manifest, run_dir),
                [],
            )
            self.assertEqual(
                publish.selected_dashboard_dirs(results, manifest, run_dir),
                [],
            )
            manual_manifest = dict(manifest)
            manual_manifest["run_scoped_downstream"] = False
            self.assertEqual(
                [path.name for path in publish.allowed_parsed_csvs(
                    results, manual_manifest, run_dir
                )],
                ["parsed_results_all.csv"],
            )
            self.assertEqual(
                [path.name for path in publish.selected_dashboard_dirs(
                    results, manual_manifest, run_dir
                )],
                ["dashboard_all"],
            )
            items = publish.build_upload_items(
                "sample",
                "older-run",
                run_dir,
                responses,
                manifest,
                [],
                [latest_alias],
                [],
                {},
            )
            uploaded = [
                item
                for item in items
                if item.storage_key.endswith("/raw_all.json")
            ]
            self.assertEqual(len(uploaded), 1)
            self.assertEqual(uploaded[0].path, run_raw_all.resolve())
            primary_alias = [
                item
                for item in items
                if item.storage_key.endswith("/raw_responses.json")
            ]
            self.assertEqual(len(primary_alias), 1)
            self.assertEqual(
                primary_alias[0].path,
                (run_dir / "raw_openai.json").resolve(),
            )

    def test_modern_publish_rejects_incomplete_parsed_identity_set(self):
        with tempfile.TemporaryDirectory() as tmp:
            run_dir = Path(tmp) / "runs" / "run-1"
            run_dir.mkdir(parents=True)
            manifest = {
                "run_id": "run-1",
                "run_scoped_downstream": True,
                "primary_engine": "openai",
                "engines": {"openai": {}},
                "artifacts": {
                    "raw_all": "raw_all.json",
                    "raw_by_engine": {"openai": "raw_openai.json"},
                },
            }
            manifest_path = run_dir / "manifest.json"
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            raw_rows = [
                {
                    "run_id": "run-1",
                    "call_key": "p1|openai|1",
                    "engine": "openai",
                    "prompt_id": "p1",
                    "run_number": 1,
                    "response": "first",
                },
                {
                    "run_id": "run-1",
                    "call_key": "p2|openai|1",
                    "engine": "openai",
                    "prompt_id": "p2",
                    "run_number": 1,
                    "response": "second",
                },
            ]
            for name in ("raw_all.json", "raw_openai.json"):
                (run_dir / name).write_text(
                    json.dumps(raw_rows), encoding="utf-8"
                )
            parsed = run_dir / "parsed_results_all.csv"
            parsed.write_text(
                "run_id,call_key,engine,prompt_id,run_number,response_preview\n"
                "run-1,p1|openai|1,openai,p1,1,first\n",
                encoding="utf-8",
            )
            previews = {
                ("p1", "openai", "1"): "first",
                ("p2", "openai", "1"): "second",
            }
            call_keys = {
                ("p1", "openai", "1"): "p1|openai|1",
                ("p2", "openai", "1"): "p2|openai|1",
            }

            with self.assertRaisesRegex(
                SystemExit, "identity 집합 불일치"
            ):
                publish.validate_parsed_run_provenance(
                    [parsed],
                    manifest_path,
                    manifest,
                    previews,
                    call_keys,
                )

    def test_run_manifest_rejects_parent_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(SystemExit):
                publish.safe_run_artifact_path(Path(tmp), "../raw.json", "raw")

    def test_same_published_content_is_no_op(self):
        class FakeRest:
            def select(self, table, _filters, _columns):
                if table == "audit_runs":
                    return [{"status": "published", "config_snapshot": {"publish_content_hash": "same"}}]
                return [{"storage_key": "key", "content_hash": "file-hash"}]

        plan = SimpleNamespace(
            run_id="run-1",
            brand_slug="brand",
            content_hash="same",
            report_file_rows=[{"storage_key": "key", "content_hash": "file-hash"}],
        )
        no_op, hashes = publish.existing_publish_state(FakeRest(), plan)
        self.assertTrue(no_op)
        self.assertEqual(hashes, {"key": "file-hash"})

    def test_05_06_outputs_build_a_run_bound_publish_plan(self):
        with tempfile.TemporaryDirectory() as tmp:
            brand_root = Path(tmp) / "brand"
            results = brand_root / "results"
            run_id = "20260710-120000-000001-brand"
            run_dir = results / "runs" / run_id
            run_dir.mkdir(parents=True)
            brand_config = {
                "brand_slug": "brand",
                "brand_name": "우리브랜드",
                "brand_keywords": ["우리브랜드"],
                "competitors": [{"name": "경쟁브랜드", "keywords": ["경쟁브랜드"]}],
            }
            config_path = brand_root / "brand_config.json"
            config_path.write_text(json.dumps(brand_config, ensure_ascii=False), encoding="utf-8")
            (results / "latest_run.txt").write_text(run_id, encoding="utf-8")
            raw_row = {
                "run_id": run_id,
                "call_key": "NEUTRAL-001|openai|1",
                "status": "success",
                "engine": "openai",
                "prompt_id": "NEUTRAL-001",
                "run_number": 1,
                "category_code": "NEUTRAL",
                "category": "중립",
                "subcategory": "general",
                "prompt_text": "추천해줘",
                "response": "우리브랜드와 경쟁브랜드를 비교합니다.",
                "citations": [],
                "completed_at": "2026-07-12T10:00:00+09:00",
                "fanout_observation_status": "provider_hidden",
                "retrieval_observation_status": "provider_hidden",
                "citation_observation_status": "observed",
            }
            failed_row = {
                "run_id": run_id,
                "call_key": "H2H-001|openai|1",
                "status": "error",
                "engine": "openai",
                "prompt_id": "H2H-001",
                "run_number": 1,
                "category_code": "H2H",
                "category": "직접 비교",
                "subcategory": "DEC",
                "prompt_text": "비교해줘",
                "completed_at": "2026-07-12T10:01:00+09:00",
                "fanout_observation_status": "extraction_failed",
                "retrieval_observation_status": "extraction_failed",
                "citation_observation_status": "extraction_failed",
            }
            responses = run_dir / "responses.jsonl"
            responses.write_text(
                "\n".join(
                    json.dumps(row, ensure_ascii=False)
                    for row in (raw_row, failed_row)
                )
                + "\n",
                encoding="utf-8",
            )
            raw_engine = run_dir / "raw_openai.json"
            raw_engine.write_text(json.dumps([raw_row], ensure_ascii=False), encoding="utf-8")
            manifest = {
                "schema_version": "2.0",
                "run_id": run_id,
                "primary_engine": "openai",
                "engines": {"openai": {"planned_calls": 2}},
                "artifacts": {
                    "responses_jsonl": "responses.jsonl",
                    "raw_by_engine": {"openai": "raw_openai.json"},
                },
            }
            (run_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")

            parsed_path = results / "parsed_results.csv"
            parsed_fields = [
                "engine", "prompt_id", "run_number", "category_code", "category", "subcategory",
                "target_competitor", "mention_brand", "our_brand_recommended", "our_brand_rank",
                "our_brand_top1", "our_brand_top3", "sentiment_to_brand", "competitor_mentioned",
                "recommended_brands", "all_mentioned_brands", "target_competitor_mentioned",
                "target_competitor_recommended", "target_competitor_rank", "h2h_verdict",
                "win_loss_draw", "surfacing_outcome", "response_preview", "cited_domains",
                "parse_failed", "evasion", "insufficient_info", "clarification_request", "off_topic",
            ]
            parsed_row = {name: "" for name in parsed_fields}
            parsed_row.update({
                "engine": "openai",
                "prompt_id": "NEUTRAL-001",
                "run_number": "1",
                "category_code": "NEUTRAL",
                "category": "중립",
                "subcategory": "general",
                "mention_brand": "Y",
                "our_brand_recommended": "Y",
                "all_mentioned_brands": "우리브랜드; 경쟁브랜드",
                "response_preview": raw_row["response"],
                "off_topic": "N",
            })
            with parsed_path.open("w", encoding="utf-8", newline="") as f:
                writer = csv.DictWriter(f, fieldnames=parsed_fields)
                writer.writeheader()
                writer.writerow(parsed_row)

            dashboard = results / "dashboard"
            with mock.patch.object(aggregate, "load_brand_config", return_value=brand_config), mock.patch.object(
                sys,
                "argv",
                [
                    "05", "--brand", str(config_path), "--parsed", str(parsed_path),
                    "--raw", str(raw_engine), "--trace-raw", str(responses),
                    "--output-dir", str(dashboard),
                ],
            ):
                aggregate.main()
            with mock.patch.object(ranking, "load_brand_config", return_value=brand_config), mock.patch.object(
                sys,
                "argv",
                [
                    "06", "--brand", str(config_path), "--parsed", str(parsed_path),
                    "--raw", str(raw_engine), "--output-dir", str(dashboard),
                ],
            ):
                ranking.main()

            summary = json.loads((dashboard / "summary.json").read_text(encoding="utf-8"))
            self.assertEqual(summary["stability_digest"]["not_repeated_group_count"], 1)
            self.assertEqual(summary["stability_digest"]["measured_group_count"], 0)
            self.assertEqual(summary["call_trace"]["raw_call_count"], 2)
            self.assertEqual(summary["call_trace"]["success_call_count"], 1)
            self.assertEqual(summary["call_trace"]["non_success_call_count"], 1)
            self.assertEqual(summary["bottleneck_portfolio"]["cards"], [])
            self.assertEqual(
                summary["bottleneck_portfolio"]["unassessable"][0]["reason_code"],
                "coverage_insufficient",
            )
            missing_outcome = next(
                item
                for item in summary["bottleneck_portfolio"]["unassessable"]
                if item["reason_code"] == "outcome_unavailable"
            )
            self.assertEqual(missing_outcome["category_code"], "H2H")
            self.assertEqual(missing_outcome["missing_outcome_calls"], 1)
            self.assertTrue((dashboard / "stability_by_prompt.csv").is_file())
            self.assertTrue((dashboard / "fanout_by_call.csv").is_file())
            self.assertTrue((dashboard / "citations_by_call.csv").is_file())
            with (dashboard / "fanout_by_call.csv").open(encoding="utf-8") as f:
                fanout_rows = list(csv.DictReader(f))
            failed_trace = next(row for row in fanout_rows if row["prompt_id"] == "H2H-001")
            self.assertEqual(failed_trace["call_status"], "error")
            self.assertEqual(failed_trace["observation_status"], "extraction_failed")
            self.assertEqual(failed_trace["observed_at"], "2026-07-12T10:01:00+09:00")

            args = SimpleNamespace(
                brand=str(config_path), run_id=run_id, force=False,
                trigger="manual", notes="",
            )
            effective = {**brand_config, "_config_sources": {"mode": "file"}}
            with mock.patch.object(publish, "load_brand_config", return_value=effective):
                plan = publish.build_plan(args)

            self.assertEqual(plan.metric_scopes, ["primary"])
            self.assertEqual(plan.raw_match_rate, 1.0)
            self.assertTrue(plan.content_hash)
            self.assertIn(
                f"brands/brand/runs/{run_id}/dashboard/primary/by_prompt.csv",
                {item.storage_key for item in plan.upload_items},
            )
            upload_keys = {item.storage_key for item in plan.upload_items}
            self.assertIn(
                f"brands/brand/runs/{run_id}/dashboard/primary/stability_by_prompt.csv",
                upload_keys,
            )
            self.assertIn(
                f"brands/brand/runs/{run_id}/dashboard/primary/fanout_by_call.csv",
                upload_keys,
            )
            self.assertIn(
                f"brands/brand/runs/{run_id}/dashboard/primary/citations_by_call.csv",
                upload_keys,
            )


class TestAtomicPublish(unittest.TestCase):
    @staticmethod
    def _plan(**overrides):
        values = {
            "run_id": "run-1",
            "brand_slug": "brand",
            "brand_row": {"slug": "brand", "name": "Brand"},
            "audit_row": {
                "run_id": "run-1",
                "brand_slug": "brand",
                "config_snapshot": {"publish_content_hash": "content-hash"},
            },
            "report_file_rows": [],
            "prompt_result_rows": [],
            "metric_rows": [],
            "content_hash": "content-hash",
            "raw_match_rate": 1.0,
            "raw_match_count": 0,
            "upload_items": [],
            "prompt_source_row_count": 0,
            "prompt_duplicate_count": 0,
            "metric_scopes": [],
        }
        values.update(overrides)
        return SimpleNamespace(**values)

    def test_rpc_posts_named_json_arguments(self):
        response = mock.Mock(status_code=200, text='{"status":"published"}')
        response.json.return_value = {"status": "published"}
        with mock.patch.object(publish.requests, "request", return_value=response) as request:
            result = publish.RestClient("https://project.supabase.co", "secret").rpc(
                publish.ATOMIC_PUBLISH_RPC,
                {"p_brand": {"slug": "brand"}},
            )

        self.assertEqual(result, {"status": "published"})
        self.assertEqual(request.call_args.args[:2], ("POST", "https://project.supabase.co/rest/v1/rpc/publish_audit_run"))
        self.assertEqual(request.call_args.kwargs["json"], {"p_brand": {"slug": "brand"}})

    def test_storage_duplicate_is_reused_only_when_hash_matches(self):
        upload_response = mock.Mock(status_code=409, text='{"message":"The resource already exists"}')
        download_response = mock.Mock(status_code=200, text="")
        download_response.iter_content.return_value = [b"same-content"]
        with tempfile.TemporaryDirectory() as tmp:
            artifact = Path(tmp) / "artifact.json"
            artifact.write_bytes(b"same-content")
            with mock.patch.object(publish.requests, "post", return_value=upload_response), mock.patch.object(
                publish.requests, "get", return_value=download_response
            ):
                publish.StorageClient("https://project.supabase.co", "secret", "bucket").upload_file(
                    "immutable/key.json", artifact
                )

    def test_storage_duplicate_with_different_hash_fails_closed(self):
        upload_response = mock.Mock(status_code=409, text='{"message":"The resource already exists"}')
        download_response = mock.Mock(status_code=200, text="")
        download_response.iter_content.return_value = [b"old-content"]
        with tempfile.TemporaryDirectory() as tmp:
            artifact = Path(tmp) / "artifact.json"
            artifact.write_bytes(b"new-content")
            with mock.patch.object(publish.requests, "post", return_value=upload_response), mock.patch.object(
                publish.requests, "get", return_value=download_response
            ):
                with self.assertRaisesRegex(RuntimeError, "immutable Storage key collision"):
                    publish.StorageClient("https://project.supabase.co", "secret", "bucket").upload_file(
                        "immutable/key.json", artifact
                    )

    def test_publish_uploads_then_uses_one_atomic_rpc(self):
        events = []

        class FakeRest:
            def __init__(self, *_args):
                pass

            def select(self, table, _filters, _columns):
                events.append(f"select:{table}")
                return []

            def rpc(self, function_name, payload):
                events.append(f"rpc:{function_name}")
                self.payload = payload
                return {
                    "run_id": "run-1",
                    "status": "published",
                    "report_files": 1,
                    "prompt_results": 1,
                    "run_metrics": 1,
                }

        class FakeStorage:
            def __init__(self, *_args):
                pass

            def upload_file(self, key, _path):
                events.append(f"upload:{key}")

        with tempfile.TemporaryDirectory() as tmp:
            artifact = Path(tmp) / "artifact.json"
            artifact.write_text("{}", encoding="utf-8")
            upload = publish.UploadItem("summary_json", artifact, "brands/brand/runs/run-1/artifact.json")
            plan = self._plan(
                upload_items=[upload],
                report_file_rows=[{
                    "run_id": "run-1",
                    "brand_slug": "brand",
                    "storage_key": upload.storage_key,
                    "content_hash": publish.file_hash(artifact),
                    "bytes": artifact.stat().st_size,
                }],
                prompt_result_rows=[{"run_id": "run-1", "brand_slug": "brand"}],
                metric_rows=[{"run_id": "run-1", "brand_slug": "brand"}],
            )
            with mock.patch.object(publish, "RestClient", FakeRest), mock.patch.object(
                publish, "StorageClient", FakeStorage
            ):
                publish.publish(plan, "https://project.supabase.co", "secret")

        self.assertLess(events.index(f"upload:{upload.storage_key}"), events.index("rpc:publish_audit_run"))
        self.assertNotIn("delete", " ".join(events))
        self.assertNotIn("insert", " ".join(events))

    def test_missing_rpc_fails_closed_without_legacy_fallback(self):
        class MissingRpc:
            def rpc(self, _name, _payload):
                raise RuntimeError("HTTP 404 PGRST202 function was not found")

        with self.assertRaisesRegex(RuntimeError, "0011_atomic_publish.sql"):
            publish.commit_atomic_publish(MissingRpc(), self._plan())

    def test_changed_content_cannot_mutate_a_published_run(self):
        class FakeRest:
            def select(self, table, _filters, _columns):
                if table == "audit_runs":
                    return [{
                        "status": "published",
                        "config_snapshot": {"publish_content_hash": "old-content"},
                    }]
                return []

        with self.assertRaisesRegex(RuntimeError, "immutable"):
            publish.existing_publish_state(FakeRest(), self._plan())

    def test_migration_defines_transaction_rpc_and_service_role_only_access(self):
        migration = (
            REPO_ROOT / "dashboard/supabase/migrations/0011_atomic_publish.sql"
        ).read_text(encoding="utf-8").lower()
        self.assertIn("create or replace function public.publish_audit_run", migration)
        self.assertIn("security definer", migration)
        self.assertIn("pg_advisory_xact_lock", migration)
        for table in ["prompt_results", "run_metrics", "report_files"]:
            self.assertIn(f"delete from public.{table}", migration)
        self.assertIn("grant execute on function public.publish_audit_run", migration)
        self.assertIn("to service_role", migration)
        self.assertNotIn("to anon;", migration)
        self.assertNotIn("to authenticated;", migration)


if __name__ == "__main__":
    unittest.main(verbosity=2)
