"""Regression tests for the 04 parse estimator's all-engine scope."""

from __future__ import annotations

from common import config_fallback  # noqa: E402  (config.py 없을 때 sample 대체)

config_fallback.install()

import sys
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "pipeline"))

import cost_utils  # noqa: E402


class CostUtilsParseScopeTestCase(unittest.TestCase):
    def test_cycle_and_geo_parse_all_engine_tasks_with_category_routing(self) -> None:
        tasks = [
            ("openai", {"category_code": "H2H"}, 1),
            ("anthropic", {"category_code": "H2H"}, 1),
            ("gemini", {"category_code": "NEUTRAL"}, 1),
            ("anthropic", {"category_code": "NEUTRAL"}, 1),
            ("anthropic", {"category_code": "H2H"}, 2),
        ]
        engine_cfg = {
            "openai": {"model": "audit-openai"},
            "anthropic": {"model": "audit-anthropic"},
            "gemini": {"model": "audit-gemini"},
        }

        def parse_cost(_model: str, input_tokens: int, output_tokens: int, **_kwargs) -> float:
            del output_tokens
            return input_tokens / 1000

        with (
            mock.patch.object(cost_utils, "parser_api_available", return_value=True),
            mock.patch.object(
                cost_utils,
                "_audit_plan",
                return_value=(tasks, engine_cfg, "anthropic", 2),
            ),
            mock.patch.object(cost_utils, "actual_audit_profiles", return_value={}),
            mock.patch.object(
                cost_utils,
                "_estimate_audit_tasks",
                return_value=(10.0, {"all-engines": {"calls": len(tasks)}}),
            ) as audit_estimate,
            mock.patch.object(
                cost_utils,
                "_generation_estimate",
                return_value=(0.0, "fixture", "fixture-model"),
            ),
            mock.patch.object(
                cost_utils,
                "PARSER_MODEL_BY_CATEGORY",
                {"H2H": "parser-sonnet", "*": "parser-haiku"},
            ),
            mock.patch.object(
                cost_utils,
                "PRICING",
                {
                    model: {
                        "input": 1,
                        "output": 1,
                        "cache_read": 1,
                        "cache_write": 1,
                    }
                    for model in ("parser-sonnet", "parser-haiku")
                },
            ),
            mock.patch.object(cost_utils, "cost_claude", side_effect=parse_cost),
        ):
            cycle = cost_utils.estimate_cycle("/unused", 3, 2)
            geo = cost_utils.estimate_geo_run(
                "/unused", max_calls=len(tasks), include_generation=False
            )

        expected = {
            "parser-sonnet": {"calls": 3, "cost_usd": 3.0},
            "parser-haiku": {"calls": 2, "cost_usd": 2.0},
        }
        self.assertEqual(cycle["stages"]["04_by_model"], expected)
        self.assertEqual(cycle["stages"]["04_parse"], 5.0)
        self.assertEqual(geo["stages"]["04_by_model"], expected)
        self.assertEqual(geo["stages"]["04_parse"], 5.0)

        # Audit estimation must continue to include every selected engine task.
        self.assertEqual(audit_estimate.call_count, 2)
        for call in audit_estimate.call_args_list:
            self.assertEqual(call.args[0], tasks)

    def test_unpriced_routed_parser_model_fails_before_estimation(self) -> None:
        tasks = [("openai", {"category_code": "H2H"}, 1)]
        with (
            mock.patch.object(cost_utils, "PARSER_MODEL_BY_CATEGORY", {"H2H": "unknown"}),
            mock.patch.object(cost_utils, "PRICING", {}),
        ):
            with self.assertRaisesRegex(
                cost_utils.UnknownPricingError, "04 parser 미정가 호출 차단"
            ):
                cost_utils._parse_estimate(tasks, None)

    def test_no_parser_key_omits_parse_reservation_and_pricing_requirement(self) -> None:
        tasks = [("openai", {"category_code": "H2H"}, 1)]
        with (
            mock.patch.object(
                cost_utils,
                "_audit_plan",
                return_value=(tasks, {"openai": {"model": "audit"}}, "openai", 1),
            ),
            mock.patch.object(cost_utils, "actual_audit_profiles", return_value={}),
            mock.patch.object(
                cost_utils,
                "_estimate_audit_tasks",
                return_value=(1.25, {"openai": {"cost_usd": 1.25}}),
            ),
            mock.patch.object(cost_utils, "ANTHROPIC_API_KEY", ""),
            mock.patch.object(cost_utils, "PRICING", {}),
        ):
            estimate = cost_utils.estimate_geo_run(
                "/unused", max_calls=1, include_generation=False
            )

        self.assertFalse(estimate["include_parse"])
        self.assertEqual(estimate["stages"]["04_parse"], 0.0)
        self.assertEqual(estimate["stages"]["04_by_model"], {})
        self.assertEqual(estimate["total_usd"], 1.25)

    def test_non_finite_pricing_is_rejected(self) -> None:
        with mock.patch.object(
            cost_utils,
            "PRICING",
            {
                "parser": {
                    "input": float("nan"),
                    "output": 1,
                    "cache_read": 1,
                    "cache_write": 1,
                }
            },
        ):
            self.assertIn("finite", cost_utils.parser_pricing_error("parser"))


if __name__ == "__main__":
    unittest.main()
