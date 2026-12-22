"""Regression tests for deterministic GEO stability metrics."""

from __future__ import annotations

import unittest

from pipeline.tools import stability_metrics as metrics


def row(
    prompt_id: str,
    run_number: int,
    *,
    engine: str = "openai",
    category: str = "NEUTRAL",
    mention: str = "N",
    recommended: str = "N",
    top1: str = "N",
    intent_id: str = "",
    fallback: str = "Y",
    cited_domains: str = "",
    citation_status: str = "provider_hidden",
    **extra,
):
    value = {
        "prompt_id": prompt_id,
        "run_number": run_number,
        "engine": engine,
        "model_returned": "test-model",
        "category_code": category,
        "subcategory": "TRUST",
        "mention_brand": mention,
        "our_brand_recommended": recommended,
        "our_brand_top1": top1,
        "intent_id": intent_id,
        "analysis_intent_id": intent_id or prompt_id,
        "intent_fallback_used": fallback,
        "prompt_input_sha256": f"hash-{prompt_id}",
        "execution_surface": "provider_api",
        "api_product": "openai_responses",
        "search_policy": "forced",
        "lang": "ko",
        "citation_observation_status": citation_status,
        "cited_domains": cited_domains,
        "parse_failed": "N",
        "off_topic": "N",
        "clarification_request": "N",
    }
    value.update(extra)
    return value


