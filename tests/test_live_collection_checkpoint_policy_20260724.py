"""Focused regression tests for live collection checkpoint policy."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from audit_pipeline import run as orchestrator
from audit_pipeline import brand as orch_brand
from audit_pipeline import cli as orch_cli
from audit_pipeline import settings as orch_settings


class LiveCollectionCheckpointPolicyTest(unittest.TestCase):
    def _collection_fixture(self, root: Path, name: str):
        brand_dir = root / name
        brand_dir.mkdir()
        cfg = brand_dir / "brand_config.json"
        intake = brand_dir / "intake.json"
        source = root / f"{name}_collector.py"
        cfg.write_text('{"brand_name":"Example"}', encoding="utf-8")
        intake.write_text('{"fields":{}}', encoding="utf-8")
        source.write_text("COLLECTOR_VERSION = 1\n", encoding="utf-8")
        calls = {"count": 0}

        def runner(_cfg_path: str) -> str:
            calls["count"] += 1
            output = brand_dir / f"raw_{calls['count']}.json"
            output.write_text(
                f'{{"collection":{calls["count"]}}}',
                encoding="utf-8",
            )
            return str(output)

        return brand_dir, cfg, intake, source, calls, runner

    def test_matching_success_is_fresh_by_default_and_reused_only_on_opt_in(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (
                fresh_brand,
                fresh_cfg,
                fresh_intake,
                fresh_source,
                fresh_calls,
                fresh_runner,
            ) = self._collection_fixture(root, "fresh")

            first = orchestrator._run_collect_stage(
                str(fresh_brand),
                str(fresh_cfg),
                str(fresh_intake),
                "tech.collect",
                fresh_runner,
                str(fresh_source),
                force=False,
            )
            second = orchestrator._run_collect_stage(
                str(fresh_brand),
                str(fresh_cfg),
                str(fresh_intake),
                "tech.collect",
                fresh_runner,
                str(fresh_source),
                force=False,
            )

            self.assertTrue(first[2])
            self.assertTrue(second[2])
            self.assertEqual(fresh_calls["count"], 2)
            self.assertNotEqual(first[1], second[1])

            (
                reuse_brand,
                reuse_cfg,
                reuse_intake,
                reuse_source,
                reuse_calls,
                reuse_runner,
            ) = self._collection_fixture(root, "reuse")

            first_reuse = orchestrator._run_collect_stage(
                str(reuse_brand),
                str(reuse_cfg),
                str(reuse_intake),
                "blog.collect",
                reuse_runner,
                str(reuse_source),
                force=False,
                reuse_success_checkpoint=True,
            )
            second_reuse = orchestrator._run_collect_stage(
                str(reuse_brand),
                str(reuse_cfg),
                str(reuse_intake),
                "blog.collect",
                reuse_runner,
                str(reuse_source),
                force=False,
                reuse_success_checkpoint=True,
            )

            self.assertTrue(first_reuse[2])
            self.assertFalse(second_reuse[2])
            self.assertEqual(reuse_calls["count"], 1)
            self.assertEqual(first_reuse[1], second_reuse[1])

    def test_collector_fingerprint_changes_with_dependency_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo_root = Path(tmp)
            dependency = repo_root / "tech_audit" / "fetch.py"
            dependency.parent.mkdir(parents=True)
            dependency.write_text("TIMEOUT = 10\n", encoding="utf-8")

            with mock.patch.object(orch_settings, "REPO_ROOT", str(repo_root)):
                before = orchestrator._collector_fingerprint("tech.collect")
                dependency.write_text("TIMEOUT = 20\n", encoding="utf-8")
                after = orchestrator._collector_fingerprint("tech.collect")
                manifest = set(
                    orchestrator._collector_dependency_files("tech.collect")
                )

            self.assertNotEqual(before, after)
            self.assertIn(
                str(repo_root / "tech_audit" / "requirements.txt"),
                manifest,
            )
            self.assertIn(str(repo_root / "pipeline" / "config.py"), manifest)

    def test_fresh_run_metadata_does_not_retrigger_judge_or_paid_report_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            brand_dir = Path(tmp) / "sample"
            brand_dir.mkdir()
            raw_one = brand_dir / "tech_audit_1.json"
            raw_two = brand_dir / "tech_audit_2.json"
            verdict_path = brand_dir / "tech_audit.md"

            stable_observations = {
                "schema_version": "1.0",
                "brand_name": "Example",
                "brand_slug": "sample",
                "inputs": {
                    "site_url": "https://example.com/",
                    "platform": "test",
                },
                "host_checks": [
                    {
                        "id": "https_enabled",
                        "category": "security",
                        "status": "ok_observed",
                        "observed": {"https": True, "status_code": 200},
                    }
                ],
                "sampled_pages": [],
                "blog_discovery": {"found": False, "blog_targets": []},
                "errors": [],
            }
            raw_one.write_text(
                json.dumps(
                    {
                        **stable_observations,
                        "run_id": "run-one",
                        "as_of": "2026-07-24T00:00:00Z",
                        "generated_at": "2026-07-24T00:00:00Z",
                        "provenance": {"runtime": {"python_version": "3.12.0"}},
                    }
                ),
                encoding="utf-8",
            )
            raw_two.write_text(
                json.dumps(
                    {
                        **stable_observations,
                        "run_id": "run-two",
                        "as_of": "2026-07-24T01:00:00Z",
                        "generated_at": "2026-07-24T01:00:00Z",
                        "provenance": {"runtime": {"python_version": "3.12.1"}},
                    }
                ),
                encoding="utf-8",
            )

            def verdict_runner(*_args):
                verdict_path.write_text("stable verdict", encoding="utf-8")
                return True, 0.0, str(verdict_path), ""

            with mock.patch.object(
                orch_brand, "_run_verdict", side_effect=verdict_runner
            ) as run_verdict:
                first = orchestrator._run_judge_stage(
                    str(brand_dir),
                    "sample",
                    "tech.judge",
                    "tech_audit",
                    str(raw_one),
                    "haiku",
                    force=False,
                )
                report_input_before = orchestrator._stable_hash(
                    files=[str(verdict_path)]
                )
                second = orchestrator._run_judge_stage(
                    str(brand_dir),
                    "sample",
                    "tech.judge",
                    "tech_audit",
                    str(raw_two),
                    "haiku",
                    force=False,
                )
                report_input_after = orchestrator._stable_hash(
                    files=[str(verdict_path)]
                )

            self.assertTrue(first[2])
            self.assertFalse(second[2])
            self.assertEqual(run_verdict.call_count, 1)
            self.assertEqual(
                orchestrator._audit_observation_hash(
                    str(raw_one), "tech_audit"
                ),
                orchestrator._audit_observation_hash(
                    str(raw_two), "tech_audit"
                ),
            )
            self.assertEqual(report_input_before, report_input_after)

    def test_cli_defaults_to_fresh_and_exposes_reuse_opt_in(self):
        summary = {
            "slug": "sample",
            "ran": True,
            "tech": True,
            "blog": False,
            "geo": False,
            "report": False,
            "cost": 0.0,
            "skipped": None,
        }
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "brand_config.json"
            cfg.write_text("{}", encoding="utf-8")
            with mock.patch.object(
                orch_cli, "run_brand", return_value=summary
            ) as run_brand:
                self.assertEqual(
                    orchestrator.main(
                        ["--brand", str(cfg), "--no-judge", "--no-geo"]
                    ),
                    0,
                )
                self.assertFalse(
                    run_brand.call_args.kwargs["reuse_collection_checkpoints"]
                )

                self.assertEqual(
                    orchestrator.main(
                        [
                            "--brand",
                            str(cfg),
                            "--no-judge",
                            "--no-geo",
                            "--reuse-collection-checkpoints",
                        ]
                    ),
                    0,
                )
                self.assertTrue(
                    run_brand.call_args.kwargs["reuse_collection_checkpoints"]
                )


if __name__ == "__main__":
    unittest.main()
