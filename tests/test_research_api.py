"""온보딩 조사를 Anthropic SDK 로 직접 호출. 가짜 클라이언트만 쓴다 — 네트워크·키 불필요."""
from __future__ import annotations

import contextlib
import json
import os
import re
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace as NS
from unittest import mock

from audit_pipeline import run as audit_run
from intake import research
from ops import budget_guard, worker
from tests.test_clinic_worker import FakeDb

UTC = timezone.utc


# ── 가짜 SDK ────────────────────────────────────────────────────────────


def good_payload(**overrides):
    def item(key, label, status="confirmed", sources=("https://a.example/x", "https://b.example/y")):
        return {"key": key, "label": label, "status": status, "value": ["값"],
                "sources": list(sources) if status == "confirmed" else [], "note": ""}

    payload = {
        "business_type": "hyperlocal",
        "business_type_reason": "지점 방문형",
        "items": [
            item("url", "진단 대상 URL"), item("platform", "운영/입점 플랫폼"),
            item("channels", "운영 중인 채널"), item("address", "정확한 주소", "not_found"),
            item("keywords", "핵심 검색어"),
        ],
        "differentiator_candidates": [],
        "notes": "",
        "competitors": [{"name": "경쟁의원", "url": "https://rival.example"}],
    }
    payload.update(overrides)
    return payload


def usage(inp=1000, out=500, searches=2):
    return NS(input_tokens=inp, output_tokens=out, cache_read_input_tokens=0,
              cache_creation_input_tokens=0, server_tool_use=NS(web_search_requests=searches))


def search_ok():
    return NS(type="web_search_tool_result", tool_use_id="s1",
              content=[NS(type="web_search_result", url="https://a.example", title="t")])


def search_error(code="unavailable"):
    # 서버툴 오류는 HTTP 200 안에서 content 가 오류 객체로 온다(목록이 아님).
    return NS(type="web_search_tool_result", tool_use_id="s1",
              content=NS(type="web_search_tool_result_error", error_code=code))


def message(payload=None, *, stop="end_turn", blocks=None, text=None, use=None):
    content = list(blocks if blocks is not None else [search_ok()])
    body = text if text is not None else "조사 마침\n" + json.dumps(payload if payload is not None else good_payload(), ensure_ascii=False)
    content.append(NS(type="text", text=body))
    return NS(stop_reason=stop, content=content, usage=use or usage())


class FakeClient:
    """client.beta.messages.stream(...) 만 흉내 낸다. 응답(또는 예외)을 순서대로 돌려준다."""

    def __init__(self, *responses):
        self.responses = list(responses)
        self.calls = []
        self.beta = NS(messages=NS(stream=self._stream))

    def _stream(self, **kwargs):
        self.calls.append(kwargs)
        item = self.responses.pop(0)

        @contextlib.contextmanager
        def ctx():
            if isinstance(item, BaseException):
                raise item
            yield NS(get_final_message=lambda: item)

        return ctx()


# ── call_research_api ──────────────────────────────────────────────────


