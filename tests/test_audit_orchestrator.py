"""Regression tests for the content-checkpointed audit orchestrator."""

from __future__ import annotations

import csv
import json
import os
import re
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from audit_pipeline import run as orchestrator
from audit_pipeline import brand as orch_brand
from audit_pipeline import cli as orch_cli
from audit_pipeline import geo_runs as orch_geo_runs
from audit_pipeline import inputs as orch_inputs
from audit_pipeline import judges as orch_judges
from audit_pipeline import settings as orch_settings
from audit_pipeline import stages_geo as orch_stages_geo


class AuditOrchestratorTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.brand_dir = Path(self.temp.name) / "sample"
        self.brand_dir.mkdir()
        self.cfg = self.brand_dir / "brand_config.json"
        self.cfg.write_text(
            json.dumps(
                {
                    "brand_name": "Sample",
                    "brand_slug": "sample",
                    "geo_audit": {"enabled": True},
                }
            ),
            encoding="utf-8",
        )
        intake_dir = self.brand_dir / "intake"
        intake_dir.mkdir()
        self.intake = intake_dir / "intake_2026-07-10.json"
        self.intake.write_text('{"site_url":"https://example.com"}', encoding="utf-8")
        self.prompts = self.brand_dir / "prompts.csv"
        self.prompts.write_text("prompt_id,prompt_text\np1,question\n", encoding="utf-8")

    def tearDown(self) -> None:
        self.temp.cleanup()

    @staticmethod
    def _arg(extra, name: str) -> str:
        return extra[extra.index(name) + 1]

    @staticmethod
    def _artifact_entry(path: Path, owner: str) -> dict:
        return {
            "path": path.name,
            "sha256": orchestrator._sha256_file(str(path)),
            "bytes": path.stat().st_size,
            "owner": owner,
        }

    def _write_parsed(self, path: Path, **overrides) -> None:
        row = {
            "run_id": "run-1",
            "call_key": "p1|openai|1",
            "engine": "openai",
            "prompt_id": "p1",
            "run_number": "1",
            "parse_failed": "N",
            "parse_cost_ambiguous": "N",
            "parser_mode": "llm_structured_output",
            "parse_invocation_id": f"test-{time.time_ns()}",
            "parse_reused": "N",
            "parse_estimated_cost_usd": "0",
            "parser_model": "parser-model",
            "parse_input_tokens": "1",
            "parse_output_tokens": "1",
            "parse_cache_read_tokens": "0",
            "parse_cache_write_tokens": "0",
            "parsed_schema_version": orchestrator.PARSED_SCHEMA_VERSION,
            "category_code": "NEUTRAL",
            "subcategory": "general",
            "mention_brand": "N",
            "our_brand_recommended": "N",
            "our_brand_rank": "",
            "our_brand_top1": "N",
            "our_brand_top3": "N",
            "sentiment_to_brand": "",
            "recommended_brands": "",
            "all_mentioned_brands": "",
            "top1_brand": "",
            "target_competitor": "",
            "target_competitor_mentioned": "N",
            "target_competitor_recommended": "N",
            "target_competitor_rank": "",
            "target_competitor_top1": "N",
            "win_loss_draw": "",
            "surfacing_outcome": "",
            "evasion": "N",
            "insufficient_info": "N",
            "insufficient_info_level": "none",
            "insufficient_info_subject": "general",
            "clarification_request": "N",
            "off_topic": "N",
            "analysis_intent_id": "p1",
            "intent_fallback_used": "Y",
            "is_longtail": "N",
            "lang": "ko",
            "analysis_contract_version": "geo-diagnostic-v1",
            "prompt_analysis_contract_status": "complete",
            "execution_surface": "provider_api",
            "api_product": "openai_responses",
            "search_policy": "forced",
            "fanout_observation_status": "observed",
            "retrieval_observation_status": "provider_hidden",
            "citation_observation_status": "observed",
            "owned_cited_state": "not_observed",
            "owned_retrieved_state": "unknown",
        }
        for field in orchestrator.PARSED_METRIC_REQUIRED_FIELDS:
            row.setdefault(field, "")
        row.update({key: str(value) for key, value in overrides.items()})
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=list(row))
            writer.writeheader()
            writer.writerow(row)

    def _write_dashboard_manifest(self, output: Path, extra, artifact_names) -> None:
        parsed = Path(self._arg(extra, "--parsed"))
        raw = Path(self._arg(extra, "--raw"))
        trace_raw = Path(self._arg(extra, "--trace-raw"))
        manifest = {
            "schema_version": "dashboard_artifacts_v1",
            "source": {
                "name": parsed.name,
                "sha256": orchestrator._sha256_file(str(parsed)),
                "bytes": parsed.stat().st_size,
                "raw": {
                    "name": raw.name,
                    "sha256": orchestrator._sha256_file(str(raw)),
                    "bytes": raw.stat().st_size,
                },
                "trace_raw": {
                    "name": trace_raw.name,
                    "sha256": orchestrator._sha256_file(str(trace_raw)),
                    "bytes": trace_raw.stat().st_size,
                },
            },
            "artifacts": [
                self._artifact_entry(output / name, "05_aggregate_dashboard")
                for name in artifact_names
            ],
        }
        (output / "dashboard_manifest.json").write_text(
            json.dumps(manifest), encoding="utf-8"
        )

    def _write_ranking_outputs(self, extra, names, payload=None) -> None:
        output = Path(self._arg(extra, "--output-dir"))
        output.mkdir(parents=True, exist_ok=True)
        manifest_path = output / "dashboard_manifest.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["artifacts"] = [
            item
            for item in manifest["artifacts"]
            if item.get("owner") != "06_brand_ranking"
        ]
        for name in names:
            path = output / f"{name}_brand_ranking.json"
            path.write_text(
                json.dumps(payload if payload is not None else {"rows": []}),
                encoding="utf-8",
            )
            manifest["artifacts"].append(
                self._artifact_entry(path, "06_brand_ranking")
            )
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    def _write_geo_output(self, script: str, extra) -> None:
        if script == "03_run_audit.py":
            run_id = self._arg(extra, "--resume")
            run_dir = self.brand_dir / "results" / "runs" / run_id
            run_dir.mkdir(parents=True, exist_ok=True)
            (run_dir / "raw_openai.json").write_text(
                '[{"engine":"openai","prompt_id":"p1","run_number":1}]', encoding="utf-8"
            )
            (run_dir / "responses.jsonl").write_text(
                '{"status":"success","engine":"openai","prompt_id":"p1","run_number":1}\n',
                encoding="utf-8",
            )
            (run_dir / "manifest.json").write_text(
                json.dumps({
                    "primary_engine": "openai",
                    "budget": {"spent_usd": 0.25},
                    "artifacts": {"responses_jsonl": "responses.jsonl"},
                }),
                encoding="utf-8",
            )
        elif script == "04_parse_responses.py":
            parsed = Path(self._arg(extra, "--parsed"))
            self._write_parsed(parsed)
        elif script == "05_aggregate_dashboard.py":
            output = Path(self._arg(extra, "--output-dir"))
            output.mkdir(parents=True, exist_ok=True)
            (output / "summary.json").write_text('{"ok":true}', encoding="utf-8")
            self._write_dashboard_manifest(output, extra, ["summary.json"])
        elif script == "06_brand_ranking.py":
            self._write_ranking_outputs(extra, ["neutral"])

    def test_file_signature_uses_content_not_mtime(self) -> None:
        first = orchestrator._intake_signature(str(self.intake))
        stat = self.intake.stat()
        os.utime(self.intake, (stat.st_atime + 100, stat.st_mtime + 100))
        self.assertEqual(first, orchestrator._intake_signature(str(self.intake)))

        self.intake.write_text('{"site_url":"https://changed.example"}', encoding="utf-8")
        self.assertNotEqual(first, orchestrator._intake_signature(str(self.intake)))

    def test_non_finite_geo_budget_is_rejected_before_any_stage(self) -> None:
        with mock.patch.object(orch_stages_geo, "_run_pipeline_step") as run_step:
            outcome = orchestrator._run_geo(
                str(self.brand_dir),
                "sample",
                str(self.cfg),
                {"max_calls": 2, "max_cost_usd": "Infinity"},
            )
        self.assertFalse(outcome["ok"])
        self.assertIn("finite", outcome["error"])
        run_step.assert_not_called()

    def test_run_id_and_manifest_artifact_contract(self) -> None:
        runs_dir = self.brand_dir / "results" / "runs"
        runs_dir.mkdir(parents=True)
        run_id = orchestrator._new_run_id(str(runs_dir), "My Brand 한글")
        self.assertRegex(run_id, r"^\d{8}-\d{6}-\d{6}-my-brand$")

        run_dir = runs_dir / run_id
        artifact = run_dir / "artifacts" / "raw_openai.json"
        artifact.parent.mkdir(parents=True)
        artifact.write_text('[{"prompt_id":"p1"}]', encoding="utf-8")
        (run_dir / "manifest.json").write_text(
            json.dumps({
                "primary_engine": "openai",
                "artifacts": {"raw_by_engine": {"openai": "artifacts/raw_openai.json"}},
            }),
            encoding="utf-8",
        )
        self.assertEqual(orchestrator._select_run_raw(str(run_dir)), str(artifact))

        trace = run_dir / "responses.jsonl"
        trace.write_text('{"call_key":"p1|openai|1"}\n', encoding="utf-8")
        manifest = json.loads((run_dir / "manifest.json").read_text(encoding="utf-8"))
        manifest["artifacts"]["responses_jsonl"] = "responses.jsonl"
        (run_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        self.assertEqual(orchestrator._select_run_trace_raw(str(run_dir)), str(trace))

    def test_parse_checkpoint_rejects_failed_or_mismatched_rows(self) -> None:
        raw = self.brand_dir / "raw.json"
        parsed = self.brand_dir / "parsed.csv"
        raw.write_text(
            '[{"engine":"openai","prompt_id":"p1","run_number":1}]',
            encoding="utf-8",
        )
        self._write_parsed(
            parsed, parse_invocation_id="inv-1", parse_estimated_cost_usd="0.25"
        )
        self.assertEqual(
            orchestrator._validate_parsed_output(str(parsed), str(raw)),
            (True, ""),
        )

        self._write_parsed(parsed, search_policy="")
        ok, error = orchestrator._validate_parsed_output(str(parsed), str(raw))
        self.assertFalse(ok)
        self.assertIn("M0-B 계약 값 누락", error)

        parsed.write_text(
            "engine,prompt_id,run_number,parse_failed,parse_cost_ambiguous,parser_mode,"
            "parse_invocation_id,parse_reused\n"
            "openai,p1,1,N,N,llm_structured_output,inv-missing,N\n",
            encoding="utf-8",
        )
        ok, error = orchestrator._validate_parsed_output(str(parsed), str(raw))
        self.assertFalse(ok)
        self.assertIn("필수 parser 계약 컬럼 누락", error)

        self._write_parsed(
            parsed,
            parse_failed="Y",
            parse_cost_ambiguous="Y",
            parse_invocation_id="inv-ambiguous",
        )
        ok, error = orchestrator._validate_parsed_output(str(parsed), str(raw))
        self.assertFalse(ok)
        self.assertTrue(error.startswith(orchestrator.AMBIGUOUS_PAID_OUTCOME))

        self._write_parsed(
            parsed,
            parse_failed="Y",
            parse_invocation_id="inv-2",
            parse_estimated_cost_usd="0.25",
        )
        ok, error = orchestrator._validate_parsed_output(str(parsed), str(raw))
        self.assertFalse(ok)
        self.assertIn("parse_failed 1건", error)

        self._write_parsed(
            parsed,
            parse_failed="",
            parse_invocation_id="inv-blank",
            parse_estimated_cost_usd="0.25",
        )
        ok, error = orchestrator._validate_parsed_output(str(parsed), str(raw))
        self.assertFalse(ok)
        self.assertIn("parse_failed 1건", error)

        self._write_parsed(
            parsed,
            prompt_id="other",
            parse_invocation_id="inv-3",
            parse_estimated_cost_usd="0.25",
        )
        ok, error = orchestrator._validate_parsed_output(str(parsed), str(raw))
        self.assertFalse(ok)
        self.assertIn("row set/order", error)

    def test_parse_checkpoint_enforces_rank_invariants(self) -> None:
        raw = self.brand_dir / "raw.json"
        parsed = self.brand_dir / "parsed.csv"
        raw.write_text(
            '[{"engine":"openai","prompt_id":"p1","run_number":1}]',
            encoding="utf-8",
        )

        valid_ranked = {
            "mention_brand": "Y",
            "our_brand_recommended": "Y",
            "our_brand_rank": "2",
            "our_brand_top3": "Y",
            "target_competitor": "Target",
            "target_competitor_mentioned": "Y",
            "target_competitor_recommended": "Y",
            "target_competitor_rank": "1",
            "target_competitor_top1": "Y",
        }
        self._write_parsed(parsed, **valid_ranked)
        self.assertEqual(
            orchestrator._validate_parsed_output(str(parsed), str(raw)),
            (True, ""),
        )

        cases = [
            ({"our_brand_rank": "0"}, "양의 정수"),
            ({"our_brand_rank": "1.5"}, "양의 정수"),
            ({"our_brand_top1": "Y"}, "top1=Y이면 rank=1"),
            (
                {
                    "mention_brand": "Y",
                    "our_brand_recommended": "Y",
                    "our_brand_rank": "1",
                    "our_brand_top1": "Y",
                    "our_brand_top3": "N",
                },
                "top1=Y이면 top3=Y",
            ),
            (
                {
                    "mention_brand": "Y",
                    "our_brand_recommended": "Y",
                    "our_brand_rank": "4",
                    "our_brand_top3": "Y",
                },
                "top3=Y이면 rank는 1..3",
            ),
            (
                {"mention_brand": "Y", "our_brand_rank": "2"},
                "rank는 mention/recommended=Y",
            ),
            ({"target_competitor_top1": "Y"}, "top1=Y이면 rank=1"),
            (
                {
                    "target_competitor_mentioned": "Y",
                    "target_competitor_rank": "2",
                },
                "rank는 mentioned/recommended=Y",
            ),
            ({"our_brand_top1": ""}, "Y/N이어야 함"),
        ]
        for overrides, expected in cases:
            with self.subTest(overrides=overrides):
                self._write_parsed(parsed, **overrides)
                ok, error = orchestrator._validate_parsed_output(
                    str(parsed), str(raw)
                )
                self.assertFalse(ok)
                self.assertIn(expected, error)

    def test_parse_invocation_cost_counts_only_rows_called_this_time(self) -> None:
        parsed = self.brand_dir / "parsed.csv"
        parsed.write_text(
            "parse_invocation_id,parse_reused,parse_estimated_cost_usd\n"
            "inv-new,Y,9.0\n"
            "inv-new,N,0.125\n",
            encoding="utf-8",
        )
        self.assertEqual(
            orchestrator._parse_invocation_cost(str(parsed), "inv-old"),
            (True, 0.125, ""),
        )
        ok, cost, error = orchestrator._parse_invocation_cost(str(parsed), "inv-new")
        self.assertFalse(ok)
        self.assertEqual(cost, 0.0)
        self.assertIn("갱신하지 않음", error)

        parsed.write_text(
            "parse_invocation_id,parse_reused,parse_estimated_cost_usd\n"
            "inv-nan,N,nan\n",
            encoding="utf-8",
        )
        ok, cost, error = orchestrator._parse_invocation_cost(str(parsed))
        self.assertFalse(ok)
        self.assertEqual(cost, 0.0)
        self.assertIn("finite", error)

    def test_state_write_is_atomic_and_stage_tuple_is_complete(self) -> None:
        output = self.brand_dir / "artifact.txt"
        output.write_text("done", encoding="utf-8")
        orchestrator._record_stage(
            str(self.brand_dir), "example", "input-sha", "success",
            output_path=str(output), run_id="run-1", cost=0.5,
        )
        state = orchestrator._read_state(str(self.brand_dir))
        checkpoint = state["stages"]["example"]
        self.assertTrue(
            {"input_hash", "status", "output_hash", "run_id", "cost", "error"}
            <= set(checkpoint)
        )
        self.assertEqual(checkpoint["output_hash"], orchestrator._sha256_file(str(output)))
        self.assertFalse(list(self.brand_dir.glob("..audit_state.json.*")))

    def test_ambiguous_paid_geo_failure_blocks_automatic_retry(self) -> None:
        message = orchestrator._geo_failure(
            str(self.brand_dir),
            "geo.04",
            "input",
            f"{orchestrator.AMBIGUOUS_PAID_OUTCOME} timeout before invocation ledger",
        )
        self.assertIn("--force 필요", message)
        self.assertEqual(
            orchestrator._checkpoint(str(self.brand_dir), "geo.04")["status"],
            "blocked",
        )

    def test_brand_lock_rejects_overlapping_orchestrator(self) -> None:
        with orchestrator._brand_lock(str(self.brand_dir)) as first:
            self.assertTrue(first)
            with orchestrator._brand_lock(str(self.brand_dir)) as second:
                self.assertFalse(second)

    def test_runtime_snapshot_ignores_unrelated_site_config(self) -> None:
        first = orchestrator._audit_runtime_snapshot(
            {"site": {"url": "https://one.example"}, "audit_settings": {"repeat_count": 1}},
            {"engines": "openai"},
        )
        second = orchestrator._audit_runtime_snapshot(
            {"site": {"url": "https://two.example"}, "audit_settings": {"repeat_count": 1}},
            {"engines": "openai"},
        )
        self.assertEqual(first, second)

    def test_audit_runtime_snapshot_tracks_non_secret_engine_capabilities(self) -> None:
        values = {
            "ENGINES": {"openai": {"enabled": True, "model": "audit-model"}},
            "OPENAI_API_KEY": "",
        }
        with (
            mock.patch.dict(os.environ, {"OPENAI_API_KEY": ""}),
            mock.patch.object(
                orch_inputs, "get", side_effect=lambda name, default: values.get(name, default)
            ),
            mock.patch.object(orch_inputs.importlib.util, "find_spec", return_value=object()),
        ):
            without_key = orchestrator._audit_runtime_snapshot({}, {})
            values["OPENAI_API_KEY"] = "configured-key"
            with_key = orchestrator._audit_runtime_snapshot({}, {})

        self.assertFalse(without_key["engine_capabilities"]["openai"]["has_key"])
        self.assertTrue(with_key["engine_capabilities"]["openai"]["has_key"])
        self.assertNotEqual(without_key, with_key)

    def test_audit_runtime_snapshot_tracks_pricing_capability_recovery(self) -> None:
        orchestrator._pipeline_import_path()
        import cost_utils

        values = {
            "ENGINES": {"openai": {"enabled": True, "model": "audit-model"}},
            "OPENAI_API_KEY": "configured-key",
        }
        pricing = {"available": False}
        with (
            mock.patch.dict(os.environ, {"OPENAI_API_KEY": ""}),
            mock.patch.object(
                orch_inputs, "get", side_effect=lambda name, default: values.get(name, default)
            ),
            mock.patch.object(orch_inputs.importlib.util, "find_spec", return_value=object()),
            mock.patch.object(
                cost_utils,
                "pricing_error",
                side_effect=lambda _model, _engine: "missing" if not pricing["available"] else "",
            ),
        ):
            unavailable = orchestrator._audit_runtime_snapshot({}, {})
            pricing["available"] = True
            available = orchestrator._audit_runtime_snapshot({}, {})

        self.assertFalse(
            unavailable["engine_capabilities"]["openai"]["pricing_available"]
        )
        self.assertTrue(available["engine_capabilities"]["openai"]["pricing_available"])
        self.assertNotEqual(unavailable, available)

    def test_parser_runtime_contract_tracks_key_mode_and_model_routing(self) -> None:
        values = {
            "ANTHROPIC_API_KEY": "",
            "CLAUDE_MODEL": "fallback",
            "PARSER_CLAUDE_MODEL": "parser-a",
            "PARSER_MODEL_BY_CATEGORY": {"*": "parser-a"},
        }
        with (
            mock.patch.dict(os.environ, {"ANTHROPIC_API_KEY": ""}),
            mock.patch.object(
                orch_inputs, "get", side_effect=lambda name, default: values.get(name, default)
            ),
        ):
            without_key = orchestrator._parser_runtime_contract()
            values["ANTHROPIC_API_KEY"] = "configured-key"
            values["PARSER_MODEL_BY_CATEGORY"] = {"H2H": "parser-b", "*": "parser-a"}
            changed = orchestrator._parser_runtime_contract()
        self.assertFalse(without_key["has_parser_key"])
        self.assertTrue(changed["has_parser_key"])
        self.assertNotEqual(without_key, changed)

    def test_sync_tree_removes_stale_files(self) -> None:
        source = self.brand_dir / "source-dashboard"
        target = self.brand_dir / "dashboard"
        source.mkdir()
        target.mkdir()
        (source / "summary.json").write_text('{"run":2}', encoding="utf-8")
        (target / "summary.json").write_text('{"run":1}', encoding="utf-8")
        (target / "stale.csv").write_text("old", encoding="utf-8")

        orchestrator._sync_tree(str(source), str(target))

        self.assertEqual((target / "summary.json").read_text(encoding="utf-8"), '{"run":2}')
        self.assertFalse((target / "stale.csv").exists())

    def test_report_inputs_use_current_checkpoints_not_stale_blog_markdown(self) -> None:
        tech_md = self.brand_dir / "tech_audit" / "tech_audit_current.md"
        stale_blog_md = self.brand_dir / "blog_audit" / "blog_audit_old.md"
        tech_md.parent.mkdir()
        stale_blog_md.parent.mkdir()
        tech_md.write_text("current tech", encoding="utf-8")
        stale_blog_md.write_text("stale blog", encoding="utf-8")
        orchestrator._record_stage(
            str(self.brand_dir), "tech.judge", "tech-input", "success", output_path=str(tech_md),
        )
        orchestrator._record_stage(
            str(self.brand_dir), "blog.judge", "no-blog", "skipped", output_hash="",
        )

        inputs = orchestrator._report_inputs(str(self.brand_dir), include_geo=False)

        self.assertEqual(inputs, [str(tech_md)])
        self.assertNotIn(str(stale_blog_md), inputs)

    def test_paid_orphan_running_checkpoint_is_fail_closed(self) -> None:
        orchestrator._record_stage(
            str(self.brand_dir), "report", "same-input", "running", run_id="report-1"
        )
        action, _ = orchestrator._stage_action(
            str(self.brand_dir), "report", "same-input", force=False, paid=True
        )
        self.assertEqual(action, "block")
        forced, _ = orchestrator._stage_action(
            str(self.brand_dir), "report", "same-input", force=True, paid=True
        )
        self.assertEqual(forced, "run")

    def test_llm_timeout_is_an_ambiguous_paid_outcome(self) -> None:
        with mock.patch.object(
            orch_judges.subprocess,
            "run",
            side_effect=subprocess.TimeoutExpired(cmd="claude", timeout=orchestrator.JUDGE_TIMEOUT_S),
        ):
            ok, cost, output, error = orchestrator._run_llm_judge(
                str(self.brand_dir), "sample", "report-agent", "report", "haiku",
            )

        self.assertFalse(ok)
        self.assertEqual(cost, 0.0)
        self.assertEqual(output, "")
        self.assertTrue(error.startswith(orchestrator.AMBIGUOUS_PAID_OUTCOME))

    def test_report_uses_absolute_output_path_for_external_brand_directory(self) -> None:
        tech_md = self.brand_dir / "tech_audit" / "tech_audit_current.md"
        tech_md.parent.mkdir()
        tech_md.write_text("current tech", encoding="utf-8")
        orchestrator._record_stage(
            str(self.brand_dir), "tech.judge", "tech-input", "success", output_path=str(tech_md),
        )
        output = self.brand_dir / "report_2026-07-11.md"
        captured = {}

        def fake_run(cmd, **kwargs):
            captured["prompt"] = cmd[cmd.index("-p") + 1]
            captured["cwd"] = kwargs["cwd"]
            output.write_text("report", encoding="utf-8")
            return subprocess.CompletedProcess(
                cmd,
                0,
                stdout=json.dumps({"usage": {"total_cost_usd": 0.125}}),
                stderr="",
            )

        with mock.patch.object(orch_judges.subprocess, "run", side_effect=fake_run):
            ok, cost, actual_output, error = orchestrator._run_report(
                str(self.brand_dir), "sample", "haiku", include_geo=False,
            )

        self.assertTrue(ok, error)
        self.assertEqual(cost, 0.125)
        self.assertEqual(actual_output, str(output))
        self.assertEqual(captured["cwd"], orchestrator.REPO_ROOT)
        self.assertIn(str(output.parent), captured["prompt"])
        self.assertIn(str(tech_md), captured["prompt"])
        self.assertNotIn("brands/sample/report_", captured["prompt"])

    def test_cli_returns_nonzero_for_explicit_brand_without_intake(self) -> None:
        self.intake.unlink()

        self.assertEqual(
            orchestrator.main(["--brand", str(self.cfg), "--no-judge"]),
            1,
        )

    def test_cli_keeps_success_for_matching_checkpoints(self) -> None:
        healthy_noop = {
            "slug": "sample",
            "ran": False,
            "tech": True,
            "blog": True,
            "geo": False,
            "report": True,
            "cost": 0.0,
            "skipped": "모든 단계 체크포인트 일치",
        }
        with mock.patch.object(orch_cli, "run_brand", return_value=healthy_noop):
            self.assertEqual(
                orchestrator.main(["--brand", str(self.cfg), "--no-judge"]),
                0,
            )

    def test_cli_does_not_fail_for_historical_error_after_healthy_noop(self) -> None:
        healthy_noop = {
            "slug": "sample",
            "ran": False,
            "tech": True,
            "blog": True,
            "geo": False,
            "report": True,
            "cost": 0.0,
            "skipped": "모든 단계 체크포인트 일치",
        }
        with (
            mock.patch.object(orch_cli, "run_brand", return_value=healthy_noop),
            mock.patch.object(orch_cli, "_read_state", return_value={"last_error": "old geo failure"}),
        ):
            self.assertEqual(
                orchestrator.main(["--brand", str(self.cfg), "--no-judge"]),
                0,
            )

    def test_ambiguous_judge_outcome_blocks_automatic_retry(self) -> None:
        raw = self.brand_dir / "tech_audit" / "tech.json"
        raw.parent.mkdir()
        raw.write_text("{}", encoding="utf-8")
        ambiguous = f"{orchestrator.AMBIGUOUS_PAID_OUTCOME} timeout"
        with (
            mock.patch.object(orch_settings, "LLM_JUDGE_ENABLED", True),
            mock.patch.object(orch_brand, "_run_verdict", return_value=(False, 0.2, "", ambiguous)) as verdict,
        ):
            first = orchestrator._run_judge_stage(
                str(self.brand_dir), "sample", "tech.judge", "tech_audit", str(raw), "haiku", force=False,
            )
            second = orchestrator._run_judge_stage(
                str(self.brand_dir), "sample", "tech.judge", "tech_audit", str(raw), "haiku", force=False,
            )

        self.assertFalse(first[0])
        self.assertFalse(second[0])
        self.assertEqual(verdict.call_count, 1)
        self.assertEqual(
            orchestrator._checkpoint(str(self.brand_dir), "tech.judge")["status"], "blocked",
        )

    def test_tech_and_blog_collect_judge_resume_independently(self) -> None:
        tech_raw = self.brand_dir / "tech_audit" / "tech_audit_2026-07-10.json"
        blog_raw = self.brand_dir / "blog_audit" / "blog_audit_2026-07-10.json"
        tech_md = tech_raw.with_suffix(".md")
        blog_md = blog_raw.with_suffix(".md")
        calls = {"tech_collect": 0, "tech_judge": 0, "blog_collect": 0, "blog_judge": 0}

        def collect_tech(_cfg):
            calls["tech_collect"] += 1
            tech_raw.parent.mkdir(parents=True, exist_ok=True)
            tech_raw.write_text('{"blog_discovery":{"found":true}}', encoding="utf-8")
            return str(tech_raw)

        def judge_tech(_raw):
            calls["tech_judge"] += 1
            tech_md.write_text("tech verdict", encoding="utf-8")
            return str(tech_md)

        def collect_blog(_cfg):
            calls["blog_collect"] += 1
            blog_raw.parent.mkdir(parents=True, exist_ok=True)
            blog_raw.write_text('{"blog":{"posts_crawled":1}}', encoding="utf-8")
            return str(blog_raw)

        def judge_blog(_raw):
            calls["blog_judge"] += 1
            if calls["blog_judge"] == 1:
                raise RuntimeError("temporary verdict failure")
            blog_md.write_text("blog verdict", encoding="utf-8")
            return str(blog_md)

        with (
            mock.patch.object(orchestrator.tech_collect, "_latest_intake", return_value=str(self.intake)),
            mock.patch.object(orchestrator.tech_collect, "run", side_effect=collect_tech),
            mock.patch.object(orchestrator.tech_verdict, "run", side_effect=judge_tech),
            mock.patch.object(orchestrator.blog_collect, "run", side_effect=collect_blog),
            mock.patch.object(orchestrator.blog_verdict, "run", side_effect=judge_blog),
            mock.patch.object(orch_settings, "REPORT_ENABLED", False),
        ):
            first = orchestrator.run_brand(str(self.cfg), judge=True, geo_allowed=False)
            second = orchestrator.run_brand(
                str(self.cfg),
                judge=True,
                geo_allowed=False,
                reuse_collection_checkpoints=True,
            )
            third = orchestrator.run_brand(
                str(self.cfg),
                judge=True,
                geo_allowed=False,
                reuse_collection_checkpoints=True,
            )

        self.assertEqual(first["skipped"], "판정 단계 실패/차단")
        self.assertIsNone(second["skipped"])
        self.assertEqual(third["skipped"], "모든 단계 체크포인트 일치")
        self.assertEqual(calls, {
            "tech_collect": 1, "tech_judge": 1, "blog_collect": 1, "blog_judge": 2,
        })

    def test_ambiguous_report_outcome_blocks_automatic_retry(self) -> None:
        tech_raw = self.brand_dir / "tech_audit" / "tech.json"
        tech_md = tech_raw.with_suffix(".md")

        def collect_tech(_cfg):
            tech_raw.parent.mkdir(parents=True, exist_ok=True)
            tech_raw.write_text('{"blog_discovery":{"found":false}}', encoding="utf-8")
            return str(tech_raw)

        def judge_tech(_raw):
            tech_md.write_text("tech verdict", encoding="utf-8")
            return str(tech_md)

        ambiguous = f"{orchestrator.AMBIGUOUS_PAID_OUTCOME} timeout"
        with (
            mock.patch.object(orchestrator.tech_collect, "_latest_intake", return_value=str(self.intake)),
            mock.patch.object(orchestrator.tech_collect, "run", side_effect=collect_tech),
            mock.patch.object(orchestrator.tech_verdict, "run", side_effect=judge_tech),
            mock.patch.object(orch_settings, "REPORT_ENABLED", True),
            mock.patch.object(orch_brand, "_run_report", return_value=(False, 0.3, "", ambiguous)) as report,
        ):
            first = orchestrator.run_brand(str(self.cfg), judge=True, geo_allowed=False)
            second = orchestrator.run_brand(str(self.cfg), judge=True, geo_allowed=False)

        self.assertEqual(first["skipped"], "통합 리포트 실패/차단")
        self.assertEqual(second["skipped"], "통합 리포트 실패/차단")
        self.assertEqual(report.call_count, 1)
        self.assertEqual(orchestrator._checkpoint(str(self.brand_dir), "report")["status"], "blocked")

    @mock.patch.object(orch_stages_geo, "_estimate_geo_cost")
    @mock.patch.object(orch_stages_geo, "_run_pipeline_step")
    def test_prompt_metadata_change_reuses_03_and_refreshes_04_contract(
        self, run_step, estimate
    ) -> None:
        estimate.return_value = {
            "cost_usd": 1.0,
            "basis": "test",
            "stages": {"04_parse": 0.25},
        }
        provider_header = (
            "prompt_id,category_code,category,subcategory,prompt_text,target_competitor"
        )

        def write_prompts(
            intent_id: str,
            intent_source: str,
            source_volume: str,
            is_longtail: str,
            lang: str,
        ) -> None:
            self.prompts.write_text(
                provider_header
                + ",intent_id,intent_source,source_volume,is_longtail,lang\n"
                + "p1,NEUTRAL,neutral,general,question,,"
                + f"{intent_id},{intent_source},{source_volume},{is_longtail},{lang}\n",
                encoding="utf-8",
            )

        write_prompts("INTENT-OLD", "keyword", "10", "Y", "ko")
        initial_execution_hash = orchestrator._prompt_execution_contract_sha256(
            str(self.prompts)
        )
        scripts = []

        def fake_step(script, _cfg, extra=None):
            extra = extra or []
            scripts.append(script)
            if script != "04_parse_responses.py":
                self._write_geo_output(script, extra)
                return True, ""

            prompts_path = Path(self._arg(extra, "--prompts"))
            self.assertEqual(prompts_path, self.prompts)
            with prompts_path.open(encoding="utf-8", newline="") as handle:
                reader = csv.DictReader(handle)
                prompt = next(reader)
                fields = set(reader.fieldnames or [])
            required = {
                "intent_id", "intent_source", "source_volume", "is_longtail", "lang"
            }
            complete = required.issubset(fields)
            intent_id = str(prompt.get("intent_id") or "")
            parsed_path = Path(self._arg(extra, "--parsed"))
            self._write_parsed(
                parsed_path,
                intent_id=intent_id,
                analysis_intent_id=intent_id or "p1",
                intent_fallback_used="N" if intent_id else "Y",
                intent_source=prompt.get("intent_source") or "",
                source_volume=prompt.get("source_volume") or "",
                is_longtail=prompt.get("is_longtail") or "",
                lang=prompt.get("lang") or "",
                prompt_analysis_contract_status=(
                    "complete" if complete else "degraded_contract"
                ),
                parse_reused="Y" if parsed_path.exists() else "N",
            )
            return True, ""

        run_step.side_effect = fake_step
        first = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg),
            {"max_calls": 2, "max_cost_usd": 2},
        )
        self.assertTrue(first["ok"], first["error"])
        self.assertEqual(scripts, [
            "03_run_audit.py", "04_parse_responses.py",
            "05_aggregate_dashboard.py", "06_brand_ranking.py",
        ])

        write_prompts("INTENT-NEW", "manual_review", "25", "N", "en")
        self.assertEqual(
            initial_execution_hash,
            orchestrator._prompt_execution_contract_sha256(str(self.prompts)),
        )
        scripts.clear()
        second = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg),
            {"max_calls": 2, "max_cost_usd": 2},
        )
        self.assertTrue(second["ok"], second["error"])
        self.assertEqual(second["run_id"], first["run_id"])
        self.assertEqual(scripts, [
            "04_parse_responses.py", "05_aggregate_dashboard.py", "06_brand_ranking.py",
        ])
        parsed_path = (
            self.brand_dir / "results" / "runs" / first["run_id"] / "parsed_results.csv"
        )
        with parsed_path.open(encoding="utf-8", newline="") as handle:
            current = next(csv.DictReader(handle))
        self.assertEqual(current["intent_id"], "INTENT-NEW")
        self.assertEqual(current["intent_source"], "manual_review")
        self.assertEqual(current["source_volume"], "25")
        self.assertEqual(current["is_longtail"], "N")
        self.assertEqual(current["lang"], "en")
        self.assertEqual(current["parse_reused"], "Y")

        self.prompts.write_text(
            provider_header + "\np1,NEUTRAL,neutral,general,question,\n",
            encoding="utf-8",
        )
        self.assertEqual(
            initial_execution_hash,
            orchestrator._prompt_execution_contract_sha256(str(self.prompts)),
        )
        scripts.clear()
        degraded = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg),
            {"max_calls": 2, "max_cost_usd": 2},
        )
        self.assertTrue(degraded["ok"], degraded["error"])
        self.assertEqual(scripts, [
            "04_parse_responses.py", "05_aggregate_dashboard.py", "06_brand_ranking.py",
        ])
        with parsed_path.open(encoding="utf-8", newline="") as handle:
            current = next(csv.DictReader(handle))
        self.assertEqual(
            current["prompt_analysis_contract_status"], "degraded_contract"
        )
        self.assertEqual(current["intent_id"], "")
        self.assertEqual(current["is_longtail"], "")
        self.assertEqual(current["lang"], "")

    @mock.patch.object(orch_stages_geo, "_estimate_geo_cost")
    @mock.patch.object(orch_stages_geo, "_run_pipeline_step")
    def test_geo_timeout_resumes_the_same_run_id(self, run_step, estimate) -> None:
        estimate.return_value = {"cost_usd": 1.0, "basis": "test"}
        calls = []
        audit_attempts = 0

        def fake_step(script, _cfg, extra=None):
            nonlocal audit_attempts
            extra = extra or []
            calls.append((script, list(extra)))
            if script == "03_run_audit.py":
                audit_attempts += 1
                if audit_attempts == 1:
                    return False, "타임아웃"
            self._write_geo_output(script, extra)
            return True, ""

        run_step.side_effect = fake_step
        first = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg), {"max_calls": 2, "max_cost_usd": 2}
        )
        second = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg), {"max_calls": 2, "max_cost_usd": 2}
        )
        forced = orchestrator._run_geo(
            str(self.brand_dir),
            "sample",
            str(self.cfg),
            {"max_calls": 2, "max_cost_usd": 2},
            force=True,
        )

        self.assertFalse(first["ok"])
        self.assertFalse(second["ok"])
        self.assertIn("AMBIGUOUS_PAID_OUTCOME", second["error"])
        self.assertTrue(forced["ok"], forced["error"])
        audit_calls = [extra for script, extra in calls if script == "03_run_audit.py"]
        self.assertEqual(len(audit_calls), 2)
        self.assertEqual(self._arg(audit_calls[0], "--resume"), self._arg(audit_calls[1], "--resume"))
        self.assertIn("--allow-ambiguous-retry", audit_calls[1])
        self.assertTrue(re.fullmatch(
            r"\d{8}-\d{6}-\d{6}-sample", self._arg(audit_calls[0], "--resume")
        ))

    @mock.patch.object(orch_stages_geo, "_estimate_geo_cost")
    @mock.patch.object(orch_stages_geo, "_run_pipeline_step")
    def test_resume_same_run_with_fewer_engines_does_not_recount_cost(self, run_step, estimate) -> None:
        estimate.return_value = {"cost_usd": 1.0, "basis": "test"}
        calls = []

        def fake_step(script, _cfg, extra=None):
            extra = extra or []
            calls.append((script, list(extra)))
            self._write_geo_output(script, extra)  # run 누적 비용 0.25
            if script == "03_run_audit.py" and "openai,searchapi" in extra:
                return False, "coverage_or_primary_unusable"
            return True, ""

        run_step.side_effect = fake_step
        first = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg),
            {"max_calls": 2, "max_cost_usd": 2, "engines": "openai,searchapi"},
        )
        self.assertFalse(first["ok"])
        self.assertAlmostEqual(first["cost"], 0.25)
        run_id = self._arg(calls[-1][1], "--resume")
        first_hash = orchestrator._checkpoint(str(self.brand_dir), "geo.03")["input_hash"]

        second = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg),
            {"max_calls": 2, "max_cost_usd": 2, "engines": "openai", "resume": run_id},
        )
        self.assertTrue(second["ok"], second["error"])
        audit_calls = [extra for script, extra in calls if script == "03_run_audit.py"]
        self.assertEqual(self._arg(audit_calls[-1], "--resume"), run_id, "같은 run 을 잇는다")
        self.assertNotEqual(orchestrator._checkpoint(str(self.brand_dir), "geo.03")["input_hash"], first_hash)
        self.assertAlmostEqual(second["cost"], 0.0, msg="이미 센 0.25 를 다시 청구하지 않는다")

    @mock.patch.object(orch_stages_geo, "_estimate_geo_cost")
    @mock.patch.object(orch_stages_geo, "_run_pipeline_step")
    def test_geo_03_receives_remaining_budget_usd(self, run_step, estimate) -> None:
        estimate.return_value = {"cost_usd": 1.0, "basis": "test", "stages": {"04_parse": 0.25}}
        calls = []

        def fake_step(script, _cfg, extra=None):
            extra = extra or []
            calls.append((script, list(extra)))
            self._write_geo_output(script, extra)
            return True, ""

        run_step.side_effect = fake_step
        outcome = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg), {"max_calls": 2, "max_cost_usd": 2}
        )

        self.assertTrue(outcome["ok"], outcome["error"])
        audit_extra = next(extra for script, extra in calls if script == "03_run_audit.py")
        # 상한 2.0 - 02 실비용 0.0 - 04 예약 0.25 = 03 run 누적 상한 1.75
        self.assertEqual(self._arg(audit_extra, "--budget-usd"), "1.7500")
        self.assertIn("--run-scoped-only", audit_extra)

    def test_materialized_all_view_normalizes_legacy_missing_engine(self) -> None:
        run_dir = self.brand_dir / "results" / "runs" / "legacy-run"
        run_dir.mkdir(parents=True)
        (run_dir / "raw_openai.json").write_text(
            json.dumps([{"prompt_id": "p1", "run_number": 1}]),
            encoding="utf-8",
        )
        (run_dir / "manifest.json").write_text(
            json.dumps(
                {
                    "primary_engine": "openai",
                    "artifacts": {
                        "raw_by_engine": {"openai": "raw_openai.json"}
                    },
                }
            ),
            encoding="utf-8",
        )

        all_path, _primary_path, _raw_by_engine = (
            orchestrator._materialize_run_raw_all(str(run_dir))
        )

        rows = json.loads(Path(all_path).read_text(encoding="utf-8"))
        self.assertEqual(rows[0]["engine"], "openai")
        engine_rows = json.loads(
            (run_dir / "raw_openai.json").read_text(encoding="utf-8")
        )
        self.assertEqual(engine_rows[0]["engine"], "openai")
        parsed_all = run_dir / "parsed_results_all.csv"
        self._write_parsed(parsed_all)
        views = orchestrator._split_parsed_engine_views(
            str(parsed_all),
            all_path,
            "openai",
            [("openai", str(run_dir / "raw_openai.json"))],
            str(run_dir),
            str(self.brand_dir / "results"),
        )
        self.assertIn("openai", views)

    def test_split_failure_does_not_mutate_canonical_result_aliases(self) -> None:
        results = self.brand_dir / "results"
        run_dir = results / "runs" / "run-1"
        run_dir.mkdir(parents=True)
        parsed_all = run_dir / "parsed_results_all.csv"
        self._write_parsed(parsed_all)
        with parsed_all.open(encoding="utf-8", newline="") as handle:
            reader = csv.DictReader(handle)
            fieldnames = list(reader.fieldnames or [])
            openai_row = next(reader)
        anthropic_row = dict(openai_row)
        anthropic_row.update(
            {
                "engine": "anthropic",
                "call_key": "p1|anthropic|1",
            }
        )
        with parsed_all.open("w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=fieldnames)
            writer.writeheader()
            writer.writerows([openai_row, anthropic_row])

        raw_all = run_dir / "raw_all.json"
        raw_openai = run_dir / "raw_openai.json"
        raw_anthropic = run_dir / "raw_anthropic.json"
        raw_all.write_text(
            json.dumps(
                [
                    {"engine": "openai", "prompt_id": "p1", "run_number": 1},
                    {
                        "engine": "anthropic",
                        "prompt_id": "p1",
                        "run_number": 1,
                    },
                ]
            ),
            encoding="utf-8",
        )
        raw_openai.write_text(
            '[{"engine":"openai","prompt_id":"p1","run_number":1}]',
            encoding="utf-8",
        )
        raw_anthropic.write_text(
            '[{"engine":"anthropic","prompt_id":"p1","run_number":1}]',
            encoding="utf-8",
        )
        canonical = results / "parsed_results_all.csv"
        canonical.write_text("old-canonical\n", encoding="utf-8")

        with mock.patch.object(
            orch_geo_runs, "_validate_parsed_output",
            side_effect=[(True, ""), (False, "second engine invalid")],
        ):
            with self.assertRaisesRegex(ValueError, "second engine invalid"):
                orchestrator._split_parsed_engine_views(
                    str(parsed_all),
                    str(raw_all),
                    "openai",
                    [
                        ("openai", str(raw_openai)),
                        ("anthropic", str(raw_anthropic)),
                    ],
                    str(run_dir),
                    str(results),
                )

        self.assertEqual(
            canonical.read_text(encoding="utf-8"), "old-canonical\n"
        )

    @mock.patch.object(orch_stages_geo, "_estimate_geo_cost")
    @mock.patch.object(orch_stages_geo, "_run_pipeline_step")
    def test_geo_parses_and_builds_dashboard_views_for_every_engine(
        self, run_step, estimate
    ) -> None:
        estimate.return_value = {
            "cost_usd": 1.0,
            "basis": "test",
            "stages": {"04_parse": 0.25},
        }
        engines = ["openai", "anthropic", "searchapi"]
        calls = []

        def write_multi_parsed(path: Path) -> None:
            self._write_parsed(path)
            with path.open(encoding="utf-8", newline="") as handle:
                reader = csv.DictReader(handle)
                fields = list(reader.fieldnames or [])
                template = next(reader)
            invocation_id = f"multi-{time.time_ns()}"
            rows = []
            for engine in engines:
                row = dict(template)
                row.update(
                    {
                        "run_id": "run-1",
                        "call_key": f"p1|{engine}|1",
                        "engine": engine,
                        "parse_invocation_id": invocation_id,
                        "parse_reused": "N",
                        "parse_estimated_cost_usd": "0",
                    }
                )
                rows.append(row)
            with path.open("w", encoding="utf-8", newline="") as handle:
                writer = csv.DictWriter(handle, fieldnames=fields)
                writer.writeheader()
                writer.writerows(rows)

        def fake_step(script, _cfg, extra=None):
            extra = extra or []
            calls.append((script, list(extra)))
            if script == "03_run_audit.py":
                run_id = self._arg(extra, "--resume")
                run_dir = self.brand_dir / "results" / "runs" / run_id
                run_dir.mkdir(parents=True, exist_ok=True)
                for engine in engines:
                    (run_dir / f"raw_{engine}.json").write_text(
                        json.dumps(
                            [
                                {
                                    "run_id": "run-1",
                                    "call_key": f"p1|{engine}|1",
                                    "status": "success",
                                    "engine": engine,
                                    "prompt_id": "p1",
                                    "run_number": 1,
                                }
                            ]
                        ),
                        encoding="utf-8",
                    )
                (run_dir / "responses.jsonl").write_text(
                    "".join(
                        json.dumps(
                            {
                                "run_id": "run-1",
                                "call_key": f"p1|{engine}|1",
                                "status": "success",
                                "engine": engine,
                                "prompt_id": "p1",
                                "run_number": 1,
                            }
                        )
                        + "\n"
                        for engine in engines
                    ),
                    encoding="utf-8",
                )
                (run_dir / "manifest.json").write_text(
                    json.dumps(
                        {
                            "run_id": run_id,
                            "primary_engine": "openai",
                            "budget": {"spent_usd": 0.25},
                            "artifacts": {
                                "responses_jsonl": "responses.jsonl",
                                "raw_all": "raw_all.json",
                                "raw_by_engine": {
                                    engine: f"raw_{engine}.json"
                                    for engine in engines
                                },
                            },
                            "engines": {engine: {} for engine in engines},
                        }
                    ),
                    encoding="utf-8",
                )
                return True, ""
            if script == "04_parse_responses.py":
                raw_path = Path(self._arg(extra, "--raw"))
                self.assertEqual(raw_path.name, "raw_all.json")
                raw_rows = json.loads(raw_path.read_text(encoding="utf-8"))
                self.assertEqual([row["engine"] for row in raw_rows], engines)
                write_multi_parsed(Path(self._arg(extra, "--parsed")))
                return True, ""
            self._write_geo_output(script, extra)
            return True, ""

        run_step.side_effect = fake_step
        outcome = orchestrator._run_geo(
            str(self.brand_dir),
            "sample",
            str(self.cfg),
            {"max_calls": 3, "max_cost_usd": 2},
        )

        self.assertTrue(outcome["ok"], outcome["error"])
        scripts = [script for script, _extra in calls]
        self.assertEqual(scripts.count("04_parse_responses.py"), 1)
        self.assertEqual(scripts.count("05_aggregate_dashboard.py"), 4)
        self.assertEqual(scripts.count("06_brand_ranking.py"), 4)

        results = self.brand_dir / "results"
        with (results / "parsed_results_all.csv").open(
            encoding="utf-8", newline=""
        ) as handle:
            self.assertEqual(len(list(csv.DictReader(handle))), 3)
        with (results / "parsed_results.csv").open(
            encoding="utf-8", newline=""
        ) as handle:
            primary_rows = list(csv.DictReader(handle))
        self.assertEqual([row["engine"] for row in primary_rows], ["openai"])
        for engine in engines:
            with (results / f"parsed_results_{engine}.csv").open(
                encoding="utf-8", newline=""
            ) as handle:
                self.assertEqual(
                    [row["engine"] for row in csv.DictReader(handle)], [engine]
                )
            self.assertTrue((results / f"dashboard_{engine}" / "summary.json").is_file())
        self.assertTrue((results / "dashboard_all" / "summary.json").is_file())
        self.assertTrue((results / "dashboard" / "summary.json").is_file())
        self.assertEqual(
            (results / "latest_run.txt").read_text(encoding="utf-8"),
            outcome["run_id"],
        )

    @mock.patch.object(orch_stages_geo, "_generation_actual_cost", return_value=0.4)
    @mock.patch.object(orch_stages_geo, "_estimate_geo_cost")
    @mock.patch.object(orch_stages_geo, "_run_pipeline_step")
    def test_geo_02_actual_cost_reduces_03_budget(self, run_step, estimate, _gen) -> None:
        estimate.return_value = {"cost_usd": 1.0, "basis": "test", "stages": {"04_parse": 0.25}}
        self.prompts.unlink()
        calls = []

        def fake_step(script, _cfg, extra=None):
            extra = extra or []
            calls.append((script, list(extra)))
            if script == "02_generate_prompts.py":
                self.prompts.write_text("prompt_id,prompt_text\np1,question\n", encoding="utf-8")
            else:
                self._write_geo_output(script, extra)
            return True, ""

        run_step.side_effect = fake_step
        outcome = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg), {"max_calls": 2, "max_cost_usd": 2}
        )

        self.assertTrue(outcome["ok"], outcome["error"])
        self.assertAlmostEqual(
            float(orchestrator._checkpoint(str(self.brand_dir), "geo.02")["cost"]), 0.4
        )
        audit_extra = next(extra for script, extra in calls if script == "03_run_audit.py")
        # 상한 2.0 - 02 실비용 0.4 - 04 예약 0.25 = 1.35
        self.assertEqual(self._arg(audit_extra, "--budget-usd"), "1.3500")
        parse_extra = next(extra for script, extra in calls if script == "04_parse_responses.py")
        # 04 hard gate는 02 실비용 0.4 + 03 run 실비용 0.25를 차감한다.
        self.assertEqual(self._arg(parse_extra, "--budget-usd"), "1.35000000")

    @mock.patch.object(orch_stages_geo, "_estimate_geo_cost")
    @mock.patch.object(orch_stages_geo, "_run_pipeline_step")
    def test_geo_03_gate_counts_generation_spend(self, run_step, estimate) -> None:
        estimate.return_value = {"cost_usd": 1.0, "basis": "test", "stages": {}}

        def fake_step(script, _cfg, extra=None):
            self._write_geo_output(script, extra or [])
            return True, ""

        run_step.side_effect = fake_step
        first = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg), {"max_calls": 2, "max_cost_usd": 2}
        )
        self.assertTrue(first["ok"], first["error"])

        state = orchestrator._read_state(str(self.brand_dir))
        state["stages"]["geo.02"]["cost"] = 1.9
        orchestrator._write_state(str(self.brand_dir), state)
        # max_calls 변경으로 03만 재실행: 02 실비용 1.9 + 예상 1.0 > 상한 2.0 → 차단
        second = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg), {"max_calls": 3, "max_cost_usd": 2}
        )

        self.assertFalse(second["ok"])
        self.assertIn("비용 게이트 실패", second["error"])

    @mock.patch.object(orch_stages_geo, "_estimate_geo_cost")
    @mock.patch.object(orch_stages_geo, "_run_pipeline_step")
    def test_geo_05_failure_does_not_recall_03_or_04(self, run_step, estimate) -> None:
        estimate.return_value = {"cost_usd": 1.0, "basis": "test"}
        scripts = []
        aggregate_attempts = 0

        def fake_step(script, _cfg, extra=None):
            nonlocal aggregate_attempts
            extra = extra or []
            scripts.append(script)
            if script == "05_aggregate_dashboard.py":
                self.assertIn("/results/runs/", self._arg(extra, "--raw"))
                aggregate_attempts += 1
                if aggregate_attempts == 1:
                    return False, "aggregate failed"
            self._write_geo_output(script, extra)
            return True, ""

        run_step.side_effect = fake_step
        first = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg), {"max_calls": 2, "max_cost_usd": 2}
        )
        before_retry = list(scripts)
        second = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg), {"max_calls": 2, "max_cost_usd": 2}
        )

        self.assertFalse(first["ok"])
        self.assertTrue(second["ok"], second["error"])
        self.assertEqual(before_retry, [
            "03_run_audit.py", "04_parse_responses.py", "05_aggregate_dashboard.py",
        ])
        self.assertEqual(scripts[3:], ["05_aggregate_dashboard.py", "06_brand_ranking.py"])
        self.assertEqual(scripts.count("03_run_audit.py"), 1)
        self.assertEqual(scripts.count("04_parse_responses.py"), 1)

    @mock.patch.object(orch_stages_geo, "_estimate_geo_cost")
    @mock.patch.object(orch_stages_geo, "_run_pipeline_step")
    def test_geo_dashboard_tree_checkpoint_and_canonical_recovery(self, run_step, estimate) -> None:
        estimate.return_value = {"cost_usd": 1.0, "basis": "test"}
        scripts = []

        def fake_step(script, _cfg, extra=None):
            extra = extra or []
            scripts.append(script)
            self._write_geo_output(script, extra)
            return True, ""

        run_step.side_effect = fake_step
        first = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg), {"max_calls": 2, "max_cost_usd": 2},
        )
        self.assertTrue(first["ok"], first["error"])
        run_dashboard = self.brand_dir / "results" / "runs" / first["run_id"] / "dashboard"
        canonical = self.brand_dir / "results" / "dashboard"
        self.assertEqual(
            orchestrator._checkpoint(str(self.brand_dir), "geo.05")["output_path"],
            os.path.relpath(run_dashboard, self.brand_dir),
        )

        (canonical / "summary.json").unlink()
        scripts.clear()
        recovered = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg), {"max_calls": 2, "max_cost_usd": 2},
        )
        self.assertTrue(recovered["ok"], recovered["error"])
        self.assertEqual(scripts, [])
        self.assertEqual(orchestrator._sha256_path(str(canonical)), orchestrator._sha256_path(str(run_dashboard)))

        (run_dashboard / "summary.json").write_text('{"tampered":true}', encoding="utf-8")
        scripts.clear()
        repaired = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg), {"max_calls": 2, "max_cost_usd": 2},
        )
        self.assertTrue(repaired["ok"], repaired["error"])
        self.assertEqual(scripts, ["05_aggregate_dashboard.py", "06_brand_ranking.py"])
        self.assertEqual(orchestrator._sha256_path(str(canonical)), orchestrator._sha256_path(str(run_dashboard)))

    @mock.patch.object(orch_stages_geo, "_estimate_geo_cost")
    @mock.patch.object(orch_stages_geo, "_run_pipeline_step")
    def test_geo_fresh_staging_removes_stale_optional_and_ranking_files(
        self, run_step, estimate
    ) -> None:
        estimate.return_value = {"cost_usd": 1.0, "basis": "test"}
        aggregate_attempts = 0
        ranking_attempts = 0

        def fake_step(script, _cfg, extra=None):
            nonlocal aggregate_attempts, ranking_attempts
            extra = extra or []
            if script == "05_aggregate_dashboard.py":
                aggregate_attempts += 1
                output = Path(self._arg(extra, "--output-dir"))
                self.assertTrue(output.name.startswith(".dashboard-geo-05-"))
                output.mkdir(parents=True, exist_ok=True)
                (output / "summary.json").write_text(
                    json.dumps({"generation": aggregate_attempts}), encoding="utf-8"
                )
                artifact_names = ["summary.json"]
                if aggregate_attempts == 1:
                    (output / "opportunity.csv").write_text(
                        "priority\nold\n", encoding="utf-8"
                    )
                    artifact_names.append("opportunity.csv")
                self._write_dashboard_manifest(output, extra, artifact_names)
                return True, ""
            if script == "06_brand_ranking.py":
                ranking_attempts += 1
                names = ["neutral", "comp_only"] if ranking_attempts == 1 else ["neutral"]
                self._write_ranking_outputs(
                    extra, names, {"generation": ranking_attempts}
                )
                return True, ""
            self._write_geo_output(script, extra)
            return True, ""

        run_step.side_effect = fake_step
        first = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg),
            {"max_calls": 2, "max_cost_usd": 2},
        )
        self.assertTrue(first["ok"], first["error"])
        run_dashboard = self.brand_dir / "results" / "runs" / first["run_id"] / "dashboard"
        canonical = self.brand_dir / "results" / "dashboard"

        # Invalidate 05's tree checkpoint without changing any stage inputs.
        (run_dashboard / "summary.json").write_text(
            '{"tampered":true}', encoding="utf-8"
        )
        second = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg),
            {"max_calls": 2, "max_cost_usd": 2},
        )

        self.assertTrue(second["ok"], second["error"])
        self.assertEqual((aggregate_attempts, ranking_attempts), (2, 2))
        self.assertEqual(
            json.loads((run_dashboard / "neutral_brand_ranking.json").read_text(encoding="utf-8")),
            {"generation": 2},
        )
        for tree in (run_dashboard, canonical):
            self.assertFalse((tree / "comp_only_brand_ranking.json").exists())
            self.assertFalse((tree / "opportunity.csv").exists())
        self.assertEqual(
            orchestrator._sha256_path(str(canonical)),
            orchestrator._sha256_path(str(run_dashboard)),
        )

    @mock.patch.object(orch_stages_geo, "_estimate_geo_cost")
    @mock.patch.object(orch_stages_geo, "_run_pipeline_step")
    def test_geo_06_cannot_succeed_from_a_previous_ranking_file(
        self, run_step, estimate
    ) -> None:
        estimate.return_value = {"cost_usd": 1.0, "basis": "test"}
        ranking_attempts = 0

        def fake_step(script, _cfg, extra=None):
            nonlocal ranking_attempts
            extra = extra or []
            if script == "06_brand_ranking.py":
                ranking_attempts += 1
                if ranking_attempts == 1:
                    self._write_ranking_outputs(extra, ["neutral"])
                # The second invocation exits 0 but produces no rankings.
                return True, ""
            self._write_geo_output(script, extra)
            return True, ""

        run_step.side_effect = fake_step
        first = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg),
            {"max_calls": 2, "max_cost_usd": 2},
        )
        self.assertTrue(first["ok"], first["error"])
        run_dashboard = self.brand_dir / "results" / "runs" / first["run_id"] / "dashboard"
        (run_dashboard / "summary.json").write_text(
            '{"tampered":true}', encoding="utf-8"
        )

        second = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg),
            {"max_calls": 2, "max_cost_usd": 2},
        )

        self.assertFalse(second["ok"])
        self.assertIn("brand ranking 미생성", second["error"])
        self.assertEqual(ranking_attempts, 2)
        self.assertEqual(
            orchestrator._checkpoint(str(self.brand_dir), "geo.06")["status"],
            "failed",
        )
        self.assertFalse((run_dashboard / "neutral_brand_ranking.json").exists())

    @mock.patch.object(orch_stages_geo, "_estimate_geo_cost")
    @mock.patch.object(orch_stages_geo, "_run_pipeline_step")
    def test_geo_05_requires_a_manifest_before_tree_promotion(
        self, run_step, estimate
    ) -> None:
        estimate.return_value = {"cost_usd": 1.0, "basis": "test"}
        aggregate_attempts = 0

        def fake_step(script, _cfg, extra=None):
            nonlocal aggregate_attempts
            extra = extra or []
            if script == "05_aggregate_dashboard.py":
                aggregate_attempts += 1
                if aggregate_attempts == 2:
                    output = Path(self._arg(extra, "--output-dir"))
                    output.mkdir(parents=True, exist_ok=True)
                    (output / "summary.json").write_text(
                        '{"new":true}', encoding="utf-8"
                    )
                    # A zero exit status and summary alone are not publishable.
                    return True, ""
            self._write_geo_output(script, extra)
            return True, ""

        run_step.side_effect = fake_step
        first = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg),
            {"max_calls": 2, "max_cost_usd": 2},
        )
        self.assertTrue(first["ok"], first["error"])
        run_dashboard = self.brand_dir / "results" / "runs" / first["run_id"] / "dashboard"
        canonical = self.brand_dir / "results" / "dashboard"
        canonical_hash = orchestrator._sha256_path(str(canonical))
        (run_dashboard / "summary.json").write_text(
            '{"tampered":true}', encoding="utf-8"
        )

        second = orchestrator._run_geo(
            str(self.brand_dir), "sample", str(self.cfg),
            {"max_calls": 2, "max_cost_usd": 2},
        )

        self.assertFalse(second["ok"])
        self.assertIn("dashboard_manifest.json 미생성", second["error"])
        self.assertEqual(aggregate_attempts, 2)
        self.assertEqual(orchestrator._sha256_path(str(canonical)), canonical_hash)


if __name__ == "__main__":
    unittest.main(verbosity=2)
