"""Regression tests for call-linked fanout and citation sidecars."""

from __future__ import annotations

import unittest

from pipeline.tools.call_trace import build_citations_by_call, build_fanout_by_call


class TestCallTrace(unittest.TestCase):
    def test_searchapi_original_query_is_separate_from_hidden_fanout(self):
        rows = build_fanout_by_call([{
            "call_key": "P1|searchapi|1",
            "prompt_id": "P1",
            "engine": "searchapi",
            "run_number": 1,
            "prompt_text": "원 질문",
            "fanout_queries": [],
            "fanout_observation_status": "provider_hidden",
        }])

        self.assertEqual(len(rows), 2)
        original = next(row for row in rows if row["query_type"] == "original_query")
        hidden = next(row for row in rows if row["query_type"] == "actual_subquery")
        self.assertEqual(original["raw_query"], "원 질문")
        self.assertEqual(original["observation_status"], "observed")
        self.assertEqual(hidden["raw_query"], "")
        self.assertEqual(hidden["observation_status"], "provider_hidden")

    def test_site_operator_is_classified_without_losing_call_context(self):
        rows = build_fanout_by_call([{
            "call_key": "P1|openai|2",
            "prompt_id": "P1",
            "intent_id": "INT-1",
            "category_code": "NEUTRAL",
            "subcategory": "TRUST",
            "engine": "openai",
            "run_number": 2,
            "status": "success",
            "completed_at": "2026-07-12T10:00:00+09:00",
            "retrieval_observation_status": "provider_hidden",
            "citation_observation_status": "observed",
            "fanout_queries": ["site:ours.example 인증", "일반 검색"],
            "fanout_observation_status": "observed",
        }])

        self.assertEqual([row["query_type"] for row in rows], ["site_operator", "actual_subquery"])
        self.assertTrue(all(row["analysis_intent_id"] == "INT-1" for row in rows))
        self.assertTrue(all(row["engine"] == "openai" for row in rows))
        self.assertTrue(all(row["run_number"] == "2" for row in rows))
        self.assertTrue(all(row["call_status"] == "success" for row in rows))
        self.assertTrue(all(row["observed_at"] == "2026-07-12T10:00:00+09:00" for row in rows))
        self.assertTrue(all(row["citation_observation_status"] == "observed" for row in rows))

    def test_same_url_at_different_source_stages_is_preserved(self):
        rows = build_citations_by_call([{
            "call_key": "P1|anthropic|1",
            "prompt_id": "P1",
            "engine": "anthropic",
            "run_number": 1,
            "source_observations": [
                {
                    "url": "https://ours.example/evidence",
                    "title": "Result",
                    "stage": "search_result",
                    "provider_semantics": "tool_result",
                    "observation_status": "observed",
                },
                {
                    "url": "https://ours.example/evidence",
                    "title": "Citation",
                    "stage": "inline_citation",
                    "provider_semantics": "text_citation",
                    "observation_status": "observed",
                },
            ],
        }])

        self.assertEqual([row["source_stage"] for row in rows], [
            "search_result", "inline_citation"
        ])
        self.assertTrue(all(row["domain"] == "ours.example" for row in rows))

    def test_legacy_citations_are_never_back_inferred(self):
        rows = build_citations_by_call([{
            "prompt_id": "P1",
            "engine": "perplexity",
            "run_number": 1,
            "citations": [{"url": "https://example.com/page", "title": "Page"}],
        }])

        self.assertEqual(rows[0]["source_stage"], "legacy_unknown")
        self.assertEqual(rows[0]["observation_status"], "legacy_unknown")

    def test_empty_observed_citation_surface_gets_status_row(self):
        rows = build_citations_by_call([{
            "prompt_id": "P1",
            "engine": "openai",
            "run_number": 1,
            "source_observations": [],
            "citations": [],
            "citation_observation_status": "observed",
        }])

        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["url"], "")
        self.assertEqual(rows[0]["source_stage"], "final_citation_none")
        self.assertEqual(rows[0]["observation_status"], "not_observed")
        self.assertEqual(rows[0]["citation_observation_status"], "observed")

    def test_search_result_only_preserves_observed_empty_final_citation(self):
        rows = build_citations_by_call([{
            "call_key": "P1|anthropic|1",
            "prompt_id": "P1",
            "engine": "anthropic",
            "run_number": 1,
            "status": "success",
            "requested_at": "2026-07-12T09:59:00+09:00",
            "fanout_observation_status": "observed",
            "retrieval_observation_status": "observed",
            "citation_observation_status": "observed",
            "source_observations": [{
                "url": "https://example.com/result",
                "stage": "search_result",
                "observation_status": "observed",
            }],
        }])

        self.assertEqual(
            [row["source_stage"] for row in rows],
            ["search_result", "final_citation_none"],
        )
        sentinel = rows[-1]
        self.assertEqual(sentinel["observation_status"], "not_observed")
        self.assertEqual(sentinel["retrieval_observation_status"], "observed")
        self.assertEqual(sentinel["citation_observation_status"], "observed")
        self.assertEqual(sentinel["observed_at"], "2026-07-12T09:59:00+09:00")

    def test_failed_call_keeps_all_call_level_statuses(self):
        fanout = build_fanout_by_call([{
            "call_key": "P2|openai|1",
            "prompt_id": "P2",
            "engine": "openai",
            "run_number": 1,
            "status": "error",
            "completed_at": "2026-07-12T10:01:00+09:00",
            "fanout_observation_status": "extraction_failed",
            "retrieval_observation_status": "extraction_failed",
            "citation_observation_status": "extraction_failed",
        }])

        self.assertEqual(len(fanout), 1)
        self.assertEqual(fanout[0]["call_status"], "error")
        self.assertEqual(fanout[0]["observation_status"], "extraction_failed")
        self.assertEqual(fanout[0]["retrieval_observation_status"], "extraction_failed")
        self.assertEqual(fanout[0]["citation_observation_status"], "extraction_failed")

    def test_retry_uses_latest_terminal_record_for_same_call(self):
        common = {
            "call_key": "P3|openai|1",
            "prompt_id": "P3",
            "engine": "openai",
            "run_number": 1,
        }
        rows = build_fanout_by_call([
            {
                **common,
                "status": "error",
                "fanout_observation_status": "extraction_failed",
            },
            {
                **common,
                "status": "success",
                "fanout_observation_status": "observed",
                "fanout_queries": ["최종 검색어"],
            },
        ])

        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["call_status"], "success")
        self.assertEqual(rows[0]["raw_query"], "최종 검색어")


if __name__ == "__main__":
    unittest.main(verbosity=2)
