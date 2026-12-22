"""Focused tests for deterministic M2 coarse bottleneck diagnostics."""

from __future__ import annotations

import unittest

from pipeline.tools import diagnostic_bottlenecks as bottlenecks


def row(
    prompt_id: str,
    *,
    category: str = "NEUTRAL",
    subcategory: str = "TRUST",
    engine: str = "openai",
    run_number: int = 1,
    intent_id: str = "",
    cited_state: str = "observed",
    retrieved_state: str = "unknown",
    mention: str = "Y",
    recommended: str = "Y",
    top1: str = "Y",
    sentiment: str = "positive",
    surfacing: str = "surfaced",
    verdict: str = "win",
    **extra,
):
    value = {
        "prompt_id": prompt_id,
        "engine": engine,
        "run_number": run_number,
        "category_code": category,
        "subcategory": subcategory,
        "intent_id": intent_id,
        "analysis_intent_id": intent_id or prompt_id,
        "intent_fallback_used": "N" if intent_id else "Y",
        "owned_cited_state": cited_state,
        "owned_retrieved_state": retrieved_state,
        "mention_brand": mention,
        "our_brand_recommended": recommended,
        "our_brand_top1": top1,
        "sentiment_to_brand": sentiment,
        "surfacing_outcome": surfacing,
        "win_loss_draw": verdict,
        "parse_failed": "N",
        "off_topic": "N",
        "clarification_request": "N",
    }
    value.update(extra)
    return value


def calls(
    count: int,
    *,
    prefix: str = "P",
    category: str = "NEUTRAL",
    subcategory: str = "TRUST",
    **overrides,
):
    return [
        row(
            f"{prefix}-{index:02d}",
            category=category,
            subcategory=subcategory,
            **overrides,
        )
        for index in range(1, count + 1)
    ]


class TestCoverageAndScopeRules(unittest.TestCase):
    def test_small_subcategories_roll_up_to_category(self):
        rows = calls(4, prefix="TRUST", subcategory="TRUST", cited_state="not_observed")
        rows += calls(4, prefix="USE", subcategory="USE", cited_state="not_observed")

        portfolio = bottlenecks.build_bottleneck_portfolio(rows)

        self.assertEqual(len(portfolio["scopes"]), 1)
        self.assertEqual(portfolio["scopes"][0]["scope_level"], "category")
        self.assertEqual(portfolio["scopes"][0]["effective_n"], 8)
        b1 = next(card for card in portfolio["cards"] if card["bottleneck_id"] == "B1")
        self.assertEqual(b1["scope_key"], "NEUTRAL")

    def test_eligible_subcategory_keeps_detail(self):
        rows = []
        for index in range(8):
            rows.append(row(
                f"TRUST-{index:02d}",
                intent_id=f"INT-{index % 3}",
                cited_state="not_observed",
            ))

        portfolio = bottlenecks.build_bottleneck_portfolio(rows)

        self.assertEqual(portfolio["scopes"][0]["scope_level"], "subcategory")
        self.assertEqual(portfolio["scopes"][0]["subcategory"], "TRUST")
        self.assertEqual(portfolio["cards"][0]["scope_key"], "NEUTRAL:TRUST")

    def test_duplicate_call_does_not_cross_minimum_coverage(self):
        rows = calls(7, cited_state="not_observed")
        rows.append(dict(rows[0]))

        portfolio = bottlenecks.build_bottleneck_portfolio(rows)

        self.assertEqual(portfolio["cards"], [])
        self.assertEqual(portfolio["quality"]["duplicate_call_rows"], 1)
        self.assertEqual(portfolio["unassessable"][0]["reason_code"], "coverage_insufficient")
        self.assertEqual(portfolio["unassessable"][0]["valid_calls"], 7)

    def test_conflicting_call_is_quarantined_independent_of_row_order(self):
        stable = calls(9, cited_state="not_observed")
        conflicting = dict(stable[0], owned_cited_state="observed")

        first_negative = bottlenecks.build_bottleneck_portfolio(
            [stable[0], conflicting, *stable[1:]],
        )
        first_positive = bottlenecks.build_bottleneck_portfolio(
            [conflicting, stable[0], *stable[1:]],
        )

        self.assertEqual(first_negative["cards"], first_positive["cards"])
        self.assertEqual(first_negative["scopes"], first_positive["scopes"])
        self.assertEqual(first_negative["quality"]["conflicting_call_count"], 1)
        self.assertEqual(first_negative["quality"]["conflicting_call_rows"], 2)
        self.assertEqual(first_negative["quality"]["unique_call_rows"], 8)

    def test_traced_primary_call_without_parsed_outcome_is_unassessable(self):
        rows = calls(8)
        raw_calls = [dict(item, status="success") for item in rows]
        raw_calls.extend([
            row(
                "H-MISSING",
                category="H2H",
                subcategory="DEC",
                mention="N",
                recommended="N",
                top1="N",
                verdict="",
                status="error",
            ),
            # Secondary trace rows are outside a primary-only parsed scope and
            # must not create a false missing-outcome warning.
            row(
                "H-SECONDARY",
                category="H2H",
                subcategory="DEC",
                engine="anthropic",
                status="error",
            ),
        ])

        portfolio = bottlenecks.build_bottleneck_portfolio(
            rows,
            raw_calls=raw_calls,
        )
        missing = next(
            item
            for item in portfolio["unassessable"]
            if item["reason_code"] == "outcome_unavailable"
        )

        self.assertEqual(missing["category_code"], "H2H")
        self.assertEqual(missing["missing_outcome_calls"], 1)
        self.assertEqual(missing["effective_n"], 1)
        self.assertIn("error 1회", missing["detail"])
        self.assertEqual(portfolio["quality"]["missing_outcome_calls"], 1)