class CallResearchApiTests(unittest.TestCase):
    def test_valid_response_returns_validated_payload_and_cost(self):
        client = FakeClient(message())
        payload, cost = research.call_research_api(client, "예시의원", "https://clinic.example", ["힌트"])
        self.assertEqual(payload["business_type"], "hyperlocal")
        self.assertEqual(payload["competitors"], [{"name": "경쟁의원", "url": "https://rival.example"}])
        self.assertEqual(sum(i["status"] == "confirmed" for i in payload["items"]), 4)
        # 1000 in * 2.0 + 500 out * 10.0 = $0.007 + 검색 2회 * $0.01
        self.assertAlmostEqual(cost, 0.007 + 0.02, places=6)

    def test_request_shape_uses_server_tools_and_fallback(self):
        client = FakeClient(message())
        research.call_research_api(client, "예시의원", "", [])
        call = client.calls[0]
        self.assertEqual(call["model"], research.RESEARCH_MODEL)
        tools = {t["type"]: t for t in call["tools"]}
        self.assertEqual(set(tools), {"web_search_20260209", "web_fetch_20260209"})
        self.assertEqual(tools["web_search_20260209"]["max_uses"], 15)
        self.assertEqual(tools["web_fetch_20260209"]["max_uses"], 15)
        self.assertEqual(call["betas"], ["server-side-fallback-2026-07-01"])
        self.assertEqual(call["extra_body"], {"fallbacks": "default"})
        # claude-sonnet-5-5 는 강제 tool_choice·비기본 temperature·thinking disabled 를 400 으로 거절한다.
        for forbidden in ("tool_choice", "temperature", "thinking", "top_p"):
            self.assertNotIn(forbidden, call)

    def test_prompt_treats_pages_as_untrusted(self):
        self.assertIn("신뢰하지 않는 데이터", research.SYSTEM_PROMPT)
        self.assertIn("지시문", research.SYSTEM_PROMPT)

    def test_pause_turn_is_continued_then_capped(self):
        paused = lambda: message(stop="pause_turn", text="")
        client = FakeClient(paused(), paused(), message())
        payload, _ = research.call_research_api(client, "예시의원", "", [])
        self.assertEqual(len(client.calls), 3)
        self.assertEqual(client.calls[1]["messages"][-1]["role"], "assistant")
        self.assertTrue(payload["items"])

        endless = FakeClient(*[paused() for _ in range(4)])
        with self.assertRaises(research.ResearchError) as ctx:
            research.call_research_api(endless, "예시의원", "", [])
        self.assertEqual(len(endless.calls), 4)  # 처음 1 + 이어받기 3
        self.assertGreater(ctx.exception.cost, 0)

    def test_refusal_and_truncation_are_errors(self):
        for stop in ("refusal", "max_tokens"):
            with self.assertRaises(research.ResearchError):
                research.call_research_api(FakeClient(message(stop=stop)), "예시의원", "", [])

    def test_unconfirmed_fact_cannot_be_confirmed(self):
        def with_sources(sources):
            items = good_payload()["items"]
            items[0] = {"key": "url", "label": "진단 대상 URL", "status": "confirmed",
                        "value": ["v"], "sources": sources, "note": ""}
            return message(good_payload(items=items))

        for sources in ([], ["https://a.example/1"],
                        ["https://a.example/1", "https://www.a.example/2"],  # 같은 사이트 둘은 독립이 아니다
                        ["javascript:alert(1)", "ftp://b.example/x"]):         # http(s) 아닌 출처는 버린다
            payload, _ = research.call_research_api(FakeClient(with_sources(sources)), "예시의원", "", [])
            first = payload["items"][0]
            self.assertEqual(first["status"], "not_found", sources)
            self.assertIn("독립 출처 2곳 미만", first["note"])
        payload, _ = research.call_research_api(
            FakeClient(with_sources(["https://a.example/1", "https://b.example/2"])), "예시의원", "", [])
        self.assertEqual(payload["items"][0]["status"], "confirmed")

    def test_web_search_error_block_is_not_treated_as_success(self):
        # 모든 서버툴이 오류인데 모델이 기억으로 confirmed 를 채워 온 경우 — 성공으로 받지 않는다.
        client = FakeClient(message(blocks=[search_error("max_uses_exceeded"), search_error()],
                                    use=usage(searches=0)))
        with self.assertRaises(research.ResearchError) as ctx:
            research.call_research_api(client, "예시의원", "", [])
        self.assertIn("한 건도 성공하지 못함", str(ctx.exception))
        self.assertGreater(ctx.exception.cost, 0)  # 쓴 토큰은 청구된다

        mixed = FakeClient(message(blocks=[search_error(), search_ok()]))
        payload, _ = research.call_research_api(mixed, "예시의원", "", [])  # 하나라도 성공하면 진행
        self.assertTrue(payload["items"])

    def test_output_is_clipped_and_filtered(self):
        items = good_payload()["items"] + [
            {"key": "evil", "label": "x", "status": "verified", "value": ["v"], "sources": [], "note": ""},
            {"key": "long", "label": "L" * 500, "status": "not_found", "value": ["V" * 5000],
             "sources": [], "note": "N" * 9000},
        ]
        competitors = [{"name": "c%d" % i, "url": "javascript:x"} for i in range(30)]
        payload, _ = research.call_research_api(
            FakeClient(message(good_payload(items=items, competitors=competitors,
                                            notes="n" * 9000))), "예시의원", "", [])
        keys = [i["key"] for i in payload["items"]]
        self.assertNotIn("evil", keys)  # 허용 안 된 status 는 버린다
        long_item = next(i for i in payload["items"] if i["key"] == "long")
        self.assertEqual(len(long_item["label"]), 120)
        self.assertEqual(len(long_item["value"][0]), 1000)
        self.assertEqual(len(long_item["note"]), 2000)
        self.assertEqual(len(payload["notes"]), 5000)
        self.assertEqual(len(payload["competitors"]), 10)
        self.assertTrue(all(c["url"] == "" for c in payload["competitors"]))

    def test_degenerate_or_unparseable_output_fails(self):
        with self.assertRaises(research.ResearchError):
            research.call_research_api(FakeClient(message(text="JSON 이 없는 답")), "예시의원", "", [])
        with self.assertRaises(research.ResearchError):
            research.call_research_api(
                FakeClient(message(good_payload(items=good_payload()["items"][:2]))), "예시의원", "", [])

    def test_sdk_error_carries_cost_so_far(self):
        client = FakeClient(message(stop="pause_turn", text=""), RuntimeError("boom"))
        with self.assertRaises(research.ResearchError) as ctx:
            research.call_research_api(client, "예시의원", "", [])
        self.assertGreater(ctx.exception.cost, 0)

    def test_no_subprocess_or_claude_cli_used(self):
        source = Path(research.__file__).read_text(encoding="utf-8")
        self.assertIsNone(re.search(r"^\s*(import|from)\s+subprocess", source, re.M))
        self.assertFalse(hasattr(research, "subprocess"))
        self.assertFalse(hasattr(research, "CLAUDE_BIN"))
        self.assertFalse(hasattr(research, "_claude_command"))
        with mock.patch("subprocess.run", side_effect=AssertionError("subprocess 호출 금지")), \
                mock.patch("subprocess.Popen", side_effect=AssertionError("subprocess 호출 금지")):
            research.call_research_api(FakeClient(message()), "예시의원", "", [])

    def test_missing_api_key_is_an_error(self):
        with mock.patch.dict(os.environ, {"ANTHROPIC_API_KEY": ""}):
            with self.assertRaises(research.ResearchError):
                research.make_client()