class TestPromptStability(unittest.TestCase):
    def test_stable_failure_is_not_reported_as_strength(self):
        rows = [row("P-FAIL", run) for run in range(1, 5)]

        prompt_rows, _formulation, digest = metrics.build_stability_outputs(rows)

        result = prompt_rows[0]
        self.assertEqual(result["modal_outcome"], "absent")
        self.assertEqual(result["consistency"], 1.0)
        self.assertEqual(result["success_rate"], 0.0)
        self.assertEqual(result["stability_status"], "stable")
        self.assertEqual(result["success_pattern"], "repeated_failure")
        self.assertEqual(digest["success_patterns"], {"repeated_failure": 1})

    def test_same_success_frequency_can_have_different_outcome_consistency(self):
        stable = [
            row("P-STABLE", 1, category="H2H", win_loss_draw="win"),
            row("P-STABLE", 2, category="H2H", win_loss_draw="loss"),
            row("P-STABLE", 3, category="H2H", win_loss_draw="loss"),
            row("P-STABLE", 4, category="H2H", win_loss_draw="loss"),
        ]
        variable = [
            row("P-VARIABLE", 1, category="H2H", win_loss_draw="win"),
            row("P-VARIABLE", 2, category="H2H", win_loss_draw="loss"),
            row("P-VARIABLE", 3, category="H2H", win_loss_draw="loss"),
            row("P-VARIABLE", 4, category="H2H", win_loss_draw="draw"),
        ]

        prompt_rows, _quality = metrics.build_prompt_stability(stable + variable)
        by_prompt = {item["prompt_id"]: item for item in prompt_rows}

        self.assertEqual(by_prompt["P-STABLE"]["success_rate"], 0.25)
        self.assertEqual(by_prompt["P-VARIABLE"]["success_rate"], 0.25)
        self.assertEqual(by_prompt["P-STABLE"]["consistency"], 0.75)
        self.assertEqual(by_prompt["P-VARIABLE"]["consistency"], 0.5)
        self.assertEqual(by_prompt["P-STABLE"]["stability_status"], "stable")
        self.assertEqual(by_prompt["P-VARIABLE"]["stability_status"], "mixed")

    def test_single_run_is_not_zero_stability(self):
        prompt_rows, _quality = metrics.build_prompt_stability([row("P-ONE", 1)])
        self.assertEqual(prompt_rows[0]["stability_status"], "not_repeated")
        self.assertEqual(prompt_rows[0]["success_pattern"], "not_measured")

    def test_duplicate_call_does_not_increase_run_count(self):
        original = row("P-DUP", 1, mention="Y")
        prompt_rows, quality = metrics.build_prompt_stability([original, dict(original)])
        self.assertEqual(prompt_rows[0]["n_runs"], 1)
        self.assertEqual(quality["duplicate_call_rows"], 1)

    def test_conflicting_duplicate_call_is_quarantined(self):
        mentioned = row("P-CONFLICT", 1, mention="Y")
        absent = row("P-CONFLICT", 1, mention="N")

        prompt_rows, quality = metrics.build_prompt_stability([mentioned, absent])

        self.assertEqual(prompt_rows, [])
        self.assertEqual(quality["duplicate_call_rows"], 0)
        self.assertEqual(quality["conflicting_call_count"], 1)
        self.assertEqual(quality["conflicting_call_rows"], 2)

    def test_executed_repeats_with_too_few_valid_outcomes_are_not_not_repeated(self):
        rows = [
            row("P-PARSE", run, parse_failed="Y" if run < 4 else "N")
            for run in range(1, 5)
        ]

        prompt_rows, _formulation, digest = metrics.build_stability_outputs(rows)
        result = prompt_rows[0]

        self.assertEqual(result["executed_run_count"], 4)
        self.assertEqual(result["valid_outcome_count"], 1)
        self.assertEqual(result["stability_status"], "insufficient_valid_outcomes")
        self.assertEqual(digest["repeat_group_count"], 1)
        self.assertEqual(digest["repeated_unmeasurable_group_count"], 1)
        self.assertEqual(digest["not_repeated_group_count"], 0)

    def test_blank_boolean_contract_is_unknown_not_absent(self):
        unknown = row("P-UNKNOWN", 1, mention="")

        prompt_rows, quality = metrics.build_prompt_stability([unknown])

        self.assertEqual(prompt_rows[0]["valid_outcome_count"], 0)
        self.assertEqual(prompt_rows[0]["unknown_outcome_rows"], 1)
        self.assertIsNone(prompt_rows[0]["consistency"])
        self.assertEqual(quality["unknown_outcome_rows"], 1)

    def test_success_metrics_match_05_category_card_contract(self):
        neutral, _ = metrics.build_prompt_stability([
            row("P-N", 1, mention="Y", recommended="N"),
        ])
        brand, _ = metrics.build_prompt_stability([
            row("P-B", 1, category="BRAND_ONLY", mention="Y", sentiment_to_brand="positive"),
            row("P-B", 2, category="BRAND_ONLY", mention="N"),
        ])
        comp, _ = metrics.build_prompt_stability([
            row("P-C", 1, category="COMP_ONLY", surfacing_outcome="co_mentioned"),
        ])

        self.assertEqual(neutral[0]["success_metric"], "mention_rate")
        self.assertEqual(neutral[0]["success_rate"], 1.0)
        self.assertEqual(brand[0]["success_metric"], "positive_rate_among_mentions")
        self.assertEqual(brand[0]["success_denominator"], 1)
        self.assertEqual(brand[0]["success_rate"], 1.0)
        self.assertEqual(comp[0]["success_metric"], "surfaced_or_co_mentioned_rate")
        self.assertEqual(comp[0]["success_rate"], 1.0)

    def test_stable_brand_absence_is_repeated_failure_not_strength(self):
        rows = [
            row("P-B-ABSENT", run, category="BRAND_ONLY", mention="N")
            for run in range(1, 5)
        ]

        prompt_rows, _quality = metrics.build_prompt_stability(rows)

        self.assertIsNone(prompt_rows[0]["success_rate"])
        self.assertEqual(prompt_rows[0]["success_pattern"], "repeated_failure")