class TestObservationSemantics(unittest.TestCase):
    def test_unknown_retrieval_never_becomes_a_retrieval_gap_claim(self):
        rows = calls(
            8,
            cited_state="not_observed",
            retrieved_state="unknown",
            mention="N",
            recommended="N",
            top1="N",
        )

        portfolio = bottlenecks.build_bottleneck_portfolio(rows)
        b1 = next(card for card in portfolio["cards"] if card["bottleneck_id"] == "B1")
        customer_text = " ".join(
            b1[field] for field in ("observed_fact", "limitation", "hypothesis", "action")
        )

        self.assertIn("retrieval 실패로 단정할 수 없다", b1["limitation"])
        self.assertNotIn("검색되지", customer_text)
        self.assertNotIn("retrieval gap", customer_text.lower())
        self.assertEqual(b1["metric_key"], "owned_evidence_rate")

    def test_hidden_source_stage_is_explicitly_unassessable(self):
        rows = calls(8, cited_state="unknown", retrieved_state="unknown")

        portfolio = bottlenecks.build_bottleneck_portfolio(rows)

        self.assertNotIn("B1", {card["bottleneck_id"] for card in portfolio["cards"]})
        source_gap = next(
            item
            for item in portfolio["unassessable"]
            if item["reason_code"] == "source_stage_unobservable"
        )
        self.assertEqual(source_gap["affected_bottlenecks"], ["B1", "B2"])
        self.assertIn("판정하지 않는다", source_gap["detail"])

    def test_owned_evidence_without_mention_emits_brand_connection_card(self):
        rows = calls(8, mention="N", recommended="N", top1="N")

        portfolio = bottlenecks.build_bottleneck_portfolio(rows)
        b2 = next(card for card in portfolio["cards"] if card["bottleneck_id"] == "B2")

        self.assertEqual(b2["metric_count"], 0)
        self.assertEqual(b2["metric_denom"], 8)
        self.assertIn("자사 도메인 근거가 관측된 8회", b2["observed_fact"])
        self.assertIn("가능성과 호환된다", b2["hypothesis"])