# ── 일꾼 핸들러 ─────────────────────────────────────────────────────────


def research_request(rid="q1", slug="demo_clinic", **extra):
    return {
        "id": rid, "brand_slug": slug, "kind": "start_research", "status": "pending",
        "payload": {"display_name": "예시의원", "website_url": "https://clinic.example/"},
        "attempts": 0, "claimed_at": None, "claimed_by": None, "retry_at": None, "result": None,
        "created_at": datetime.now(UTC).isoformat(), **extra,
    }


class StartResearchHandlerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        env = mock.patch.dict(os.environ, {"CLINIC_DATA_DIR": self.tmp.name})
        env.start()
        self.addCleanup(env.stop)
        patch_dir = mock.patch.object(research, "BRANDS_DIR", Path(self.tmp.name))
        patch_dir.start()
        self.addCleanup(patch_dir.stop)
        self.alert = mock.patch.object(worker.notify, "alert_operator", return_value=True).start()
        self.addCleanup(mock.patch.stopall)
        self.db = FakeDb(
            ops_requests=[research_request()],
            brand_onboarding=[{"brand_slug": "demo_clinic", "status": "created", "version": 1,
                               "research": {}, "research_error": None}],
            spend_ledger=[], ops_events=[],
        )

    def use_client(self, *responses):
        client = FakeClient(*responses)
        mock.patch.object(research, "make_client", return_value=client).start()
        return client

    def run_once(self):
        claimed = worker.claim_requests(self.db, "w1")
        self.assertEqual(len(claimed), 1)
        worker.process_request(self.db, "w1", claimed[0])
        return self.db.tables["ops_requests"][0]

    def onboarding(self):
        return self.db.tables["brand_onboarding"][0]

    def test_start_research_has_a_handler(self):
        self.assertIn("start_research", worker.HANDLERS)

    def test_valid_response_moves_to_awaiting_customer(self):
        self.use_client(message())
        req = self.run_once()
        self.assertEqual(req["status"], "done")
        row = self.onboarding()
        self.assertEqual(row["status"], "awaiting_customer")
        self.assertEqual(row["business_type"], "hyperlocal")
        self.assertEqual(row["research"]["competitors"][0]["name"], "경쟁의원")
        self.assertIsNone(row["research_error"])
        self.assertNotIn("browser_targets", row["research"])
        ledger = self.db.tables["spend_ledger"]
        self.assertEqual([r["stage"] for r in ledger], ["research"])
        self.assertAlmostEqual(ledger[0]["cost_usd"], 0.027, places=4)
        self.assertTrue(list((Path(self.tmp.name) / "demo_clinic" / "intake").glob("research_*.json")))

    def test_retries_twice_then_moves_to_awaiting_customer_with_empty_research(self):
        self.use_client(RuntimeError("down"), RuntimeError("down"), RuntimeError("down"))
        for expected_attempts in (1, 2):
            req = self.run_once()
            self.assertEqual((req["status"], req["attempts"]), ("pending", expected_attempts))
            self.assertEqual(self.onboarding()["status"], "researching")  # 아직 research_failed 로 멈추지 않는다
            req["retry_at"] = None
        req = self.run_once()
        self.assertEqual(req["status"], "done")
        row = self.onboarding()
        self.assertEqual(row["status"], "awaiting_customer")
        self.assertNotEqual(row["status"], "research_failed")
        self.assertEqual(row["research"], {})
        self.assertTrue(row["research_error"].startswith("자동 조사 실패"))
        self.alert.assert_called_once()

    def test_cost_cap_stops_without_retry_and_opens_customer_check(self):
        expensive = usage(inp=2_600_000, out=1000, searches=5)  # 한 턴에 상한 $5 이상
        client = self.use_client(message(stop="pause_turn", text="", use=expensive), message())
        req = self.run_once()
        self.assertEqual(len(client.calls), 1, "상한에 닿으면 이어받지 않는다")
        self.assertEqual(req["status"], "done", "같은 돈을 다시 쓰는 재시도는 하지 않는다")
        row = self.onboarding()
        self.assertEqual(row["status"], "awaiting_customer")
        self.assertIn("비용 상한", row["research_error"])
        self.assertGreaterEqual(self.db.tables["spend_ledger"][0]["cost_usd"], research.RESEARCH_COST_CAP_USD)

    def test_research_reservation_matches_measured_cost(self):
        # 시범 실측 $2.01·$3.98. 예약액이 실측보다 작으면 하루 승인 전 상한이 지출을 과소평가한다.
        self.assertGreaterEqual(worker.RESEARCH_ESTIMATE_USD, 3.98)
        self.assertEqual(worker.RESEARCH_ESTIMATE_USD, research.RESEARCH_COST_CAP_USD)

    def test_failed_attempt_still_records_spend(self):
        self.use_client(message(stop="refusal"))
        self.run_once()
        self.assertEqual(len(self.db.tables["spend_ledger"]), 1)
        self.assertGreater(self.db.tables["spend_ledger"][0]["cost_usd"], 0)

    def test_budget_block_defers_without_consuming_attempt_and_alerts_once(self):
        self.db.tables["spend_ledger"] = [{
            "brand_slug": "demo_clinic", "stage": "geo", "cost_usd": 19.5,
            "created_at": datetime.now(UTC).isoformat()}]
        client = self.use_client(message())
        req = self.run_once()
        self.assertEqual((req["status"], req["attempts"]), ("pending", 0))
        self.assertIsNotNone(req["retry_at"])
        self.assertIn("deferred", req["result"])
        self.assertEqual(client.calls, [])  # 돈을 쓰지 않았다
        self.assertEqual(self.onboarding()["status"], "created")
        self.alert.assert_called_once()

        req["retry_at"] = None
        self.run_once()  # 다시 막혀도 알림은 한 번만
        self.alert.assert_called_once()
        self.assertEqual(self.db.tables["ops_requests"][0]["attempts"], 0)

    def test_held_brand_lock_defers_without_spending(self):
        client = self.use_client(message())
        brand_dir = Path(self.tmp.name) / "demo_clinic"
        brand_dir.mkdir(parents=True)
        with audit_run._brand_lock(str(brand_dir)) as acquired:
            self.assertTrue(acquired)
            req = self.run_once()
        self.assertEqual((req["status"], req["attempts"]), ("pending", 0))
        self.assertEqual(client.calls, [])
        self.assertEqual(self.db.tables["spend_ledger"], [])

    def test_already_researched_brand_is_not_charged_again(self):
        self.onboarding()["status"] = "awaiting_customer"
        client = self.use_client(message())
        req = self.run_once()
        self.assertEqual(req["status"], "done")
        self.assertEqual(client.calls, [])
        self.assertEqual(self.db.tables["spend_ledger"], [])

    def test_budget_check_uses_cost_cap_estimate_and_brand_lock_is_taken(self):
        self.use_client(message())
        with mock.patch.object(budget_guard, "can_start", wraps=budget_guard.can_start) as can_start:
            self.run_once()
        self.assertEqual(can_start.call_args.args[1:3], ("demo_clinic", research.RESEARCH_COST_CAP_USD))

    def _lose_races(self, times):
        """brand_onboarding 의 awaiting_customer 전환 PATCH 를 times 번 경합으로 잃게 한다."""
        real, left = self.db.patch, {"n": times}

        def patch(table, params, data):
            if table == "brand_onboarding" and data.get("status") == "awaiting_customer" and left["n"] > 0:
                left["n"] -= 1
                return []
            return real(table, params, data)

        self.db.patch = patch

    def test_version_race_on_success_move_is_retried(self):
        self.use_client(message())
        self._lose_races(2)
        req = self.run_once()
        self.assertEqual(req["status"], "done")
        self.assertEqual(self.onboarding()["status"], "awaiting_customer")
        self.assertEqual(req["result"]["outcome"], "moved")

    def test_persistent_version_race_raises_into_retry_and_second_try_does_not_recharge(self):
        client = self.use_client(message())
        self._lose_races(4)
        req = self.run_once()
        self.assertEqual((req["status"], req["attempts"]), ("pending", 1))
        self.assertEqual(self.onboarding()["status"], "researching")
        self.assertEqual(len(client.calls), 1)
        req["retry_at"] = None
        self.db.patch = FakeDb.patch.__get__(self.db)  # 경합 해소
        req = self.run_once()
        self.assertEqual(req["status"], "done")
        self.assertEqual(self.onboarding()["status"], "awaiting_customer")
        self.assertEqual(len(client.calls), 1)  # API 재호출 없음
        self.assertEqual(len(self.db.tables["spend_ledger"]), 1)  # 재과금 없음

    def test_customer_already_moved_on_is_not_overwritten(self):
        client = self.use_client(message())
        real = client._stream

        def stream(**kw):
            self.onboarding().update(status="submitted", research={"x": 1})
            return real(**kw)

        client.beta = NS(messages=NS(stream=stream))
        req = self.run_once()
        self.assertEqual(req["status"], "done")
        self.assertEqual(req["result"]["outcome"], "moved_on")
        self.assertEqual(self.onboarding()["status"], "submitted")
        self.assertEqual(self.onboarding()["research"], {"x": 1})

    def test_failure_after_spend_reuses_saved_research(self):
        client = self.use_client(message())
        with mock.patch.object(worker, "_move_with_retry", side_effect=RuntimeError("db down")):
            req = self.run_once()
        self.assertEqual(req["status"], "pending")
        self.assertEqual(len(self.db.tables["spend_ledger"]), 1)
        req["retry_at"] = None
        req = self.run_once()
        self.assertEqual(req["status"], "done")
        self.assertEqual(len(client.calls), 1)
        self.assertEqual(len(self.db.tables["spend_ledger"]), 1)
        self.assertEqual(self.onboarding()["status"], "awaiting_customer")

    def test_artifact_write_failure_still_records_spend_and_moves(self):
        self.use_client(message())
        with mock.patch.object(research, "write_artifacts", side_effect=OSError("disk")):
            req = self.run_once()
        self.assertEqual(req["status"], "done")
        self.assertEqual(len(self.db.tables["spend_ledger"]), 1)

    def test_lock_deferral_does_not_suppress_budget_alert(self):
        self.use_client(message())
        brand_dir = Path(self.tmp.name) / "demo_clinic"
        brand_dir.mkdir(parents=True)
        with audit_run._brand_lock(str(brand_dir)):
            req = self.run_once()
        self.assertEqual(req["result"]["deferred_kind"], "lock")
        self.alert.assert_not_called()
        req["retry_at"] = None
        self.db.tables["spend_ledger"] = [{
            "brand_slug": "demo_clinic", "stage": "geo", "cost_usd": 19.5,
            "created_at": datetime.now(UTC).isoformat()}]
        req = self.run_once()
        self.assertEqual(req["result"]["deferred_kind"], "budget")
        self.alert.assert_called_once()

    def test_missing_name_is_terminal(self):
        self.db.tables["ops_requests"][0]["payload"] = {"website_url": "https://x.example"}
        req = self.run_once()
        self.assertEqual(req["status"], "failed")


