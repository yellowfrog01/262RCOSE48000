"""Regression tests for one-shot effective brand config snapshots."""

from __future__ import annotations

import csv
import json
import hashlib
import os
import stat
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
PIPELINE_DIR = REPO_ROOT / "pipeline"
if str(PIPELINE_DIR) not in sys.path:
    sys.path.insert(0, str(PIPELINE_DIR))

import _brandcfg  # noqa: E402
from audit_pipeline import run as orchestrator  # noqa: E402
from audit_pipeline import brand as orch_brand  # noqa: E402
from audit_pipeline import config_snapshot as orch_config_snapshot  # noqa: E402
from audit_pipeline import settings as orch_settings  # noqa: E402
from audit_pipeline import stages_geo as orch_stages_geo  # noqa: E402


class BrandConfigTrustedSnapshotTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.brand_dir = Path(self.temp.name) / "sample"
        self.brand_dir.mkdir()
        self.config = {
            "brand_name": "Sample",
            "brand_slug": "sample",
            "brand_keywords": ["sample"],
            "competitors": [{"name": "Before"}],
            "geo_audit": {"enabled": True},
            "_config_sources": {
                "mode": "db",
                "brand_config": "file",
                "brand": "db",
                "competitors": "db",
                "fields": {"competitors": "db.competitors"},
            },
        }

    def tearDown(self) -> None:
        self.temp.cleanup()

    def test_only_valid_trusted_marker_bypasses_supabase(self) -> None:
        snapshot, marker = _brandcfg.build_trusted_config_snapshot(
            self.config, str(self.brand_dir / "brand_config.json")
        )
        raw = (json.dumps(snapshot, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode()
        file_sha = hashlib.sha256(raw).hexdigest()
        path = self.brand_dir / f".audit_effective_config.{file_sha}.json"
        path.write_bytes(raw)

        with (
            mock.patch.dict(
                os.environ,
                {_brandcfg.EFFECTIVE_CONFIG_SNAPSHOT_ENV: file_sha},
                clear=False,
            ),
            mock.patch.object(
                _brandcfg, "_supabase_settings", side_effect=AssertionError("must not query")
            ),
        ):
            loaded = _brandcfg.load_brand_config(str(path))

        self.assertEqual(loaded["competitors"], [{"name": "Before"}])
        self.assertEqual(
            loaded[_brandcfg.TRUSTED_CONFIG_SNAPSHOT_MARKER]["effective_config_sha256"],
            marker["effective_config_sha256"],
        )

        tampered = dict(snapshot)
        tampered["competitors"] = [{"name": "After"}]
        path.write_text(json.dumps(tampered), encoding="utf-8")
        with (
            mock.patch.dict(
                os.environ,
                {_brandcfg.EFFECTIVE_CONFIG_SNAPSHOT_ENV: file_sha},
                clear=False,
            ),
            mock.patch.object(_brandcfg, "_supabase_settings") as settings,
        ):
            with self.assertRaisesRegex(ValueError, "hash mismatch|file identity"):
                _brandcfg.load_brand_config(str(path))
        settings.assert_not_called()

    def test_marker_in_canonical_config_cannot_bypass_db(self) -> None:
        snapshot, _marker = _brandcfg.build_trusted_config_snapshot(
            self.config, str(self.brand_dir / "brand_config.json")
        )
        path = self.brand_dir / "brand_config.json"
        path.write_text(json.dumps(snapshot), encoding="utf-8")

        with mock.patch.object(_brandcfg, "_supabase_settings") as settings:
            with self.assertRaisesRegex(ValueError, "not orchestrator-authorized"):
                _brandcfg.load_brand_config(str(path))
        settings.assert_not_called()

    def test_unmarked_file_keeps_live_supabase_resolution(self) -> None:
        path = self.brand_dir / "brand_config.json"
        path.write_text(json.dumps(self.config), encoding="utf-8")
        unmarked = dict(self.config)
        unmarked.pop(_brandcfg.TRUSTED_CONFIG_SNAPSHOT_MARKER, None)
        path.write_text(json.dumps(unmarked), encoding="utf-8")

        with (
            mock.patch.object(_brandcfg, "_supabase_settings", return_value=("https://db", "key")),
            mock.patch.object(
                _brandcfg,
                "_get_json",
                # 브랜드 행이 DB 에 있을 때만 빈 competitors 가 "DB 정본상 0개"다
                # (행이 없으면 db_miss 로 파일 경쟁사를 유지 — test_brandcfg_unification 참고).
                side_effect=[(True, [{"slug": "sample", "name": "Sample"}]), (True, [])],
            ) as get_json,
        ):
            loaded = _brandcfg.load_brand_config(str(path))

        self.assertEqual(get_json.call_count, 2)
        self.assertEqual(loaded["_config_sources"]["mode"], "db")
        self.assertEqual(loaded["_config_sources"]["brand"], "db")
        self.assertEqual(loaded["competitors"], [])


class OrchestratorEffectiveSnapshotTest(unittest.TestCase):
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

    def _effective(self, competitor: str = "Before") -> dict:
        return {
            "brand_name": "Sample",
            "brand_slug": "sample",
            "brand_keywords": ["sample"],
            "competitors": [{"name": competitor}],
            "geo_audit": {
                "enabled": True,
                "regenerate_prompts": True,
                "max_calls": 2,
                "max_cost_usd": 2,
            },
            "audit_settings": {"repeat_count": 1},
            "_config_sources": {
                "mode": "db",
                "brand_config": "file",
                "brand": "db",
                "competitors": "db",
                "fields": {"competitors": "db.competitors"},
            },
        }

    def _snapshot(self, competitor: str = "Before") -> orchestrator.EffectiveConfigSnapshot:
        with mock.patch.object(
            orch_config_snapshot, "_load_effective_brand_config", return_value=self._effective(competitor)
        ):
            return orchestrator._resolve_effective_config_snapshot(str(self.cfg))

    def _write_geo_output(self, script: str, extra) -> None:
        if script == "02_generate_prompts.py":
            self.prompts.write_text("prompt_id,prompt_text\np1,question\n", encoding="utf-8")
            invocation_id = self._arg(extra, "--invocation-id")
            (self.brand_dir / "prompt_generation_invocation.json").write_text(
                json.dumps({
                    "generation_invocation_id": invocation_id,
                    "status": "success",
                    "reused": False,
                    "cost_usd": 0,
                }),
                encoding="utf-8",
            )
        elif script == "03_run_audit.py":
            run_id = self._arg(extra, "--resume")
            run_dir = self.brand_dir / "results" / "runs" / run_id
            run_dir.mkdir(parents=True, exist_ok=True)
            (run_dir / "raw_openai.json").write_text(
                '[{"engine":"openai","prompt_id":"p1","run_number":1}]',
                encoding="utf-8",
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
            parsed.parent.mkdir(parents=True, exist_ok=True)
            row = {field: "" for field in orchestrator.PARSED_METRIC_REQUIRED_FIELDS}
            row.update({
                "run_id": "run-1",
                "call_key": "p1|openai|1",
                "engine": "openai",
                "prompt_id": "p1",
                "run_number": "1",
                "category_code": "NEUTRAL",
                "mention_brand": "N",
                "our_brand_recommended": "N",
                "our_brand_top1": "N",
                "our_brand_top3": "N",
                "target_competitor_mentioned": "N",
                "target_competitor_recommended": "N",
                "target_competitor_top1": "N",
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
            })
            with parsed.open("w", encoding="utf-8", newline="") as handle:
                writer = csv.DictWriter(handle, fieldnames=list(row))
                writer.writeheader()
                writer.writerow(row)
        elif script == "05_aggregate_dashboard.py":
            output = Path(self._arg(extra, "--output-dir"))
            output.mkdir(parents=True, exist_ok=True)
            summary = output / "summary.json"
            summary.write_text('{"ok":true}', encoding="utf-8")
            parsed = Path(self._arg(extra, "--parsed"))
            raw = Path(self._arg(extra, "--raw"))
            trace_raw = Path(self._arg(extra, "--trace-raw"))
            (output / "dashboard_manifest.json").write_text(
                json.dumps({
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
                        self._artifact_entry(summary, "05_aggregate_dashboard")
                    ],
                }),
                encoding="utf-8",
            )
        elif script == "06_brand_ranking.py":
            output = Path(self._arg(extra, "--output-dir"))
            output.mkdir(parents=True, exist_ok=True)
            ranking_path = output / "neutral_brand_ranking.json"
            ranking_path.write_text('{"rows":[]}', encoding="utf-8")
            manifest_path = output / "dashboard_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["artifacts"].append(
                self._artifact_entry(ranking_path, "06_brand_ranking")
            )
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    def test_snapshot_is_atomic_immutable_and_content_addressed(self) -> None:
        effective = self._effective()
        with mock.patch.object(
            orch_config_snapshot, "_load_effective_brand_config", return_value=effective
        ) as load:
            first = orchestrator._resolve_effective_config_snapshot(str(self.cfg))
            second = orchestrator._resolve_effective_config_snapshot(str(self.cfg))

        self.assertEqual(load.call_count, 2)  # once per orchestration resolution
        self.assertEqual(first.path, second.path)
        self.assertEqual(first.sha256, orchestrator._sha256_file(first.path))
        self.assertEqual(stat.S_IMODE(os.stat(first.path).st_mode), 0o444)
        self.assertEqual(Path(first.path).parent, self.brand_dir)
        self.assertTrue(Path(first.path).name.startswith(orchestrator.EFFECTIVE_CONFIG_SNAPSHOT_PREFIX))

    def test_pipeline_step_scopes_snapshot_capability_to_child(self) -> None:
        snapshot = self._snapshot()
        completed = mock.Mock(
            returncode=0, stdout="GENERATION_RUN_STATUS=success\n", stderr=""
        )
        with mock.patch.object(orch_stages_geo.subprocess, "run", return_value=completed) as run:
            ok, error = orchestrator._run_pipeline_step(
                "02_generate_prompts.py", snapshot.path
            )
        self.assertTrue(ok, error)
        self.assertEqual(
            run.call_args.kwargs["env"][orchestrator.EFFECTIVE_CONFIG_SNAPSHOT_ENV],
            snapshot.sha256,
        )

        with (
            mock.patch.dict(
                os.environ,
                {orchestrator.EFFECTIVE_CONFIG_SNAPSHOT_ENV: "f" * 64},
                clear=False,
            ),
            mock.patch.object(orch_stages_geo.subprocess, "run", return_value=completed) as run,
        ):
            ok, error = orchestrator._run_pipeline_step(
                "02_generate_prompts.py", str(self.cfg)
            )
        self.assertTrue(ok, error)
        self.assertNotIn(
            orchestrator.EFFECTIVE_CONFIG_SNAPSHOT_ENV,
            run.call_args.kwargs["env"],
        )

    def test_generation_failed_terminal_is_not_mislabeled_as_unknown_billing(self) -> None:
        completed = mock.Mock(
            returncode=1,
            stdout="GENERATION_PAID_START\nGENERATION_RUN_STATUS=failed\n",
            stderr="base Korean category deficit",
        )
        with mock.patch.object(orch_stages_geo.subprocess, "run", return_value=completed):
            ok, error = orchestrator._run_pipeline_step(
                "02_generate_prompts.py", str(self.cfg)
            )
        self.assertFalse(ok)
        self.assertNotIn(orchestrator.AMBIGUOUS_PAID_OUTCOME, error)
        self.assertIn("category deficit", error)

    def test_all_geo_steps_use_and_hash_the_same_snapshot(self) -> None:
        first_snapshot = self._snapshot("Before")
        second_snapshot = self._snapshot("After")
        calls = []

        def fake_step(script, cfg_path, extra=None):
            extra = extra or []
            calls.append((script, cfg_path, list(extra)))
            self._write_geo_output(script, extra)
            return True, ""

        estimate = {"cost_usd": 1.0, "basis": "test", "stages": {"04_parse": 0.1}}
        geo_cfg = self._effective()["geo_audit"]
        with (
            mock.patch.object(orch_stages_geo, "_estimate_geo_cost", return_value=estimate),
            mock.patch.object(orch_stages_geo, "_run_pipeline_step", side_effect=fake_step),
        ):
            first = orchestrator._run_geo(
                str(self.brand_dir),
                "sample",
                str(self.cfg),
                geo_cfg,
                config_snapshot=first_snapshot,
            )
            first_hashes = {
                stage: orchestrator._checkpoint(str(self.brand_dir), stage)["input_hash"]
                for stage in ("geo.02", "geo.03", "geo.04", "geo.05", "geo.06")
            }
            call_count = len(calls)
            resumed = orchestrator._run_geo(
                str(self.brand_dir),
                "sample",
                str(self.cfg),
                geo_cfg,
                config_snapshot=first_snapshot,
            )
            changed = orchestrator._run_geo(
                str(self.brand_dir),
                "sample",
                str(self.cfg),
                geo_cfg,
                config_snapshot=second_snapshot,
            )

        self.assertTrue(first["ok"], first["error"])
        self.assertTrue(resumed["ok"], resumed["error"])
        self.assertTrue(changed["ok"], changed["error"])
        self.assertEqual(len(calls), call_count + 5)
        self.assertEqual(
            [script for script, _cfg, _extra in calls[:call_count]],
            [
                "02_generate_prompts.py",
                "03_run_audit.py",
                "04_parse_responses.py",
                "05_aggregate_dashboard.py",
                "06_brand_ranking.py",
            ],
        )
        self.assertTrue(all(cfg == first_snapshot.path for _script, cfg, _extra in calls[:call_count]))
        self.assertTrue(all(cfg == second_snapshot.path for _script, cfg, _extra in calls[call_count:]))
        for stage, old_hash in first_hashes.items():
            self.assertNotEqual(
                old_hash,
                orchestrator._checkpoint(str(self.brand_dir), stage)["input_hash"],
                stage,
            )

        first_manifest = json.loads(
            (
                self.brand_dir
                / "results"
                / "runs"
                / first["run_id"]
                / "manifest.json"
            ).read_text(encoding="utf-8")
        )
        self.assertEqual(
            first_manifest["config_provenance"]["snapshot_sha256"], first_snapshot.sha256
        )

    def test_run_brand_resolves_once_and_records_provenance(self) -> None:
        snapshot = self._snapshot()
        tech_raw = self.brand_dir / "tech_audit" / "tech.json"
        tech_md = tech_raw.with_suffix(".md")

        def collect(_cfg):
            tech_raw.parent.mkdir(parents=True, exist_ok=True)
            tech_raw.write_text('{"blog_discovery":{"found":false}}', encoding="utf-8")
            return str(tech_raw)

        def verdict(_raw):
            tech_md.write_text("ok", encoding="utf-8")
            return str(tech_md)

        with (
            mock.patch.object(orch_brand, "_resolve_effective_config_snapshot", return_value=snapshot) as resolve,
            mock.patch.object(orchestrator.tech_collect, "_latest_intake", return_value=str(self.intake)),
            mock.patch.object(orchestrator.tech_collect, "run", side_effect=collect),
            mock.patch.object(orchestrator.tech_verdict, "run", side_effect=verdict),
            mock.patch.object(orch_settings, "REPORT_ENABLED", False),
            mock.patch.object(
                orch_brand, "_run_geo",
                return_value={"ok": True, "error": "", "cost": 0.0, "ran": True, "run_id": "r1"},
            ) as run_geo,
        ):
            summary = orchestrator.run_brand(str(self.cfg), judge=True, geo_allowed=True)

        resolve.assert_called_once_with(str(self.cfg))
        self.assertIs(run_geo.call_args.kwargs["config_snapshot"], snapshot)
        self.assertTrue(summary["geo"])
        state = orchestrator._read_state(str(self.brand_dir))
        self.assertEqual(state["effective_config_snapshot"], snapshot.provenance)


if __name__ == "__main__":
    unittest.main(verbosity=2)