class TestCategorySpecificOutcomes(unittest.TestCase):
    def test_four_categories_keep_distinct_primary_success_definitions(self):
        rows = calls(8, prefix="N", category="NEUTRAL")
        rows += calls(8, prefix="B", category="BRAND_ONLY")
        rows += calls(8, prefix="C", category="COMP_ONLY")
        rows += calls(8, prefix="H", category="H2H")

        scopes, _unassessable, _quality = bottlenecks.build_scope_metrics(rows)
        metrics = {
            scope["category_code"]: scope["primary_success_metric"]
            for scope in scopes
        }

        self.assertEqual(metrics, {
            "NEUTRAL": "mention_rate",
            "BRAND_ONLY": "positive_sentiment_rate",
            "COMP_ONLY": "exposure_rate",
            "H2H": "h2h_win_rate",
        })

    def test_neutral_can_emit_conversion_and_top_position_separately(self):
        rows = calls(8, recommended="N", top1="N")
        for index in range(3):
            rows[index]["our_brand_recommended"] = "Y"

        portfolio = bottlenecks.build_bottleneck_portfolio(rows)
        by_id = {card["bottleneck_id"]: card for card in portfolio["cards"]}

        self.assertEqual(by_id["B3"]["metric_key"], "option_conversion")
        self.assertEqual(by_id["B3"]["metric_rate"], 0.375)
        self.assertEqual(by_id["B4"]["metric_key"], "top_outcome_rate")
        self.assertEqual(by_id["B4"]["metric_denom"], 3)

    def test_brand_only_negative_context_is_not_treated_as_neutral_recommendation(self):
        rows = calls(
            8,
            category="BRAND_ONLY",
            sentiment="negative",
            recommended="N",
            top1="N",
        )

        portfolio = bottlenecks.build_bottleneck_portfolio(rows)
        b3 = next(card for card in portfolio["cards"] if card["bottleneck_id"] == "B3")

        self.assertEqual(b3["metric_key"], "positive_sentiment_rate")
        self.assertIn("구매 추천과 같은 의미가 아니다", b3["limitation"])

    def test_h2h_loss_uses_comparison_competitiveness_not_option_conversion(self):
        rows = calls(
            8,
            category="H2H",
            verdict="loss",
            recommended="N",
            top1="N",
        )

        portfolio = bottlenecks.build_bottleneck_portfolio(rows)
        by_id = {card["bottleneck_id"]: card for card in portfolio["cards"]}

        self.assertIn("B4", by_id)
        self.assertNotIn("B3", by_id)
        self.assertEqual(by_id["B4"]["metric_key"], "h2h_win_rate")

    def test_comp_only_uses_explicit_ranks_for_comparison_competitiveness(self):
        rows = calls(
            8,
            category="COMP_ONLY",
            recommended="N",
            top1="N",
        )
        for item in rows:
            # String ranks are what a direct csv.DictReader consumer sees.
            item["our_brand_rank"] = "3"
            item["target_competitor_rank"] = "1"

        portfolio = bottlenecks.build_bottleneck_portfolio(rows)
        b4 = next(card for card in portfolio["cards"] if card["bottleneck_id"] == "B4")

        self.assertEqual(b4["metric_key"], "comparison_advantage_rate")
        self.assertEqual(b4["metric_denom"], 8)
        self.assertEqual(b4["metric_count"], 0)

    def test_portfolio_never_emits_more_than_one_card_per_bottleneck(self):
        rows = calls(8, prefix="A", subcategory="TRUST", cited_state="not_observed")
        rows += calls(8, prefix="B", subcategory="USE", cited_state="not_observed")

        portfolio = bottlenecks.build_bottleneck_portfolio(rows, max_cards=99)
        card_ids = [card["bottleneck_id"] for card in portfolio["cards"]]

        self.assertLessEqual(len(card_ids), 4)
        self.assertEqual(len(card_ids), len(set(card_ids)))
        for card in portfolio["cards"]:
            self.assertTrue(all(
                card[field]
                for field in ("observed_fact", "limitation", "hypothesis", "action")
            ))


if __name__ == "__main__":
    unittest.main()