class TestCitationAndAgreement(unittest.TestCase):
    def test_h2h_pairwise_disagreement_is_separate_from_win_rate(self):
        rows = [
            row("P-H2H", 1, category="H2H", win_loss_draw="win"),
            row("P-H2H", 2, category="H2H", win_loss_draw="win"),
            row("P-H2H", 3, category="H2H", win_loss_draw="loss"),
        ]

        prompt_rows, _quality = metrics.build_prompt_stability(rows)
        result = prompt_rows[0]

        self.assertEqual(result["success_rate"], 0.6667)
        self.assertEqual(result["h2h_pair_count"], 3)
        self.assertEqual(result["h2h_disagreement_rate"], 0.6667)

    def test_citation_jaccard_uses_final_domain_sets_and_skips_both_empty(self):
        rows = [
            row("P-CITE", 1, citation_status="observed"),
            row("P-CITE", 2, citation_status="observed"),
            row("P-CITE", 3, citation_status="observed"),
        ]
        raw = [
            {
                **rows[0],
                "source_observations": [
                    {"url": "https://a.example/x", "stage": "inline_citation"},
                    {"url": "https://b.example/x", "stage": "inline_citation"},
                ],
            },
            {
                **rows[1],
                "source_observations": [
                    {"url": "https://a.example/y", "stage": "inline_citation"},
                ],
            },
            {**rows[2], "source_observations": []},
        ]

        prompt_rows, _quality = metrics.build_prompt_stability(rows, raw)
        result = prompt_rows[0]

        self.assertEqual(result["citation_pair_count"], 3)
        self.assertEqual(result["citation_domain_jaccard"], 0.1667)
        self.assertEqual(result["citation_observed_runs"], 3)

    def test_both_empty_citation_sets_are_not_perfect_jaccard(self):
        rows = [
            row("P-EMPTY", 1, citation_status="observed"),
            row("P-EMPTY", 2, citation_status="observed"),
        ]
        prompt_rows, _quality = metrics.build_prompt_stability(rows, rows)
        self.assertIsNone(prompt_rows[0]["citation_domain_jaccard"])
        self.assertEqual(prompt_rows[0]["citation_pair_count"], 0)
        self.assertEqual(prompt_rows[0]["citation_presence_consistency"], 1.0)

    def test_stage_aware_search_results_never_fall_back_to_legacy_cited_domains(self):
        parsed = row(
            "P-STAGE",
            1,
            citation_status="observed",
            cited_domains="legacy.example",
        )
        raw = {
            **parsed,
            "observation_contract_version": "m0b-v1",
            "source_observations": [
                {"url": "https://search.example/result", "stage": "search_result"},
            ],
        }

        self.assertEqual(metrics._citation_domains(parsed, raw), set())

    def test_stage_less_legacy_row_can_use_cited_domains_fallback(self):
        parsed = row(
            "P-LEGACY-CITE",
            1,
            citation_status="observed",
            cited_domains="legacy.example",
        )
        raw = dict(parsed)

        self.assertEqual(metrics._citation_domains(parsed, raw), {"legacy.example"})

    def test_raw_index_uses_latest_append_only_attempt_for_citations(self):
        parsed = row("P-RESUME", 1, citation_status="observed")
        failed_attempt = {
            **parsed,
            "status": "error",
            "citation_observation_status": "extraction_failed",
            "source_observations": [],
        }
        successful_attempt = {
            **parsed,
            "status": "success",
            "observation_contract_version": "m0b-v1",
            "source_observations": [
                {"url": "https://final.example/evidence", "stage": "inline_citation"},
            ],
        }

        prompt_rows, _quality = metrics.build_prompt_stability(
            [parsed],
            [failed_attempt, successful_attempt],
        )

        self.assertEqual(prompt_rows[0]["citation_observed_runs"], 1)

    def test_engine_agreement_only_uses_common_prompt_run_groups(self):
        rows = [
            row("P-COMMON", 1, engine="openai", mention="Y"),
            row("P-COMMON", 1, engine="anthropic", mention="Y"),
            row("P-COMMON", 2, engine="openai", mention="Y"),
            row("P-COMMON", 2, engine="anthropic"),
            row("P-ONLY", 1, engine="openai", mention="Y"),
        ]
        agreement = metrics.build_engine_agreement(rows)
        self.assertEqual(agreement["status"], "partial_coverage")
        self.assertEqual(agreement["candidate_prompt_count"], 2)
        self.assertEqual(agreement["candidate_prompt_run_groups"], 3)
        self.assertEqual(agreement["common_prompt_count"], 1)
        self.assertEqual(agreement["comparable_prompt_count"], 1)
        self.assertEqual(agreement["comparable_prompt_run_groups"], 2)
        self.assertEqual(agreement["agreement"], 0.5)
        self.assertEqual(agreement["prompt_coverage"], 0.5)
        self.assertEqual(agreement["prompt_run_coverage"], 0.6667)
        self.assertEqual(agreement["engine_count"], 2)

    def test_single_engine_is_reported_as_unmeasured_not_zero_agreement(self):
        agreement = metrics.build_engine_agreement([
            row("P-ONLY", 1, engine="openai", mention="Y"),
        ])

        self.assertEqual(agreement["status"], "single_engine_only")
        self.assertIsNone(agreement["agreement"])
        self.assertEqual(agreement["candidate_prompt_count"], 1)
        self.assertEqual(agreement["comparable_prompt_count"], 0)

    def test_engine_agreement_does_not_compare_different_prompt_contracts(self):
        openai = row("P-SAME-ID", 1, engine="openai", mention="Y")
        anthropic = row("P-SAME-ID", 1, engine="anthropic", mention="Y")
        anthropic["prompt_input_sha256"] = "different-prompt-hash"

        agreement = metrics.build_engine_agreement([openai, anthropic])

        self.assertEqual(agreement["status"], "no_common_calls")
        self.assertEqual(agreement["candidate_prompt_count"], 2)
        self.assertEqual(agreement["comparable_prompt_count"], 0)


