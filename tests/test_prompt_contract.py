"""Regression tests for the end-to-end prompt analysis metadata contract."""

from __future__ import annotations

import csv
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))


def load_publish():
    name = "pipeline_07_prompt_contract_test"
    spec = importlib.util.spec_from_file_location(name, ROOT / "pipeline/07_publish.py")
    if spec is None or spec.loader is None:
        raise RuntimeError("publish module import failed")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


publish = load_publish()


def load_export_prompts():
    name = "pipeline_export_prompts_contract_test"
    spec = importlib.util.spec_from_file_location(
        name,
        ROOT / "pipeline/tools/export_prompts.py",
    )
    if spec is None or spec.loader is None:
        raise RuntimeError("export prompts module import failed")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


export_prompts = load_export_prompts()


class TestPromptSnapshotContract(unittest.TestCase):
    def test_prompts_csv_analysis_fields_survive_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "prompts.csv"
            fields = [
                "prompt_id",
                "category_code",
                "category",
                "subcategory",
                "prompt_text",
                "target_competitor",
                "intent_id",
                "intent_source",
                "source_volume",
                "is_longtail",
                "lang",
            ]
            with path.open("w", encoding="utf-8", newline="") as handle:
                writer = csv.DictWriter(handle, fieldnames=fields)
                writer.writeheader()
                writer.writerow({
                    "prompt_id": "NEUTRAL-001",
                    "category_code": "NEUTRAL",
                    "category": "중립",
                    "subcategory": "TRUST",
                    "prompt_text": "인증 근거가 있는 제품은?",
                    "target_competitor": "",
                    "intent_id": "TRUST-CERTIFICATION",
                    "intent_source": "keyword",
                    "source_volume": "20",
                    "is_longtail": "Y",
                    "lang": "ko",
                })

            rows, source = publish.build_prompts_snapshot(root, {})

        self.assertEqual(source, "prompts.csv")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["intent_id"], "TRUST-CERTIFICATION")
        self.assertEqual(rows[0]["intent_source"], "keyword")
        self.assertEqual(rows[0]["source_volume"], "20")
        self.assertEqual(rows[0]["is_longtail"], "Y")
        self.assertEqual(rows[0]["lang"], "ko")
        self.assertTrue(rows[0]["prompt_text_hash"])

    def test_raw_response_prompt_metadata_is_available_to_publish(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "responses.jsonl"
            path.write_text(
                json.dumps({
                    "call_key": "NEUTRAL-001|openai|1",
                    "status": "success",
                    "engine": "openai",
                    "prompt_id": "NEUTRAL-001",
                    "run_number": 1,
                    "category_code": "NEUTRAL",
                    "category": "중립",
                    "subcategory": "TRUST",
                    "prompt_text": "인증 근거가 있는 제품은?",
                    "intent_id": "TRUST-CERTIFICATION",
                    "intent_source": "keyword",
                    "source_volume": 20,
                    "is_longtail": True,
                    "lang": "ko",
                    "response": "응답",
                }, ensure_ascii=False) + "\n",
                encoding="utf-8",
            )

            _keys, _previews, prompts, _counts = publish.load_responses_index(path)

        self.assertEqual(prompts["NEUTRAL-001"]["intent_id"], "TRUST-CERTIFICATION")
        self.assertEqual(prompts["NEUTRAL-001"]["source_volume"], 20)
        self.assertIs(prompts["NEUTRAL-001"]["is_longtail"], True)
        self.assertEqual(prompts["NEUTRAL-001"]["lang"], "ko")

    def test_append_only_index_uses_latest_call_for_counts_and_contract(self):
        complete = {
            "observation_contract_version": "m0b-v1",
            "prompt_analysis_contract_status": "complete",
            "intent_id": "TRUST-OLD",
            "intent_source": "keyword",
            "source_volume": 10,
            "is_longtail": False,
            "lang": "ko",
        }
        degraded = {
            "observation_contract_version": "m0b-v1",
            "prompt_analysis_contract_status": "degraded_contract",
            "intent_id": "",
            "intent_source": "",
            "source_volume": "",
            "is_longtail": "",
            "lang": "",
        }
        rows = [
            {
                **complete,
                "call_key": "NEUTRAL-001|openai|1",
                "status": "error",
                "engine": "openai",
                "prompt_id": "NEUTRAL-001",
                "run_number": 1,
                "prompt_text": "원 질문",
                "response": "첫 실패",
            },
            {
                **degraded,
                "call_key": "NEUTRAL-001|openai|1",
                "status": "success",
                "engine": "openai",
                "prompt_id": "NEUTRAL-001",
                "run_number": 1,
                "prompt_text": "원 질문",
                "response": "최신 성공",
            },
            {
                **complete,
                "call_key": "NEUTRAL-001|anthropic|1",
                "status": "success",
                "engine": "anthropic",
                "prompt_id": "NEUTRAL-001",
                "run_number": 1,
                "prompt_text": "원 질문",
                "response": "다른 엔진 성공",
            },
            {
                "call_key": "H2H-001|openai|1",
                "status": "timeout",
                "engine": "openai",
                "prompt_id": "H2H-001",
                "run_number": 1,
                "prompt_text": "비교 질문",
                "response": "",
            },
        ]

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "responses.jsonl"
            path.write_text(
                "\n".join(json.dumps(row, ensure_ascii=False) for row in rows) + "\n",
                encoding="utf-8",
            )

            call_keys, previews, prompts, counts = publish.load_responses_index(path)

        self.assertEqual(counts, {"success": 2, "timeout": 1})
        self.assertEqual(
            call_keys[("NEUTRAL-001", "openai", "1")],
            "NEUTRAL-001|openai|1",
        )
        # (원문, 각주 제거본) — parsed response_preview 는 둘 중 하나와 일치하면 된다.
        self.assertEqual(previews[("NEUTRAL-001", "openai", "1")], ("최신 성공", "최신 성공"))
        self.assertEqual(
            prompts["NEUTRAL-001"]["prompt_analysis_contract_status"],
            "degraded_contract",
        )
        self.assertEqual(
            publish.degraded_prompt_contract_ids(prompts),
            ["NEUTRAL-001"],
        )

    def test_current_analysis_metadata_wins_without_rewriting_raw_provenance(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "prompts.csv"
            fields = [
                "prompt_id",
                "category_code",
                "category",
                "subcategory",
                "prompt_text",
                "target_competitor",
                "intent_id",
                "intent_source",
                "source_volume",
                "is_longtail",
                "lang",
            ]
            with path.open("w", encoding="utf-8", newline="") as handle:
                writer = csv.DictWriter(handle, fieldnames=fields)
                writer.writeheader()
                writer.writerow({
                    "prompt_id": "H2H-001",
                    "category_code": "H2H",
                    "category": "현재 분류",
                    "subcategory": "CURRENT",
                    "prompt_text": "현재 prompts.csv 문구",
                    "target_competitor": "현재 경쟁사",
                    "intent_id": "CURRENT-INTENT",
                    "intent_source": "review",
                    "source_volume": "42",
                    "is_longtail": "Y",
                    "lang": "en",
                })
            raw_prompts = {
                "H2H-001": {
                    "prompt_id": "H2H-001",
                    "category_code": "H2H",
                    "category": "실행 당시 분류",
                    "subcategory": "RAW",
                    "prompt_text": "실제로 호출한 문구",
                    "target_competitor": "실행 당시 경쟁사",
                    "intent_id": "STALE-INTENT",
                    "intent_source": "template",
                    "source_volume": 1,
                    "is_longtail": False,
                    "lang": "ko",
                    "observation_contract_version": "m0b-v1",
                    "prompt_analysis_contract_status": "complete",
                }
            }

            rows, _source = publish.build_prompts_snapshot(root, raw_prompts)

        self.assertEqual(len(rows), 1)
        snapshot = rows[0]
        self.assertEqual(snapshot["category"], "실행 당시 분류")
        self.assertEqual(snapshot["subcategory"], "RAW")
        self.assertEqual(snapshot["prompt_text"], "실제로 호출한 문구")
        self.assertEqual(snapshot["target_competitor"], "실행 당시 경쟁사")
        self.assertEqual(snapshot["intent_id"], "CURRENT-INTENT")
        self.assertEqual(snapshot["intent_source"], "review")
        self.assertEqual(snapshot["source_volume"], "42")
        self.assertEqual(snapshot["is_longtail"], "Y")
        self.assertEqual(snapshot["lang"], "en")
        self.assertEqual(snapshot["prompt_analysis_contract_status"], "complete")
        self.assertEqual(
            snapshot["prompt_text_hash"],
            publish.prompt_text_hash("실제로 호출한 문구"),
        )

    def test_missing_current_intent_headers_block_reused_complete_raw(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "prompts.csv").write_text(
                "prompt_id,category_code,category,subcategory,prompt_text,target_competitor\n",
                encoding="utf-8",
            )
            raw_prompts = {
                "NEUTRAL-001": {
                    "prompt_id": "NEUTRAL-001",
                    "category_code": "NEUTRAL",
                    "category": "중립",
                    "subcategory": "TRUST",
                    "prompt_text": "재사용한 원 질문",
                    "target_competitor": "",
                    "intent_id": "TRUST-OLD",
                    "intent_source": "keyword",
                    "source_volume": 10,
                    "is_longtail": False,
                    "lang": "ko",
                    "observation_contract_version": "m0b-v1",
                    "prompt_analysis_contract_status": "complete",
                }
            }

            rows, _source = publish.build_prompts_snapshot(root, raw_prompts)

        self.assertEqual(len(rows), 1)
        self.assertEqual(
            rows[0]["prompt_analysis_contract_status"],
            "degraded_contract",
        )
        self.assertEqual(
            publish.degraded_prompt_contract_ids({"NEUTRAL-001": rows[0]}),
            ["NEUTRAL-001"],
        )

    def test_invalid_current_analysis_values_block_reused_complete_raw(self):
        fields = [
            "prompt_id",
            "category_code",
            "category",
            "subcategory",
            "prompt_text",
            "target_competitor",
            "intent_id",
            "intent_source",
            "source_volume",
            "is_longtail",
            "lang",
        ]
        raw_prompts = {
            "NEUTRAL-001": {
                "prompt_id": "NEUTRAL-001",
                "prompt_text": "재사용한 원 질문",
                "observation_contract_version": "m0b-v1",
                "prompt_analysis_contract_status": "complete",
                "intent_id": "OLD",
                "intent_source": "keyword",
                "source_volume": 10,
                "is_longtail": "N",
                "lang": "ko",
            }
        }
        invalid_values = (
            {"lang": "", "is_longtail": "N"},
            {"lang": "ko", "is_longtail": ""},
            {"lang": "xx", "is_longtail": "N"},
            {"lang": "ko", "is_longtail": "maybe"},
        )

        for invalid in invalid_values:
            with self.subTest(invalid=invalid), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                with (root / "prompts.csv").open(
                    "w", encoding="utf-8", newline=""
                ) as handle:
                    writer = csv.DictWriter(handle, fieldnames=fields)
                    writer.writeheader()
                    writer.writerow({
                        "prompt_id": "NEUTRAL-001",
                        "category_code": "NEUTRAL",
                        "category": "중립",
                        "subcategory": "TRUST",
                        "prompt_text": "현재 질문",
                        "target_competitor": "",
                        "intent_id": "CURRENT",
                        "intent_source": "keyword",
                        "source_volume": "20",
                        **invalid,
                    })

                rows, _source = publish.build_prompts_snapshot(root, raw_prompts)

            self.assertEqual(
                rows[0]["prompt_analysis_contract_status"],
                "degraded_contract",
            )
            self.assertEqual(
                publish.degraded_prompt_contract_ids({"NEUTRAL-001": rows[0]}),
                ["NEUTRAL-001"],
            )

    def test_current_csv_missing_raw_prompt_id_is_publish_blocking(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fields = [
                "prompt_id",
                "category_code",
                "category",
                "subcategory",
                "prompt_text",
                "target_competitor",
                "intent_id",
                "intent_source",
                "source_volume",
                "is_longtail",
                "lang",
            ]
            with (root / "prompts.csv").open(
                "w", encoding="utf-8", newline=""
            ) as handle:
                writer = csv.DictWriter(handle, fieldnames=fields)
                writer.writeheader()
                writer.writerow({
                    "prompt_id": "NEUTRAL-OTHER",
                    "category_code": "NEUTRAL",
                    "category": "중립",
                    "subcategory": "TRUST",
                    "prompt_text": "다른 질문",
                    "target_competitor": "",
                    "intent_id": "OTHER",
                    "intent_source": "keyword",
                    "source_volume": "20",
                    "is_longtail": "N",
                    "lang": "ko",
                })
            raw_prompts = {
                "NEUTRAL-001": {
                    "prompt_id": "NEUTRAL-001",
                    "prompt_text": "실행 당시 질문",
                    "observation_contract_version": "m0b-v1",
                    "prompt_analysis_contract_status": "complete",
                }
            }

            rows, _source = publish.build_prompts_snapshot(root, raw_prompts)

        by_id = {row["prompt_id"]: row for row in rows}
        self.assertEqual(
            by_id["NEUTRAL-001"]["prompt_analysis_contract_status"],
            "degraded_contract",
        )
        self.assertIn(
            "NEUTRAL-001",
            publish.degraded_prompt_contract_ids(by_id),
        )

    def test_duplicate_current_prompt_id_is_publish_blocking(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "prompts.csv").write_text(
                "prompt_id,category_code,category,subcategory,prompt_text,target_competitor,"
                "intent_id,intent_source,source_volume,is_longtail,lang\n"
                "NEUTRAL-001,NEUTRAL,중립,TRUST,첫 질문,,I1,keyword,10,N,ko\n"
                "NEUTRAL-001,NEUTRAL,중립,TRUST,둘째 질문,,I2,keyword,20,Y,ko\n",
                encoding="utf-8",
            )
            raw_prompts = {
                "NEUTRAL-001": {
                    "prompt_id": "NEUTRAL-001",
                    "prompt_text": "실행 당시 질문",
                    "observation_contract_version": "m0b-v1",
                    "prompt_analysis_contract_status": "complete",
                }
            }

            rows, _source = publish.build_prompts_snapshot(root, raw_prompts)

        self.assertEqual(rows[0]["intent_id"], "I1")
        self.assertEqual(
            rows[0]["prompt_analysis_contract_status"],
            "degraded_contract",
        )

    def test_missing_current_prompts_csv_is_publish_blocking_for_run_scoped_raw(self):
        raw_prompts = {
            "NEUTRAL-001": {
                "prompt_id": "NEUTRAL-001",
                "prompt_text": "실행 당시 질문",
                "observation_contract_version": "m0b-v1",
                "prompt_analysis_contract_status": "complete",
            }
        }
        with tempfile.TemporaryDirectory() as tmp:
            rows, _source = publish.build_prompts_snapshot(Path(tmp), raw_prompts)

        self.assertEqual(
            rows[0]["prompt_analysis_contract_status"],
            "degraded_contract",
        )
        self.assertEqual(
            publish.degraded_prompt_contract_ids({"NEUTRAL-001": rows[0]}),
            ["NEUTRAL-001"],
        )

    def test_pure_legacy_raw_only_snapshot_remains_read_compatible(self):
        raw_prompts = {
            "LEGACY-001": {
                "prompt_id": "LEGACY-001",
                "prompt_text": "과거 실행 질문",
                "intent_id": "",
                "lang": "",
            }
        }
        with tempfile.TemporaryDirectory() as tmp:
            rows, source = publish.build_prompts_snapshot(Path(tmp), raw_prompts)

        self.assertEqual(source, "responses.jsonl")
        self.assertFalse(rows[0].get("prompt_analysis_contract_status"))
        self.assertEqual(
            publish.degraded_prompt_contract_ids({"LEGACY-001": rows[0]}),
            [],
        )

    def test_only_new_degraded_prompt_contract_is_publish_blocking(self):
        prompts = {
            "new-good": {
                "observation_contract_version": "m0b-v1",
                "prompt_analysis_contract_status": "complete",
            },
            "new-bad": {
                "observation_contract_version": "m0b-v1",
                "prompt_analysis_contract_status": "degraded_contract",
            },
            "legacy": {},
        }

        self.assertEqual(
            publish.degraded_prompt_contract_ids(prompts),
            ["new-bad"],
        )

    def test_supabase_export_explicitly_requires_intent_migration_columns(self):
        response = mock.Mock(status_code=200)
        response.json.return_value = []
        with mock.patch("requests.get", return_value=response) as get:
            export_prompts.fetch_prompts("brand", "https://example.supabase.co", "key")

        selected = get.call_args.kwargs["params"]["select"]
        for field in export_prompts.PROMPT_INTENT_CSV_COLUMNS:
            self.assertIn(field, selected)


if __name__ == "__main__":
    unittest.main(verbosity=2)