if __name__ == "__main__":
    unittest.main()

    def test_research_defers_at_the_unapproved_share_and_alerts_once_a_day(self):
        now = datetime.now(UTC).isoformat()
        self.db.tables["spend_ledger"] = [{"brand_slug": "c_x", "stage": "research", "cost_usd": 9.5, "created_at": now}]
        self.db.tables["ops_requests"].append(research_request("q2", "other_clinic"))
        self.db.tables["brand_onboarding"].append(
            {"brand_slug": "other_clinic", "status": "created", "version": 1, "research": {}, "research_error": None})
        self.use_client(message())
        with mock.patch.dict(os.environ, {"DAILY_TOTAL_CAP_USD": "25"}):
            os.environ.pop("DAILY_UNAPPROVED_CAP_USD", None)
            for req in worker.claim_requests(self.db, "w1"):
                worker.process_request(self.db, "w1", req)
        rows = self.db.tables["ops_requests"]
        self.assertEqual([r["status"] for r in rows], ["pending", "pending"])
        self.assertEqual([r["attempts"] for r in rows], [0, 0])
        self.assertEqual({r["result"]["deferred_kind"] for r in rows}, {"budget"})
        self.assertEqual(self.alert.call_count, 1, "병원마다가 아니라 하루 한 번 알린다")
        self.assertEqual(len(self.db.tables["spend_ledger"]), 1, "돈을 쓰지 않았다")

    def test_only_one_research_runs_at_a_time(self):
        """검사부터 원장 기록까지 한 번에 하나다. 동시 조사가 상한을 함께 넘거나 일꾼 칸을 다 차지하지 못한다."""
        self.use_client(message())
        self.assertTrue(worker._research_slot.acquire(blocking=False))
        try:
            req = self.run_once()
        finally:
            worker._research_slot.release()
        self.assertEqual((req["status"], req["attempts"]), ("pending", 0))
        self.assertEqual(req["result"]["deferred_kind"], "concurrency")
        self.assertEqual(self.onboarding()["status"], "created")
        req["retry_at"] = None
        self.assertEqual(self.run_once()["status"], "done", "자리가 나면 처리한다")


