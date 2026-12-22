from __future__ import annotations

from common import config_fallback  # noqa: E402  (config.py 없을 때 sample 대체)

config_fallback.install()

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
spec = importlib.util.spec_from_file_location(
    "pipeline_02_generation_safety", ROOT / "pipeline/02_generate_prompts.py"
)
if spec is None or spec.loader is None:
    raise RuntimeError("prompt generator import failed")
generator = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = generator
spec.loader.exec_module(generator)

import cost_utils  # noqa: E402
from promptgen import runtime as generation_runtime  # noqa: E402  (실행 상태·call_llm 정본)


class GenerationSafetyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.model = "generation-test-model"
        self.pricing = {
            self.model: {
                "input": 1.0,
                "output": 1.0,
                "cache_read": 0.1,
                "cache_write": 1.25,
            }
        }
        generation_runtime.GEN_USAGE.clear()
        generation_runtime.GEN_USAGE_BY_MODEL.clear()
        generation_runtime.GEN_FAILURE_REPORT = None
        generation_runtime.GEN_INVOCATION_REPORT = None
        generation_runtime.GEN_INVOCATION_ID = ""

    def _base_row(self, prompt_id: str, category: str = "NEUTRAL") -> dict:
        return generator.make_row(
            prompt_id=prompt_id,
            category_code=category,
            subcategory="CAT" if category == "NEUTRAL" else "",
            prompt_text=f"{prompt_id}에 해당하는 충분히 긴 한국어 제품 추천 질문이 뭐야",
            target_competitor="",
            intent_id=prompt_id,
            intent_source="TEMPLATE",
        )

    def _localized_row(self, base: dict, lang: str) -> dict:
        row = dict(base)
        row["prompt_id"] = generator.localized_prompt_id(base["prompt_id"], lang)
        row["prompt_text"] = f"localized {lang} question for {base['prompt_id']}?"
        row["lang"] = lang
        return row

    def test_ambiguous_generation_is_not_retried_and_persists_cost_floor(self) -> None:
        messages = SimpleNamespace(create=mock.Mock(side_effect=TimeoutError("after dispatch")))
        with tempfile.TemporaryDirectory() as temporary:
            with (
                mock.patch.object(generator.config, "PRICING", self.pricing),
                mock.patch.object(cost_utils, "PRICING", self.pricing),
            ):
                failure = Path(temporary) / "failure.json"
                generation_runtime.GEN_FAILURE_REPORT = failure
                generation_runtime.GEN_BUDGET = generator.GenerationBudget(10.0)
                with self.assertRaises(generator.AmbiguousGenerationError):
                    generator.call_llm(
                        SimpleNamespace(messages=messages),
                        "question",
                        model=self.model,
                    )

                payload = json.loads(failure.read_text(encoding="utf-8"))

        self.assertEqual(messages.create.call_count, 1)
        self.assertEqual(payload["status"], "blocked")
        self.assertGreater(payload["cost_usd"], 0)
        self.assertEqual(payload["cost_usd"], payload["ambiguous_reserved_usd"])

    def test_generation_budget_is_checked_before_dispatch(self) -> None:
        messages = SimpleNamespace(create=mock.Mock())
        with (
            mock.patch.object(generator.config, "PRICING", self.pricing),
            mock.patch.object(cost_utils, "PRICING", self.pricing),
        ):
            generation_runtime.GEN_FAILURE_REPORT = None
            generation_runtime.GEN_BUDGET = generator.GenerationBudget(0.0)
            with self.assertRaises(generator.GenerationBudgetExceeded):
                generator.call_llm(
                    SimpleNamespace(messages=messages),
                    "question",
                    model=self.model,
                )

        self.assertEqual(messages.create.call_count, 0)

    def test_localized_rows_cannot_mask_a_korean_category_deficit(self) -> None:
        base = [self._base_row("NEUTRAL-001")]
        localized = [self._localized_row(base[0], "en")]

        with self.assertRaisesRegex(
            generator.GenerationCompletenessError,
            r"base Korean category deficit: NEUTRAL=1/2",
        ):
            generator.validate_generation_completeness(
                base_rows=base,
                localized_rows=localized,
                languages=["ko", "en"],
                targets={"NEUTRAL": 2},
            )

        quality = generator.build_prompt_quality_report(
            rows=[*base, *localized],
            brand={"brand_name": "테스트브랜드"},
            competitors=[],
            targets={"NEUTRAL": 2},
            source_plan={},
        )
        self.assertEqual(quality["category_counts"]["NEUTRAL"], 2)
        self.assertEqual(quality["target_compliance"]["NEUTRAL"]["actual"], 1)
        self.assertFalse(quality["target_compliance"]["NEUTRAL"]["ok"])

    def test_unsupported_localization_language_fails_closed(self) -> None:
        with self.assertRaisesRegex(
            generator.GenerationCompletenessError,
            r"unsupported localization language 'fr'",
        ):
            generator.normalize_generation_languages(["ko", "fr"])

    def test_localization_matrix_requires_exactly_one_row_per_base_and_language(self) -> None:
        base = [self._base_row("NEUTRAL-001"), self._base_row("NEUTRAL-002")]
        first_en = self._localized_row(base[0], "en")

        with self.subTest("missing row"):
            with self.assertRaisesRegex(
                generator.GenerationCompletenessError,
                "incomplete localization matrix",
            ):
                generator.validate_generation_completeness(
                    base_rows=base,
                    localized_rows=[first_en],
                    languages=["ko", "en"],
                    targets={"NEUTRAL": 2},
                )

        with self.subTest("duplicate row"):
            with self.assertRaisesRegex(
                generator.GenerationCompletenessError,
                "duplicate localization",
            ):
                generator.validate_generation_completeness(
                    base_rows=base,
                    localized_rows=[
                        first_en,
                        dict(first_en),
                        self._localized_row(base[1], "en"),
                    ],
                    languages=["ko", "en"],
                    targets={"NEUTRAL": 2},
                )

        complete = generator.validate_generation_completeness(
            base_rows=base,
            localized_rows=[
                self._localized_row(row, lang)
                for lang in ("en", "ja")
                for row in base
            ],
            languages=["ko", "EN", "ja", "en"],
            targets={"NEUTRAL": 2},
        )
        self.assertTrue(complete["complete"])
        self.assertEqual(complete["required_languages"], ["en", "ja"])
        self.assertEqual(complete["localized_row_counts"], {"en": 2, "ja": 2})

    def test_failed_completeness_keeps_known_good_artifacts_and_persists_cost(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            prompts = root / "prompts.csv"
            report = root / "prompt_generation_report.json"
            prompts.write_bytes(b"known-good-prompts\n")
            report.write_bytes(b'{"status":"known-good"}\n')
            original_prompts = prompts.read_bytes()
            original_report = report.read_bytes()

            generation_runtime.GEN_FAILURE_REPORT = root / "prompt_generation_failure.json"
            generation_runtime.GEN_INVOCATION_REPORT = root / "prompt_generation_invocation.json"
            generation_runtime.GEN_INVOCATION_ID = "generation-test-invocation"
            generation_runtime.GEN_BUDGET = generator.GenerationBudget(None)
            generation_runtime.GEN_BUDGET.spent = 1.25
            generation_runtime.GEN_USAGE.update({"calls": 3, "input_tokens": 120})

            base = [self._base_row("NEUTRAL-001")]
            localized = [self._localized_row(base[0], "en")]
            with self.assertRaises(generator.GenerationCompletenessError):
                generator.publish_generation_result(
                    prompts_file=prompts,
                    report_file=report,
                    fieldnames=generator.PROMPT_OUTPUT_FIELDS,
                    base_rows=base,
                    localized_rows=localized,
                    languages=["ko", "en"],
                    targets={"NEUTRAL": 2},
                    report={"total_prompts": 2},
                )

            self.assertEqual(prompts.read_bytes(), original_prompts)
            self.assertEqual(report.read_bytes(), original_report)
            failure = json.loads(generation_runtime.GEN_FAILURE_REPORT.read_text(encoding="utf-8"))
            invocation = json.loads(generation_runtime.GEN_INVOCATION_REPORT.read_text(encoding="utf-8"))
            self.assertEqual(failure["status"], "failed")
            self.assertEqual(failure["generation_invocation_id"], "generation-test-invocation")
            self.assertEqual(failure["usage"]["calls"], 3)
            self.assertEqual(failure["cost_usd"], 1.25)
            self.assertEqual(invocation["status"], "failed")
            self.assertFalse(invocation["reused"])
            self.assertEqual(invocation["cost_usd"], 1.25)
            self.assertEqual(list(root.glob(".*.candidate.*")), [])

    def test_complete_candidate_pair_is_published_after_staging(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            prompts = root / "prompts.csv"
            report = root / "prompt_generation_report.json"
            prompts.write_text("old prompts", encoding="utf-8")
            report.write_text("old report", encoding="utf-8")
            generation_runtime.GEN_FAILURE_REPORT = root / "prompt_generation_failure.json"
            generation_runtime.GEN_INVOCATION_REPORT = root / "prompt_generation_invocation.json"
            generation_runtime.GEN_BUDGET = generator.GenerationBudget(None)

            base = [self._base_row("NEUTRAL-001")]
            localized = [self._localized_row(base[0], "en")]
            published = generator.publish_generation_result(
                prompts_file=prompts,
                report_file=report,
                fieldnames=generator.PROMPT_OUTPUT_FIELDS,
                base_rows=base,
                localized_rows=localized,
                languages=["ko", "en"],
                targets={"NEUTRAL": 1},
                report={"total_prompts": 2},
            )

            self.assertEqual(published["prompts_row_count"], 2)
            self.assertTrue(published["generation_completeness"]["complete"])
            self.assertEqual(
                json.loads(report.read_text(encoding="utf-8"))["prompts_sha256"],
                published["prompts_sha256"],
            )
            with prompts.open("r", encoding="utf-8", newline="") as handle:
                self.assertEqual(sum(1 for _ in handle) - 1, 2)

    def test_cli_emits_terminal_markers_only_for_classified_generation_errors(self) -> None:
        cases = (
            (generator.AmbiguousGenerationError("unknown paid result"), "blocked"),
            (generator.GenerationCallError("known failure"), "failed"),
        )
        for error, status in cases:
            with self.subTest(status=status):
                with (
                    mock.patch.object(generator, "main", side_effect=error),
                    mock.patch.object(generator, "_persist_generation_failure") as persist,
                    mock.patch("builtins.print") as output,
                ):
                    self.assertEqual(generator.cli_main(), 1)
                    persist.assert_called_once_with(
                        str(error),
                        ambiguous=(status == "blocked"),
                    )
                    output.assert_any_call(f"GENERATION_RUN_STATUS={status}", flush=True)

        with (
            mock.patch.object(generator, "main", side_effect=RuntimeError("unclassified")),
            mock.patch("builtins.print") as output,
        ):
            with self.assertRaisesRegex(RuntimeError, "unclassified"):
                generator.cli_main()
            self.assertFalse(
                any("GENERATION_RUN_STATUS=" in str(call) for call in output.call_args_list)
            )


if __name__ == "__main__":
    unittest.main(verbosity=2)
