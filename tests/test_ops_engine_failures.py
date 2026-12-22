"""첫 시범 QA A1·A2·C15·C16·C17: 엔진 크레딧 사전 점검, 엔진 실패 시 발행 금지·보류·알림, 운영자 선택지.

유료 단계(_run_geo)·발행(07)·알림·searchapi 계정 API 는 모두 대역이다.
"""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from audit_pipeline import run as audit_run
from ops import engine_preflight, tick, worker
from tests.test_clinic_worker import FakeDb

SLUG = "c_engine01"
RUN = "20261107-184100-000000-c_engine01"
ALL = ["openai", "gemini", "searchapi"]


def _prompts(brand_dir: Path) -> None:
    rows = "".join(f"N-{i},질문 문장 {i}\n" for i in range(tick.EXPECTED_PROMPT_COUNT))
    (brand_dir / "prompts.csv").write_text("prompt_id,prompt_text\n" + rows, encoding="utf-8")


def write_manifest(brand_dir: Path, run_id: str, *, usable: dict, reasons=None, status=None) -> None:
    run_dir = brand_dir / "results" / "runs" / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    reasons = reasons or {}
    manifest = {
        "run_id": run_id,
        "status": status or ("complete" if all(usable.values()) else "unusable"),
        "engines": {e: {"circuit_break_reason": reasons.get(e), "status_counts": {}} for e in usable},
        "coverage": {e: {"usable": ok} for e, ok in usable.items()},
    }
    (run_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")


def me_response(remaining=None, status=200):
    resp = mock.Mock(ok=200 <= status < 300, status_code=status)
    resp.json.return_value = {"account": {"remaining_credits": remaining}} if remaining is not None else {}
    return resp


class EngineFlowBase(unittest.TestCase):
    status = "audit_ready"
    published = ""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.brands = Path(tmp.name)
        self.brand_dir = self.brands / SLUG
        self.brand_dir.mkdir()
        _prompts(self.brand_dir)
        (self.brand_dir / "brand_config.json").write_text("{}", encoding="utf-8")
        onboarding = {"brand_slug": SLUG, "status": self.status, "version": 3, "display_name": "예시의원"}
        ops_row = {"brand_slug": SLUG, "max_cost_usd": 8, "max_calls": 180, "engines": ",".join(ALL),
                   "last_published_run_id": self.published or None, "cycle_enabled": True}
        self.db = FakeDb(brand_onboarding=[onboarding], brand_ops=[ops_row], brands=[], ops_events=[],
                         ops_requests=[], spend_ledger=[])
        self.view = tick.BrandView(slug=SLUG, onboarding=dict(onboarding), brand=None, ops=dict(ops_row))
        self.geo_calls = []
        self.geo_outcomes = []
        self.me = mock.Mock(return_value=me_response(1000))
        self.alerts = []
        patches = [
            mock.patch.object(tick, "BRANDS_DIR", str(self.brands)),
            mock.patch.object(tick, "export_caches", return_value=(True, "")),
            mock.patch.object(tick.site_cycle, "maybe_run_site_audit", return_value=None),
            mock.patch.object(audit_run, "_resolve_effective_config_snapshot", return_value=None),
            mock.patch.object(audit_run, "_run_geo", side_effect=self._fake_geo),
            mock.patch.object(tick, "publish_run", return_value=(True, "")),
            mock.patch.object(tick, "evaluate_gate", return_value=tick.gate.GateResult(True, [])),
            mock.patch.object(tick, "mail_results_ready"),
            mock.patch.object(tick.notify, "alert_operator", side_effect=lambda s, b: self.alerts.append((s, b)) or True),
            mock.patch.object(engine_preflight, "_http_get", self.me),
            mock.patch.dict(os.environ, {"SEARCHAPI_API_KEY": "sk-test-searchapi"}),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def _fake_geo(self, brand_dir, slug, cfg_path, geo_cfg, *, force=False, config_snapshot=None):
        self.geo_calls.append({**geo_cfg, "force": force})
        run_id = geo_cfg.get("resume") or RUN
        usable, reasons, ok = self.geo_outcomes.pop(0)
        write_manifest(self.brand_dir, run_id, usable={e: usable[e] for e in tick.engine_list(geo_cfg["engines"])
                                                       if e in usable}, reasons=reasons)
        # 진짜 오케스트레이터처럼 03 체크포인트를 남긴다(실패면 다음 실행이 같은 run 을 잇는다).
        audit_run._write_state(brand_dir, {"stages": {"geo.03": {
            "status": "success" if ok else "failed", "run_id": run_id, "input_hash": geo_cfg["engines"]}}})
        return {"ok": ok, "run_id": run_id, "cost": 0.5, "error": "" if ok else "geo.03: coverage_or_primary_unusable"}

    def tick(self, times=1):
        for _ in range(times):
            tick.tick_brand(tick.Ops(self.db), self.view)

    def request(self, kind, payload):
        req = {"id": f"req-{len(self.db.tables['ops_requests'])}", "brand_slug": SLUG, "kind": kind,
               "payload": payload, "status": "pending"}
        self.db.tables["ops_requests"].append(dict(req))
        tick.handle_request(tick.Ops(self.db), self.view, req)
        return next(r for r in self.db.tables["ops_requests"] if r["id"] == req["id"])

    def events(self, prefix):
        return [e for e in self.db.tables["ops_events"] if str(e["kind"]).startswith(prefix)]


class CreditPreflightTests(EngineFlowBase):
    def test_low_credit_blocks_before_any_paid_call_and_alerts_once(self):
        self.me.return_value = me_response(10)  # 60콜 × 2 = 120 필요
        self.tick(times=4)
        self.assertEqual(self.geo_calls, [])
        self.assertEqual(self.view.ops["next_action"], tick.CREDIT_BLOCKED)
        self.assertIn("남은 크레딧 10", self.view.ops["next_action_note"])
        self.assertEqual(len(self.alerts), 1)
        self.assertEqual(self.me.call_count, 1, "막힌 동안 한 시간에 한 번만 다시 본다")
        self.assertNotIn("sk-test-searchapi", json.dumps(self.db.tables["ops_events"], ensure_ascii=False))
        self.assertEqual(int(self.view.ops.get("consecutive_failures") or 0), 0, "실패로 세지 않는다")
        self.assertEqual(self.db.tables.get("spend_ledger"), [])

    def test_operator_measure_now_rechecks_immediately_and_runs_after_topup(self):
        self.me.return_value = me_response(10)
        self.tick()
        self.me.return_value = me_response(500)
        self.geo_outcomes.append(({e: True for e in ALL}, {}, True))
        self.request("run_audit", {"mode": "fresh"})
        self.assertEqual(len(self.geo_calls), 1)
        self.assertEqual(self.me.call_count, 2)

    def test_rejected_key_blocks_as_key_problem(self):
        self.me.return_value = me_response(status=401)
        self.tick()
        self.assertEqual(self.geo_calls, [])
        self.assertIn("키", self.view.ops["next_action_note"])

    def test_unreadable_credit_does_not_block(self):
        self.me.side_effect = OSError("https://www.searchapi.io/api/v1/me?api_key=sk-test-searchapi")
        self.geo_outcomes.append(({e: True for e in ALL}, {}, True))
        self.tick()
        self.assertEqual(len(self.geo_calls), 1)

    def test_no_searchapi_engine_skips_the_check(self):
        self.view.ops["engines"] = "openai,gemini"
        self.geo_outcomes.append(({"openai": True, "gemini": True}, {}, True))
        self.tick()
        self.me.assert_not_called()
        self.assertEqual(len(self.geo_calls), 1)


class EngineFailureHoldTests(EngineFlowBase):
    CREDIT = {"searchapi": "credit_exhausted: searchapi HTTP 429: You have run out of credits"}
    RATE = {"searchapi": "rate_limited: 429 연속 3회 — 크레딧·호출 한도 확인"}

    def _failed_searchapi(self, reasons):
        self.geo_outcomes.append(({"openai": True, "gemini": True, "searchapi": False}, reasons, False))

    def test_credit_failure_holds_without_publishing_or_retrying(self):
        self._failed_searchapi(self.CREDIT)
        self.tick(times=3)
        self.assertEqual(len(self.geo_calls), 1, "보류 뒤에는 다시 재지 않는다")
        self.assertEqual(self.view.status, "held")
        reason = self.view.ops["held_reason"]
        self.assertTrue(reason.startswith(tick.ENGINE_FAILED_PREFIX), reason)
        self.assertIn("searchapi(크레딧 부족)", reason)
        self.assertIn("성공 엔진: openai, gemini", reason)
        tick.publish_run.assert_not_called()
        self.assertEqual(len(self.alerts), 1)
        self.assertIn("실패 엔진만 재개", self.alerts[0][1])
        self.assertEqual(len(self.events(tick.ENGINE_HELD_EVENT)), 1)

    def test_rate_limit_is_retried_after_alert_then_held_on_third_failure(self):
        self.me.return_value = me_response(None)  # 크레딧을 확인 못 하면 429 로 남는다
        for _ in range(3):
            self._failed_searchapi(self.RATE)
        self.tick()
        self.assertNotEqual(self.view.status, "held")
        self.assertEqual(int(self.view.ops["consecutive_failures"]), 1)
        self.assertEqual(len(self.alerts), 1, "자동 재시도할 실패도 바로 알린다")
        self.assertIn("호출 한도 429", self.alerts[0][1])
        for _ in range(2):
            self.view.ops["last_failure_at"] = "2026-01-01T00:00:00+00:00"  # 재시도 대기 끝
            self.tick()
        self.assertEqual(len(self.geo_calls), 3)
        self.assertEqual({c.get("resume") for c in self.geo_calls[1:]}, {RUN}, "재시도는 같은 run 을 잇는다")
        self.assertEqual(self.view.status, "held")
        self.assertFalse(self.view.ops.get("blocked_reason"), "막힘이 아니라 보류 — 선택지를 준다")
        self.assertEqual(len(self.alerts), 2)

    def test_rate_limit_with_empty_credit_is_reclassified_and_held(self):
        self._failed_searchapi(self.RATE)
        self.me.side_effect = [me_response(1000), me_response(0)]  # 시작 전 점검은 통과, 실패 뒤 확인은 0
        self.tick()
        self.assertEqual(self.view.status, "held")
        self.assertIn("크레딧 부족", self.view.ops["held_reason"])

    def test_engine_silently_missing_from_successful_run_is_held(self):
        self.geo_outcomes.append(({"openai": True, "gemini": True}, {}, True))  # searchapi 가 run 에 없다
        self.tick()
        tick.publish_run.assert_not_called()
        self.assertEqual(self.view.status, "held")
        self.assertIn("searchapi(키 오류·누락)", self.view.ops["held_reason"])

    def _held(self):
        self._failed_searchapi(self.CREDIT)
        self.tick()
        self.assertEqual(self.view.status, "held")

    def test_publish_partial_resumes_same_run_with_successful_engines_and_marks_it(self):
        self._held()
        self.me.reset_mock()
        self.geo_outcomes.append(({"openai": True, "gemini": True}, {}, True))
        req = self.request("run_audit", {"mode": tick.PUBLISH_PARTIAL_MODE})
        self.assertEqual(req["status"], "done", req.get("result"))
        call = self.geo_calls[-1]
        self.assertEqual(call["resume"], RUN)
        self.assertEqual(call["engines"], "openai,gemini")
        self.me.assert_not_called()
        args = tick.publish_run.call_args.args
        self.assertEqual(args[1], RUN)
        self.assertIn("일부 엔진", args[2])
        self.assertIn("searchapi", args[2])
        self.assertEqual(self.view.status, "live")
        self.assertIsNone(self.view.ops.get("held_reason"))
        self.assertEqual(len(self.events(tick.PARTIAL_PUBLISH_EVENT)), 1)
        self.assertEqual(self.view.ops["engines"], ",".join(ALL), "엔진 목록은 이번 달만 바뀐다")

    def test_resume_failed_engines_reuses_run_and_rechecks_credit(self):
        self._held()
        self.me.reset_mock()
        self.me.return_value = me_response(500)
        self.geo_outcomes.append(({e: True for e in ALL}, {}, True))
        req = self.request("run_audit", {"mode": tick.RESUME_FAILED_MODE})
        self.assertEqual(req["status"], "done", req.get("result"))
        self.assertEqual(self.geo_calls[-1]["resume"], RUN)
        self.assertEqual(self.geo_calls[-1]["engines"], ",".join(ALL))
        self.assertEqual(self.me.call_count, 1)
        self.assertEqual(tick.publish_run.call_args.args[1], RUN)
        self.assertNotIn("일부 엔진", tick.publish_run.call_args.args[2])

    def test_resume_while_still_out_of_credit_does_not_call_engines(self):
        self._held()
        self.me.return_value = me_response(3)
        req = self.request("run_audit", {"mode": tick.RESUME_FAILED_MODE})
        self.assertEqual(req["status"], "failed")
        self.assertEqual(len(self.geo_calls), 1)
        self.assertEqual(self.view.ops["next_action"], tick.CREDIT_BLOCKED)

    def test_engine_hold_modes_refused_for_gate_hold(self):
        self.view.onboarding["status"] = "held"
        self.view.ops.update({"held_reason": "openai 실패율 50%", "last_audit_run_id": RUN})
        req = self.request("run_audit", {"mode": tick.PUBLISH_PARTIAL_MODE})
        self.assertEqual(req["status"], "failed")
        self.assertEqual(req["result"], {"error": "not_engine_hold"})
        self.assertEqual(self.geo_calls, [])

    def test_ordinary_run_audit_still_refused_while_held(self):
        self._held()
        req = self.request("run_audit", {"mode": "fresh"})
        self.assertEqual(req["result"], {"error": "held"})

    def test_worker_refuses_publish_and_recheck_on_engine_hold(self):
        self._held()
        db_view = tick.World(self.db, only=SLUG).views[0]
        self.assertTrue(tick.is_engine_hold(db_view))
        for action in ("publish", "recheck"):
            with self.assertRaises(worker.TerminalFailure):
                worker.handle_release_hold(self.db, {"brand_slug": SLUG, "payload": {"action": action}})

    def test_discard_archives_failed_checkpoints_so_next_cycle_starts_fresh(self):
        self._held()
        audit_run._write_state(str(self.brand_dir), {"stages": {
            "geo.03": {"status": "failed", "run_id": RUN, "input_hash": "x"}}})
        self.view.ops["last_audit_run_id"] = RUN
        tick.release_hold(tick.Ops(self.db), self.view, "discard")
        state = audit_run._read_state(str(self.brand_dir))
        self.assertNotIn("geo.03", state.get("stages") or {})
        self.assertEqual(tick.resumable_failed_run(self.view, ALL), "")


class EngineListChangeTests(EngineFlowBase):
    def _failed_run_on_disk(self):
        write_manifest(self.brand_dir, RUN, usable={"openai": True, "gemini": True, "searchapi": False})
        audit_run._write_state(str(self.brand_dir), {"stages": {
            "geo.03": {"status": "failed", "run_id": RUN, "input_hash": "old"}}})

    def test_reducing_engines_resumes_failed_run_instead_of_new_run(self):
        self._failed_run_on_disk()
        req = self.request("set_limits", {"engines": ["openai", "gemini"]})
        self.assertEqual(req["status"], "done")
        self.assertEqual(self.view.ops["engines"], "openai,gemini")
        self.geo_outcomes.append(({"openai": True, "gemini": True}, {}, True))
        self.tick()
        self.assertEqual(self.geo_calls[-1]["resume"], RUN)
        self.assertEqual(self.geo_calls[-1]["engines"], "openai,gemini")
        tick.export_caches.assert_not_called()

    def test_adding_an_unmeasured_engine_starts_a_new_run(self):
        self._failed_run_on_disk()
        self.assertEqual(tick.resumable_failed_run(self.view, ["openai", "anthropic"]), "")
        self.assertEqual(tick.resumable_failed_run(self.view, ["openai"]), RUN)

    def test_invalid_engine_list_is_rejected(self):
        for bad in (["openai", "rufus"], [], "openai,nope"):
            req = self.request("set_limits", {"engines": bad})
            self.assertEqual(req["status"], "failed", bad)
        self.assertEqual(self.view.ops["engines"], ",".join(ALL))


class EngineFailureParsingTests(unittest.TestCase):
    def test_causes(self):
        self.assertEqual(tick.classify_engine_cause({"circuit_break_reason": "credit_exhausted: x"}), "credit")
        self.assertEqual(tick.classify_engine_cause({"circuit_break_reason": "401: Invalid API key"}), "key")
        self.assertEqual(tick.classify_engine_cause({"circuit_break_reason": "rate_limited: 429 연속 3회"}), "rate_limit")
        self.assertEqual(tick.classify_engine_cause({"status_counts": {"skipped_budget": 3}}), "budget")
        self.assertEqual(tick.classify_engine_cause({}), "other")

    def test_details_redact_keys(self):
        with tempfile.TemporaryDirectory() as tmp:
            view = tick.BrandView(slug=SLUG, onboarding=None, brand=None, ops={})
            with mock.patch.object(tick, "BRANDS_DIR", tmp):
                os.makedirs(view.brand_dir)
                write_manifest(Path(view.brand_dir), RUN, usable={"openai": True, "searchapi": False},
                               reasons={"searchapi": "boom https://x/search?api_key=sk-live-1&q=a"})
                failed, ok, details = tick.engine_failures(view, RUN, ["openai", "searchapi"])
        self.assertEqual(failed, {"searchapi": "other"})
        self.assertEqual(ok, ["openai"])
        self.assertNotIn("sk-live-1", details["searchapi"])


if __name__ == "__main__":
    unittest.main()