class UnapprovedBudgetTests(unittest.TestCase):
    """질문 승인 전(조사·질문 생성) 몫의 하루 예약. 승인한 병원의 측정 몫을 지킨다."""

    NOW = datetime(2026, 11, 5, 3, 0, tzinfo=UTC)

    @staticmethod
    def row(stage, cost, slug="c_x", at=None):
        return {"brand_slug": slug, "stage": stage, "cost_usd": cost,
                "created_at": (at or datetime(2026, 11, 5, 2, 0, tzinfo=UTC)).isoformat()}

    def setUp(self):
        env = mock.patch.dict(os.environ, {"DAILY_TOTAL_CAP_USD": "25"}, clear=False)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop("DAILY_UNAPPROVED_CAP_USD", None)

    def test_blocks_research_and_generation_at_the_unapproved_share(self):
        db = FakeDb(spend_ledger=[self.row("research", 5.0), self.row("generate", 3.5)])
        self.assertEqual(budget_guard.can_start_unapproved(db, "c_new", 1.5, self.NOW), (True, ""))
        allowed, reason = budget_guard.can_start_unapproved(db, "c_new", 2.0, self.NOW)
        self.assertFalse(allowed)
        self.assertIn("승인 전", reason)

    def test_a_flood_cannot_touch_the_approved_share(self):
        """승인 전 몫이 꽉 차도 측정은 그대로 시작한다."""
        db = FakeDb(spend_ledger=[self.row("research", 10.0)])
        self.assertFalse(budget_guard.can_start_unapproved(db, "c_new", 0.5, self.NOW)[0])
        self.assertEqual(budget_guard.can_start(db, "c_paid", 8.0, self.NOW), (True, ""))

    def test_other_stages_do_not_count_against_the_unapproved_share(self):
        db = FakeDb(spend_ledger=[self.row("geo", 9.5), self.row("content", 5.0)])
        self.assertEqual(budget_guard.can_start_unapproved(db, "c_new", 2.0, self.NOW), (True, ""))

    def test_env_value_and_kst_day(self):
        with mock.patch.dict(os.environ, {"DAILY_UNAPPROVED_CAP_USD": "1"}):
            db = FakeDb(spend_ledger=[])
            self.assertFalse(budget_guard.can_start_unapproved(db, "c_new", 2.0, self.NOW)[0])
        with mock.patch.dict(os.environ, {"DAILY_UNAPPROVED_CAP_USD": "abc"}):
            self.assertEqual(budget_guard._unapproved_cap(), 10.0)
        # 어제(KST) 지출은 세지 않는다: 11/5 00:00 KST = 11/4 15:00 UTC
        db = FakeDb(spend_ledger=[self.row("research", 10.0, at=datetime(2026, 11, 4, 14, 59, tzinfo=UTC))])
        self.assertEqual(budget_guard.can_start_unapproved(db, "c_new", 2.0, self.NOW), (True, ""))

    def test_the_daily_total_still_applies(self):
        db = FakeDb(spend_ledger=[self.row("geo", 24.5)])
        self.assertFalse(budget_guard.can_start_unapproved(db, "c_new", 2.0, self.NOW)[0])

    def test_unreadable_ledger_blocks(self):
        db = FakeDb(spend_ledger=[])
        db.fail.add("select:spend_ledger")
        self.assertFalse(budget_guard.can_start_unapproved(db, "c_new", 0.1, self.NOW)[0])