class TestFormulationAgreement(unittest.TestCase):
    def test_shared_intent_variants_are_separate_from_prompt_repeatability(self):
        rows = []
        for prompt_id, mention in (("P-A", "Y"), ("P-B", "N")):
            for run_number in (1, 2, 3):
                rows.append(row(
                    prompt_id,
                    run_number,
                    mention=mention,
                    intent_id="INTENT-1",
                    fallback="N",
                ))

        formulation = metrics.build_formulation_agreement(rows)

        self.assertEqual(len(formulation), 1)
        self.assertEqual(formulation[0]["candidate_variant_count"], 2)
        self.assertEqual(formulation[0]["eligible_variant_count"], 2)
        self.assertEqual(formulation[0]["variant_count"], 2)
        self.assertEqual(formulation[0]["agreement"], 0.5)
        self.assertEqual(formulation[0]["sample_guard"], "low_n")

    def test_prompt_id_fallback_never_creates_formulation_agreement(self):
        rows = [
            row("P-A", 1, intent_id="P-A", fallback="Y"),
            row("P-B", 1, intent_id="P-A", fallback="Y"),
        ]
        self.assertEqual(metrics.build_formulation_agreement(rows), [])

    def test_formulation_agreement_requires_repeat_coverage_per_variant(self):
        rows = [
            *[
                row("P-A", run_number, mention="Y", intent_id="INTENT-1", fallback="N")
                for run_number in (1, 2, 3)
            ],
            row("P-B", 1, mention="N", intent_id="INTENT-1", fallback="N"),
        ]

        formulation = metrics.build_formulation_agreement(rows)

        self.assertEqual(len(formulation), 1)
        self.assertEqual(formulation[0]["candidate_variant_count"], 2)
        self.assertEqual(formulation[0]["eligible_variant_count"], 1)
        self.assertEqual(formulation[0]["insufficient_variant_count"], 1)
        self.assertIsNone(formulation[0]["agreement"])
        self.assertEqual(
            formulation[0]["sample_guard"],
            "insufficient_variant_coverage",
        )

    def test_formulation_tied_variant_is_excluded_instead_of_lexical_pick(self):
        rows = [
            row("P-A", 1, mention="Y", intent_id="INTENT-1", fallback="N"),
            row("P-A", 2, mention="Y", intent_id="INTENT-1", fallback="N"),
            row("P-A", 3, mention="N", intent_id="INTENT-1", fallback="N"),
            row("P-A", 4, mention="N", intent_id="INTENT-1", fallback="N"),
            *[
                row("P-B", run_number, mention="Y", intent_id="INTENT-1", fallback="N")
                for run_number in (1, 2, 3)
            ],
        ]

        formulation = metrics.build_formulation_agreement(rows)

        self.assertEqual(formulation[0]["tied_variant_count"], 1)
        self.assertEqual(formulation[0]["eligible_variant_count"], 1)
        self.assertIsNone(formulation[0]["agreement"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
