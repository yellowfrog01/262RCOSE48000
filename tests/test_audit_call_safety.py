from __future__ import annotations

import threading
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import pipeline.cost_utils as cost_utils


runner = cost_utils._runner_module()


class AuditCallSafetyTests(unittest.TestCase):
    def test_paid_prompt_contract_rejects_unknown_categories_and_missing_targets(self) -> None:
        valid = {
            "prompt_id": "P1",
            "prompt_text": "question",
            "category_code": "NEUTRAL",
            "target_competitor": "",
        }
        self.assertEqual(runner.prompt_contract_error([valid]), "")
        self.assertIn(
            "category_code",
            runner.prompt_contract_error([{**valid, "category_code": "NEUTRL"}]),
        )
        self.assertIn(
            "target_competitor",
            runner.prompt_contract_error([{**valid, "category_code": "H2H"}]),
        )
        self.assertIn(
            "중복",
            runner.prompt_contract_error([valid, dict(valid)]),
        )

    def test_load_prompts_keeps_malformed_nonempty_rows_for_validation(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "prompts.csv"
            path.write_text(
                "prompt_id,prompt_text,category_code\nP1,,NEUTRAL\n",
                encoding="utf-8",
            )
            prompts = runner.load_prompts(str(path))
        self.assertEqual(len(prompts), 1)
        self.assertIn("prompt_id/prompt_text", runner.prompt_contract_error(prompts))
        self.assertEqual(
            prompts[0]["prompt_analysis_contract_status"],
            "degraded_contract",
        )
        self.assertIn("M0-B intent", runner.prompt_analysis_contract_error(prompts))

    def test_prompt_intent_metadata_reaches_envelope_without_changing_resume_hash(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "prompts.csv"
            path.write_text(
                "prompt_id,category_code,category,subcategory,prompt_text,target_competitor,"
                "intent_id,intent_source,source_volume,is_longtail,lang\n"
                "P1,NEUTRAL,neutral,trust,question,,INT-TRUST,KEYWORD,120,T,ko\n",
                encoding="utf-8",
            )
            prompt = runner.load_prompts(str(path))[0]

        self.assertEqual(prompt["prompt_analysis_contract_status"], "complete")
        self.assertEqual(runner.prompt_analysis_contract_error([prompt]), "")
        self.assertIn(
            "lang 오류",
            runner.prompt_analysis_contract_error([{**prompt, "lang": ""}]),
        )
        self.assertIn(
            "is_longtail 오류",
            runner.prompt_analysis_contract_error([{**prompt, "is_longtail": ""}]),
        )

        metadata_free = {
            key: value for key, value in prompt.items()
            if key not in {"intent_id", "intent_source", "source_volume", "is_longtail", "lang"}
        }
        self.assertEqual(runner.prompt_hash(prompt), runner.prompt_hash(metadata_free))

        row = runner.build_envelope(
            prompt,
            "openai",
            {"model": "gpt-5.4-mini"},
            1,
            "run-1",
            status="success",
            result={"content": "answer"},
            attempts=1,
        )
        self.assertEqual(row["intent_id"], "INT-TRUST")
        self.assertEqual(row["call_key"], "P1|openai|1")
        self.assertEqual(row["intent_source"], "KEYWORD")
        self.assertEqual(row["source_volume"], "120")
        self.assertEqual(row["is_longtail"], "T")
        self.assertEqual(row["lang"], "ko")
        self.assertEqual(row["analysis_intent_id"], "INT-TRUST")
        self.assertFalse(row["intent_fallback_used"])
        self.assertEqual(row["execution_surface"], "provider_api")
        self.assertEqual(row["api_product"], "openai_responses")
        self.assertEqual(row["search_policy"], "forced")
        self.assertEqual(row["prompt_analysis_contract_status"], "complete")

        corrected_prompt = {
            **prompt,
            "intent_id": "INT-CORRECTED",
            "intent_source": "manual_review",
            "source_volume": "240",
            "is_longtail": "N",
            "lang": "en",
        }
        self.assertEqual(runner.prompt_hash(prompt), runner.prompt_hash(corrected_prompt))
        self.assertIn(
            "P1|openai|1",
            runner.completed_success_keys(
                [row], {"P1": runner.prompt_hash(corrected_prompt)}
            ),
        )
        refreshed = runner.refresh_prompt_analysis_metadata([row], [corrected_prompt])[0]
        self.assertEqual(refreshed["intent_id"], "INT-CORRECTED")
        self.assertEqual(refreshed["analysis_intent_id"], "INT-CORRECTED")
        self.assertEqual(refreshed["intent_source"], "manual_review")
        self.assertEqual(refreshed["source_volume"], "240")
        self.assertEqual(refreshed["is_longtail"], "N")
        self.assertEqual(refreshed["lang"], "en")
        self.assertFalse(refreshed["intent_fallback_used"])
        self.assertEqual(refreshed["response"], row["response"])

        fallback = runner.build_envelope(
            {**metadata_free, "intent_id": ""},
            "openai",
            {"model": "gpt-5.4-mini"},
            1,
            "run-1",
            status="error",
            attempts=1,
        )
        self.assertEqual(fallback["analysis_intent_id"], "P1")
        self.assertTrue(fallback["intent_fallback_used"])

    def test_openai_responses_caps_server_side_tool_calls(self) -> None:
        create = mock.Mock(return_value=SimpleNamespace(
            output=[],
            output_text="answer",
            model="gpt-5",
            usage=SimpleNamespace(
                input_tokens=10,
                output_tokens=5,
                total_tokens=15,
                input_tokens_details=None,
                output_tokens_details=None,
            ),
        ))
        scoped = SimpleNamespace(responses=SimpleNamespace(create=create))
        client = SimpleNamespace(with_options=mock.Mock(return_value=scoped))
        result = runner.call_openai(
            client,
            "gpt-5",
            "question",
            30,
            max_output_tokens=123,
            max_tool_calls=2,
        )
        self.assertEqual(result["content"], "answer")
        kwargs = create.call_args.kwargs
        self.assertEqual(kwargs["max_output_tokens"], 123)
        self.assertEqual(kwargs["max_tool_calls"], 2)
        self.assertEqual(kwargs["include"], ["web_search_call.action.sources"])

    def test_openai_records_inline_citation_and_call_observability(self) -> None:
        annotation = SimpleNamespace(
            type="url_citation", url="https://owned.example/evidence", title="Evidence"
        )
        search_item = SimpleNamespace(
            type="web_search_call",
            action=SimpleNamespace(
                query="evidence query",
                sources=[SimpleNamespace(type="url", url="https://retrieved.example/page")],
            ),
            content=[],
        )
        message_item = SimpleNamespace(
            type="message", content=[SimpleNamespace(annotations=[annotation])]
        )
        resp = SimpleNamespace(
            output=[search_item, message_item],
            output_text="answer",
            model="gpt-5.4-mini",
            usage=SimpleNamespace(
                input_tokens=10,
                output_tokens=5,
                total_tokens=15,
                input_tokens_details=None,
                output_tokens_details=None,
            ),
        )
        scoped = SimpleNamespace(responses=SimpleNamespace(create=mock.Mock(return_value=resp)))
        client = SimpleNamespace(with_options=mock.Mock(return_value=scoped))

        result = runner.call_openai(client, "gpt-5.4-mini", "question", 30)

        self.assertEqual(result["fanout_queries"], ["evidence query"])
        self.assertEqual(result["fanout_observation_status"], "observed")
        self.assertEqual(result["retrieval_observation_status"], "observed")
        self.assertEqual(result["citation_observation_status"], "observed")
        stages = [row["stage"] for row in result["source_observations"]]
        self.assertIn("search_result", stages)
        self.assertIn("inline_citation", stages)
        retrieved = next(
            row for row in result["source_observations"] if row["stage"] == "search_result"
        )
        self.assertEqual(retrieved["url"], "https://retrieved.example/page")
        self.assertEqual(retrieved["provider_semantics"], "openai.web_search_call.action.sources")
        # search_result 는 legacy citations 로 승격되지 않는다 — 최종 인용만 담는다.
        self.assertEqual(result["citations"], [{
            "url": "https://owned.example/evidence", "title": "Evidence"
        }])

    def test_anthropic_web_search_uses_direct_caller_for_haiku_compatibility(self) -> None:
        create = mock.Mock(return_value=SimpleNamespace(
            content=[SimpleNamespace(type="text", text="answer", citations=[])],
            model="claude-haiku-4-5-20251001",
            usage=SimpleNamespace(input_tokens=10, output_tokens=5, cache_read_input_tokens=0),
        ))
        scoped = SimpleNamespace(messages=SimpleNamespace(create=create))
        client = SimpleNamespace(with_options=mock.Mock(return_value=scoped))

        result = runner.call_anthropic(client, "claude-haiku-4-5", "question", 30)

        self.assertEqual(result["content"], "answer")
        tool = create.call_args.kwargs["tools"][0]
        self.assertEqual(tool["type"], "web_search_20260318")
        self.assertEqual(tool["allowed_callers"], ["direct"])

    def test_anthropic_preserves_search_result_and_inline_citation_stages(self) -> None:
        shared_url = "https://owned.example/evidence"
        create = mock.Mock(return_value=SimpleNamespace(
            content=[
                SimpleNamespace(type="server_tool_use", input={"query": "evidence query"}),
                SimpleNamespace(
                    type="web_search_tool_result",
                    content=[{"type": "web_search_result", "url": shared_url, "title": "Result"}],
                ),
                SimpleNamespace(
                    type="text",
                    text="answer",
                    citations=[SimpleNamespace(url=shared_url, title="Citation")],
                ),
            ],
            model="claude-haiku-4-5",
            usage=SimpleNamespace(input_tokens=10, output_tokens=5, cache_read_input_tokens=0),
        ))
        scoped = SimpleNamespace(messages=SimpleNamespace(create=create))
        client = SimpleNamespace(with_options=mock.Mock(return_value=scoped))

        result = runner.call_anthropic(client, "claude-haiku-4-5", "question", 30)

        self.assertEqual(result["fanout_queries"], ["evidence query"])
        self.assertEqual(result["retrieval_observation_status"], "observed")
        self.assertEqual(
            [item["stage"] for item in result["source_observations"]],
            ["search_result", "inline_citation"],
        )
        # Legacy consumers still receive one URL even when two stages observed it.
        self.assertEqual(len(result["citations"]), 1)

    def test_anthropic_search_result_is_not_promoted_to_final_citation(self) -> None:
        create = mock.Mock(return_value=SimpleNamespace(
            content=[
                SimpleNamespace(type="server_tool_use", input={"query": "evidence query"}),
                SimpleNamespace(
                    type="web_search_tool_result",
                    content=[{
                        "type": "web_search_result",
                        "url": "https://owned.example/candidate",
                        "title": "Candidate",
                    }],
                ),
                SimpleNamespace(type="text", text="answer", citations=[]),
            ],
            model="claude-haiku-4-5",
            usage=SimpleNamespace(input_tokens=10, output_tokens=5, cache_read_input_tokens=0),
        ))
        scoped = SimpleNamespace(messages=SimpleNamespace(create=create))
        client = SimpleNamespace(with_options=mock.Mock(return_value=scoped))

        result = runner.call_anthropic(client, "claude-haiku-4-5", "question", 30)

        self.assertEqual(result["citations"], [])
        self.assertEqual(result["retrieval_observation_status"], "observed")
        self.assertEqual(result["citation_observation_status"], "observed")
        self.assertEqual(result["source_observations"][0]["stage"], "search_result")

    def test_anthropic_without_search_marks_retrieval_not_triggered(self) -> None:
        create = mock.Mock(return_value=SimpleNamespace(
            content=[SimpleNamespace(type="text", text="answer", citations=[])],
            model="claude-haiku-4-5",
            usage=SimpleNamespace(input_tokens=10, output_tokens=5, cache_read_input_tokens=0),
        ))
        scoped = SimpleNamespace(messages=SimpleNamespace(create=create))
        client = SimpleNamespace(with_options=mock.Mock(return_value=scoped))

        result = runner.call_anthropic(client, "claude-haiku-4-5", "question", 30)

        self.assertEqual(result["fanout_observation_status"], "not_triggered")
        self.assertEqual(result["retrieval_observation_status"], "not_triggered")

    def test_gemini_records_grounding_chunk_without_claiming_retrieval_visibility(self) -> None:
        gm = SimpleNamespace(
            web_search_queries=["evidence query"],
            grounding_chunks=[SimpleNamespace(web=SimpleNamespace(
                uri="https://owned.example/evidence", title="Evidence"
            ))],
        )
        response = SimpleNamespace(
            candidates=[SimpleNamespace(grounding_metadata=gm)],
            text="answer",
            usage_metadata=SimpleNamespace(
                prompt_token_count=10,
                candidates_token_count=5,
                total_token_count=15,
                cached_content_token_count=0,
            ),
        )
        client = SimpleNamespace(models=SimpleNamespace(
            generate_content=mock.Mock(return_value=response)
        ))

        result = runner.call_gemini(client, "gemini-2.5-flash-lite", "question", 30)

        self.assertEqual(result["fanout_observation_status"], "observed")
        self.assertEqual(result["retrieval_observation_status"], "provider_hidden")
        self.assertEqual(result["source_observations"][0]["stage"], "grounding_chunk")

    def test_gemini_without_grounding_marks_retrieval_not_triggered(self) -> None:
        response = SimpleNamespace(
            candidates=[SimpleNamespace(grounding_metadata=None)],
            text="answer",
            usage_metadata=SimpleNamespace(
                prompt_token_count=10,
                candidates_token_count=5,
                total_token_count=15,
                cached_content_token_count=0,
            ),
        )
        client = SimpleNamespace(models=SimpleNamespace(
            generate_content=mock.Mock(return_value=response)
        ))

        result = runner.call_gemini(client, "gemini-2.5-flash-lite", "question", 30)

        self.assertEqual(result["fanout_observation_status"], "not_triggered")
        self.assertEqual(result["retrieval_observation_status"], "not_triggered")

    def test_perplexity_splits_provider_reference_from_search_result(self) -> None:
        shared_url = "https://owned.example/evidence"
        response = SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content="answer"))],
            citations=[shared_url],
            search_results=[{"url": shared_url, "title": "Search result"}],
            model="sonar-pro",
            usage=SimpleNamespace(
                prompt_tokens=10,
                completion_tokens=5,
                total_tokens=15,
                prompt_tokens_details=None,
                completion_tokens_details=None,
            ),
        )
        scoped = SimpleNamespace(chat=SimpleNamespace(
            completions=SimpleNamespace(create=mock.Mock(return_value=response))
        ))
        client = SimpleNamespace(with_options=mock.Mock(return_value=scoped))

        result = runner.call_perplexity(client, "sonar-pro", "question", 30)

        self.assertEqual(result["fanout_queries"], [])
        self.assertEqual(result["fanout_observation_status"], "provider_hidden")
        self.assertEqual(result["retrieval_observation_status"], "observed")
        self.assertEqual(
            [item["stage"] for item in result["source_observations"]],
            ["provider_reference", "search_result"],
        )
        self.assertEqual(len(result["citations"]), 1)

    def test_perplexity_search_result_is_not_promoted_to_provider_reference(self) -> None:
        response = SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content="answer"))],
            citations=[],
            search_results=[{
                "url": "https://owned.example/candidate",
                "title": "Search result",
            }],
            model="sonar-pro",
            usage=SimpleNamespace(
                prompt_tokens=10,
                completion_tokens=5,
                total_tokens=15,
                prompt_tokens_details=None,
                completion_tokens_details=None,
            ),
        )
        scoped = SimpleNamespace(chat=SimpleNamespace(
            completions=SimpleNamespace(create=mock.Mock(return_value=response))
        ))
        client = SimpleNamespace(with_options=mock.Mock(return_value=scoped))

        result = runner.call_perplexity(client, "sonar-pro", "question", 30)

        self.assertEqual(result["citations"], [])
        self.assertEqual(result["retrieval_observation_status"], "observed")
        self.assertEqual(result["citation_observation_status"], "observed")
        self.assertEqual(result["source_observations"][0]["stage"], "search_result")

    def test_perplexity_missing_citation_surface_remains_provider_hidden(self) -> None:
        response = SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content="answer"))],
            search_results=[{"url": "https://example.com/result", "title": "Result"}],
            model="sonar-pro",
            usage=SimpleNamespace(
                prompt_tokens=10,
                completion_tokens=5,
                total_tokens=15,
                prompt_tokens_details=None,
                completion_tokens_details=None,
            ),
        )
        scoped = SimpleNamespace(chat=SimpleNamespace(
            completions=SimpleNamespace(create=mock.Mock(return_value=response))
        ))
        client = SimpleNamespace(with_options=mock.Mock(return_value=scoped))

        result = runner.call_perplexity(client, "sonar-pro", "question", 30)

        self.assertEqual(result["citation_observation_status"], "provider_hidden")
        self.assertEqual(result["citations"], [])

    def test_searchapi_original_query_is_not_recorded_as_fanout(self) -> None:
        response = mock.Mock()
        response.json.return_value = {
            "ai_overview": {
                "markdown": "answer",
                "reference_links": [{
                    "link": "https://owned.example/evidence", "title": "Evidence"
                }],
            }
        }
        with mock.patch("requests.get", return_value=response):
            result = runner.call_searchapi(object(), "google-ai-overview", "original question", 30)

        self.assertEqual(result["fanout_queries"], [])
        self.assertEqual(result["fanout_observation_status"], "provider_hidden")
        self.assertEqual(result["retrieval_observation_status"], "provider_hidden")
        self.assertEqual(result["source_observations"][0]["stage"], "provider_reference")
        self.assertEqual(result["api_product"], "searchapi_google_ai_overview")

    def test_timeout_after_dispatch_is_not_retried_and_commits_reservation(self) -> None:
        engine = "openai"
        model = str(runner._ENGINES_CFG[engine]["model"])
        prompt = {
            "prompt_id": "P1",
            "prompt_text": "question",
            "category_code": "NEUTRAL",
        }
        budget = runner.BudgetTracker(10.0)
        reservation = budget.try_reserve(engine, model, prompt["prompt_text"], 2048, 3)
        self.assertIsNotNone(reservation)
        calls = 0

        def ambiguous_adapter(*_args, **_kwargs):
            nonlocal calls
            calls += 1
            raise TimeoutError("response timed out after dispatch")

        circuit = threading.Event()
        with mock.patch.dict(runner.ADAPTERS, {engine: ambiguous_adapter}):
            row = runner.run_one_call(
                engine,
                {"client": object(), "model": model, "max_output_tokens": 2048},
                threading.Semaphore(1),
                prompt,
                1,
                "run-1",
                budget,
                threading.Event(),
                circuit,
                {},
                threading.Lock(),
                float(reservation),
            )

        self.assertEqual(calls, 1)
        self.assertEqual(row["status"], "ambiguous")
        self.assertTrue(row["error"]["billing_ambiguous"])
        self.assertAlmostEqual(row["cost_usd"], float(reservation), places=8)
        self.assertAlmostEqual(budget.spent, float(reservation), places=8)
        self.assertTrue(circuit.is_set())

    def test_searchapi_http_error_carries_status_without_api_key(self) -> None:
        response = mock.Mock(ok=False, status_code=429)
        response.json.return_value = {"error": "Too many requests"}
        with mock.patch.object(runner, "SEARCHAPI_API_KEY_VAL", "sk-secret-123"), \
                mock.patch("requests.get", return_value=response):
            with self.assertRaises(runner.SearchApiHTTPError) as caught:
                runner.call_searchapi(object(), "google-ai-overview", "q", 30)
        self.assertEqual(caught.exception.status_code, 429)
        self.assertNotIn("sk-secret-123", str(caught.exception))
        self.assertNotIn("api_key", str(caught.exception))

    def test_searchapi_429_classes(self) -> None:
        plain = runner.classify_call_error(runner.SearchApiHTTPError(429, "Too many requests"))
        self.assertEqual(plain[:3], (True, False, False))
        credit = runner.classify_call_error(runner.SearchApiHTTPError(429, "You have run out of credits"))
        self.assertEqual(credit, (False, True, False, "credit_exhausted"))
        key = runner.classify_call_error(runner.SearchApiHTTPError(401, "Invalid API key"))
        self.assertEqual(key[:3], (False, True, False))

    def _call(self, adapter, circuit, reason, streak):
        prompt = {"prompt_id": "P1", "prompt_text": "question", "category_code": "NEUTRAL"}
        with mock.patch.dict(runner.ADAPTERS, {"searchapi": adapter}), mock.patch.object(runner.time, "sleep"):
            return runner.run_one_call(
                "searchapi", {"client": None, "model": "google-ai-overview"}, threading.Semaphore(1),
                prompt, 1, "run-1", runner.BudgetTracker(0), threading.Event(), circuit, reason,
                threading.Lock(), 0.0, rate_limit_streak=streak,
            )

    def test_consecutive_429_calls_open_the_engine_circuit(self) -> None:
        attempts = 0

        def limited(*_args, **_kwargs):
            nonlocal attempts
            attempts += 1
            raise runner.SearchApiHTTPError(429, "Too many requests")

        circuit, reason, streak = threading.Event(), {}, {}
        for _ in range(runner.RATE_LIMIT_CIRCUIT_STREAK - 1):
            row = self._call(limited, circuit, reason, streak)
            self.assertEqual(row["status"], "error")
            self.assertFalse(circuit.is_set())
        self._call(limited, circuit, reason, streak)
        self.assertTrue(circuit.is_set())
        self.assertIn("429", reason["searchapi"])
        attempts_before = attempts
        skipped = self._call(limited, circuit, reason, streak)
        self.assertEqual(skipped["status"], "skipped_circuit")
        self.assertEqual(attempts, attempts_before, "회로가 열리면 더 부르지 않는다")

    def test_success_resets_429_streak(self) -> None:
        def limited(*_args, **_kwargs):
            raise runner.SearchApiHTTPError(429, "Too many requests")

        def ok(*_args, **_kwargs):
            return {"content": "answer", "search_calls": 1, "usage": {}}

        circuit, reason, streak = threading.Event(), {}, {}
        for adapter in (limited, limited, ok, limited, limited):
            self._call(adapter, circuit, reason, streak)
        self.assertFalse(circuit.is_set())

    def test_credit_429_opens_circuit_on_first_call_without_retry(self) -> None:
        calls = 0

        def broke(*_args, **_kwargs):
            nonlocal calls
            calls += 1
            raise runner.SearchApiHTTPError(429, "You have run out of credits")

        circuit = threading.Event()
        self._call(broke, circuit, {}, {})
        self.assertEqual(calls, 1)
        self.assertTrue(circuit.is_set())

    def test_non_finite_direct_cli_budget_fails_before_any_work(self) -> None:
        args = SimpleNamespace(max_calls=1, budget_usd=float("inf"))
        code, run_id, reason = runner._execute(args, {}, "/unused", "/unused")
        self.assertEqual((code, run_id, reason), (2, "", "invalid_execution_limit"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