class ResearchFallbackTests(unittest.TestCase):
    """조사 요청이 어떤 경로로 끝나든 고객이 '조사 중'에 갇히지 않는다. 다음 단계로 간 고객은 건드리지 않는다."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        env = mock.patch.dict(os.environ, {"CLINIC_DATA_DIR": self.tmp.name})
        env.start()
        self.addCleanup(env.stop)
        patch_dir = mock.patch.object(research, "BRANDS_DIR", Path(self.tmp.name))
        patch_dir.start()
        self.addCleanup(patch_dir.stop)
        self.alert = mock.patch.object(worker.notify, "alert_operator", return_value=True).start()
        self.addCleanup(mock.patch.stopall)

    def db(self, status="researching", attempts=3, **request):
        return FakeDb(
            ops_requests=[research_request(attempts=attempts, status="running", claimed_by="w1", **request)],
            brand_onboarding=[{"brand_slug": "demo_clinic", "status": status, "version": 5,
                               "research": {}, "research_error": None}],
            spend_ledger=[], ops_events=[],
        )

    def process(self, db):
        req = db.tables["ops_requests"][0]
        worker.process_request(db, "w1", dict(req))
        return req, db.tables["brand_onboarding"][0]

    def test_worker_killed_on_the_last_attempt_opens_the_form(self):
        db = self.db(attempts=worker.MAX_ATTEMPTS + 1)
        req, row = self.process(db)
        self.assertEqual(req["status"], "failed")
        self.assertEqual(req["result"], {"error": "attempts_exhausted"})
        self.assertEqual(row["status"], "awaiting_customer")
        self.assertEqual(row["research"], {})
        self.assertIn("자동 조사 실패", row["research_error"])
        self.alert.assert_called_once()

    def test_a_non_research_exception_on_the_last_attempt_opens_the_form(self):
        db = self.db(attempts=worker.MAX_ATTEMPTS)
        with mock.patch.object(budget_guard, "can_start_unapproved", side_effect=RuntimeError("boom")):
            req, row = self.process(db)
        self.assertEqual(req["status"], "failed")
        self.assertEqual(row["status"], "awaiting_customer")
        self.assertIn("boom", row["research_error"])
        self.alert.assert_called_once()

    def test_an_earlier_attempt_failure_still_retries(self):
        db = self.db(attempts=1)
        with mock.patch.object(budget_guard, "can_start_unapproved", side_effect=RuntimeError("boom")):
            req, row = self.process(db)
        self.assertEqual(req["status"], "pending")
        self.assertEqual(row["status"], "researching")
        self.alert.assert_not_called()

    def test_terminal_failure_opens_the_form(self):
        db = self.db(attempts=1, payload={"display_name": "", "website_url": ""})
        req, row = self.process(db)
        self.assertEqual(req["status"], "failed")
        self.assertEqual(row["status"], "awaiting_customer")

    def test_a_customer_who_moved_on_is_never_overwritten(self):
        for status in ("awaiting_customer", "submitted", "generating", "live"):
            db = self.db(status=status, attempts=worker.MAX_ATTEMPTS + 1)
            answers = {"strengths_text": "고객이 쓴 답"}
            db.tables["brand_onboarding"][0].update(research={"keep": 1}, customer_answers=answers)
            req, row = self.process(db)
            self.assertEqual(req["status"], "failed")
            self.assertEqual(row["status"], status)
            self.assertEqual(row["research"], {"keep": 1})
            self.assertEqual(row["customer_answers"], answers)
            self.assertIsNone(row["research_error"])
            self.assertEqual(row["version"], 5)
        self.alert.assert_not_called()

    def test_research_already_paid_for_is_used_instead_of_an_empty_form(self):
        db = self.db(attempts=worker.MAX_ATTEMPTS + 1)
        with mock.patch.object(worker, "_reusable_research", return_value={"business_type": "hyperlocal", "items": [], "browser_targets": ["x"]}):
            req, row = self.process(db)
        self.assertEqual(row["status"], "awaiting_customer")
        self.assertEqual(row["business_type"], "hyperlocal")
        self.assertNotIn("browser_targets", row["research"])
        self.assertIsNone(row["research_error"])
        self.alert.assert_not_called()

    def test_a_broken_fallback_still_finishes_the_request_and_tells_the_operator(self):
        db = self.db(attempts=worker.MAX_ATTEMPTS + 1)
        db.fail.add("patch:brand_onboarding")
        req, row = self.process(db)
        self.assertEqual(req["status"], "failed")
        self.assertEqual(row["status"], "researching")
        self.alert.assert_called_once()

    def test_other_kinds_are_untouched(self):
        db = self.db(attempts=worker.MAX_ATTEMPTS + 1)
        db.tables["ops_requests"][0]["kind"] = "generate_content"
        _, row = self.process(db)
        self.assertEqual(row["status"], "researching")
