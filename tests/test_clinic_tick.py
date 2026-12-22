"""질문 확인 단계: 자동 승인이 없고, 재촉은 2일·5일에 한 번씩, 운영자 알림은 7일에 한 번."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from ops import tick, worker
from tests.test_clinic_worker import FakeDb

UTC = timezone.utc
ROOT = Path(__file__).resolve().parents[1]
SLUG = "c_ab12cd34"


def _db_and_view(hours_ago, **onboarding):
    db = FakeDb(
        accounts=[{"brand_slug": SLUG, "email": "owner@clinic.example"}],
        brand_onboarding=[],
        ops_events=[{"brand_slug": SLUG, "kind": tick.PROMPTS_MAILED_EVENT}],  # 준비 메일은 이미 나갔다
    )
    row = {
        "brand_slug": SLUG, "display_name": "예시의원", "status": "prompts_review", "version": 3,
        "prompts_review_started_at": (datetime.now(UTC) - timedelta(hours=hours_ago)).isoformat(),
        **onboarding,
    }
    db.tables["brand_onboarding"].append(dict(row))
    db.tables.setdefault("brand_ops", []).append({"brand_slug": SLUG})
    return db, tick.BrandView(slug=SLUG, onboarding=row, brand=None, ops={"brand_slug": SLUG})


class PromptReviewTickTests(unittest.TestCase):
    def _tick(self, db, view, times=1):
        with mock.patch.dict(os.environ, {"CLINIC_APP_URL": "https://app.example"}), \
                mock.patch.object(tick.notify, "send_customer_mail", return_value=True) as mail, \
                mock.patch.object(tick.notify, "alert_operator", return_value=True) as alert:
            for _ in range(times):
                tick.tick_brand(tick.Ops(db), view)
        return mail, alert

    def test_no_implicit_approval_after_48_hours(self):
        for hours in (49, 200, 24 * 60):
            db, view = _db_and_view(hours)
            self._tick(db, view, times=3)
            self.assertEqual(db.tables["brand_onboarding"][0]["status"], "prompts_review", hours)
            self.assertNotIn("prompts_approval_mode", db.tables["brand_onboarding"][0])
            self.assertNotIn("prompts_approved_at", db.tables["brand_onboarding"][0])

    def test_no_reminder_before_day_2(self):
        db, view = _db_and_view(47)
        mail, alert = self._tick(db, view, times=3)
        mail.assert_not_called()
        alert.assert_not_called()

    def test_reminder_day_2_and_5_once_each_and_operator_alert_day_7(self):
        db, view = _db_and_view(50)
        mail, alert = self._tick(db, view, times=5)  # 60초 일꾼이 반복해도 한 번
        self.assertEqual(mail.call_count, 1)
        self.assertEqual(mail.call_args.args[1], "prompts_reminder")
        alert.assert_not_called()

        view.onboarding["prompts_review_started_at"] = (datetime.now(UTC) - timedelta(hours=125)).isoformat()
        mail, alert = self._tick(db, view, times=5)
        self.assertEqual(mail.call_count, 1)  # day5 한 번
        alert.assert_not_called()

        view.onboarding["prompts_review_started_at"] = (datetime.now(UTC) - timedelta(hours=170)).isoformat()
        mail, alert = self._tick(db, view, times=5)
        mail.assert_not_called()  # 더 이상 고객에게 보내지 않는다
        self.assertEqual(alert.call_count, 1)
        mail, alert = self._tick(db, view, times=3)
        alert.assert_not_called()
        self.assertEqual(db.tables["brand_onboarding"][0]["status"], "prompts_review")

    def test_late_start_sends_only_latest_stage(self):
        db, view = _db_and_view(130)  # 일꾼이 멈췄다 돌아옴: day2 와 day5 를 한꺼번에 보내지 않는다
        mail, _ = self._tick(db, view, times=4)
        self.assertEqual(mail.call_count, 1)

    def test_failed_reminder_is_retried_and_not_recorded(self):
        db, view = _db_and_view(50)
        with mock.patch.dict(os.environ, {"CLINIC_APP_URL": "https://app.example"}), \
                mock.patch.object(tick.notify, "send_customer_mail", return_value=False) as mail, \
                mock.patch.object(tick.notify, "alert_operator", return_value=True):
            tick.tick_brand(tick.Ops(db), view)
            tick.tick_brand(tick.Ops(db), view)
        self.assertEqual(mail.call_count, 2)

    def test_dry_run_sends_nothing(self):
        db, view = _db_and_view(200)
        with mock.patch.object(tick.notify, "send_customer_mail", return_value=True) as mail, \
                mock.patch.object(tick.notify, "alert_operator", return_value=True) as alert:
            tick.tick_brand(tick.Ops(db, dry_run=True), view)
        mail.assert_not_called()
        alert.assert_not_called()

    def test_template_exists_and_has_no_auto_approval_promise(self):
        subject, body = tick.notify.TEMPLATES["prompts_reminder"]
        self.assertNotIn("자동", subject + body)
        self.assertNotIn("48", subject + body)

    def test_no_implicit_leftovers_in_ops_code(self):
        self.assertFalse(hasattr(tick, "IMPLICIT_APPROVAL_HOURS"))
        text = (ROOT / "ops" / "tick.py").read_text(encoding="utf-8")
        for needle in ("implicit", "무이견", "자동 승인"):
            self.assertNotIn(needle, text)


if __name__ == "__main__":
    unittest.main()


class PromptsCsvGateTests(unittest.TestCase):
    """승인과 고객 수정이 겹쳐 30개가 깨져도 유료 호출 전에 멈춘다."""

    def _run(self, rows, *, raw=None):
        import csv as _csv
        import tempfile
        from ops import tick as t
        from audit_pipeline import run as audit_run

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        brand_dir = Path(tmp.name) / SLUG
        brand_dir.mkdir()
        with open(brand_dir / "prompts.csv", "w", encoding="utf-8", newline="") as f:
            w = _csv.DictWriter(f, fieldnames=["prompt_id", "prompt_text"])
            w.writeheader()
            w.writerows(rows)
        db = FakeDb(brand_ops=[{"brand_slug": SLUG, "max_cost_usd": 8, "max_calls": 180}])
        view = t.BrandView(
            slug=SLUG,
            onboarding={"brand_slug": SLUG, "status": "audit_ready", "version": 4, "display_name": "예시의원"},
            brand=None, ops={"brand_slug": SLUG, "max_cost_usd": 8, "max_calls": 180},
        )
        with mock.patch.object(t, "BRANDS_DIR", tmp.name), \
                mock.patch.object(t, "export_caches", return_value=(True, "")), \
                mock.patch.object(audit_run, "_resolve_effective_config_snapshot", return_value={}), \
                mock.patch.object(audit_run, "_run_geo", return_value={"ok": True, "run_id": "r", "cost": 1.0, "error": ""}) as geo, \
                mock.patch.object(t, "publish_run", return_value=(True, "")), \
                mock.patch.object(t.notify, "alert_operator", return_value=True) as alert:
            for _ in range(3):
                t.tick_brand(t.Ops(db), view)
        return db, view, geo, alert

    @staticmethod
    def _rows(n):
        return [{"prompt_id": f"N-{i}", "prompt_text": f"질문 문장 {i}"} for i in range(n)]

    def test_29_and_31_prompts_block_without_paid_calls(self):
        for n in (29, 31):
            db, view, geo, alert = self._run(self._rows(n))
            geo.assert_not_called()
            self.assertEqual(view.ops["next_action"], "blocked", n)
            self.assertIn(str(n), view.ops["next_action_note"])
            self.assertEqual(alert.call_count, 1, "운영자 알림은 한 번만")
            self.assertEqual(db.tables.get("spend_ledger", []), [])

    def test_duplicate_prompts_block(self):
        rows = self._rows(30)
        rows[3]["prompt_text"] = "  " + rows[9]["prompt_text"].upper() + " "
        rows[4]["prompt_text"] = rows[4]["prompt_text"]
        _, view, geo, _ = self._run(rows)
        geo.assert_not_called()
        self.assertEqual(view.ops["next_action"], "blocked")

    def test_30_unique_prompts_run(self):
        _, _, geo, alert = self._run(self._rows(30))
        geo.assert_called()
        alert.assert_not_called()


KST = timezone(timedelta(hours=9))


def _live(published_at, **ops_row):
    row = {"brand_slug": SLUG, "last_published_run_id": "r1", "last_published_at": published_at,
           "cycle_enabled": True, "next_audit_at": (datetime.now(UTC) + timedelta(days=9)).isoformat(), **ops_row}
    db = FakeDb(brand_onboarding=[{"brand_slug": SLUG, "status": "live", "display_name": "예시의원", "version": 1}],
                brand_ops=[dict(row)], ops_requests=[], ops_events=[])
    view = tick.BrandView(slug=SLUG, onboarding=db.tables["brand_onboarding"][0], brand=None, ops=db.tables["brand_ops"][0])
    return db, view


class ContentEnqueueTests(unittest.TestCase):
    def _requests(self, db):
        return [r for r in db.tables["ops_requests"] if r["kind"] == "generate_content"]

    def test_enqueues_once_after_first_publish_of_the_kst_month(self):
        db, view = _live(datetime.now(UTC).isoformat())
        for _ in range(3):
            tick.tick_brand(tick.Ops(db), view)
        requests = self._requests(db)
        self.assertEqual(len(requests), 1)
        self.assertEqual(requests[0]["brand_slug"], SLUG)
        self.assertEqual(requests[0]["payload"]["month"], datetime.now(KST).strftime("%Y-%m"))
        self.assertFalse(db.tables["brand_ops"][0].get("last_content_batch_at"))  # 일꾼이 끝냈을 때만 찍는다

    def test_month_closed_by_worker_is_not_requested_again(self):
        now_iso = datetime.now(UTC).isoformat()
        db, view = _live(now_iso, last_content_batch_at=now_iso)
        tick.maybe_enqueue_content(tick.Ops(db), view)
        self.assertEqual(self._requests(db), [])

    def test_failed_request_is_retried_only_after_6_hour_cooldown(self):
        db, view = _live(datetime.now(UTC).isoformat())
        db.tables["ops_requests"].append({
            "id": "old", "brand_slug": SLUG, "kind": "generate_content", "status": "failed",
            "created_at": (datetime.now(UTC) - timedelta(hours=5)).isoformat()})
        tick.maybe_enqueue_content(tick.Ops(db), view)
        self.assertEqual(len(self._requests(db)), 1)
        db.tables["ops_requests"][0]["created_at"] = (datetime.now(UTC) - timedelta(hours=7)).isoformat()
        tick.maybe_enqueue_content(tick.Ops(db), view)
        self.assertEqual(len(self._requests(db)), 2)

    def test_deferred_request_still_open_blocks_a_second_one(self):
        db, view = _live(datetime.now(UTC).isoformat())
        db.tables["ops_requests"].append({
            "id": "open", "brand_slug": SLUG, "kind": "generate_content", "status": "pending",
            "created_at": (datetime.now(UTC) - timedelta(hours=30)).isoformat()})
        tick.maybe_enqueue_content(tick.Ops(db), view)
        self.assertEqual(len(self._requests(db)), 1)

    def test_no_publish_this_month_means_no_batch(self):
        db, view = _live((datetime.now(UTC) - timedelta(days=40)).isoformat())
        tick.tick_brand(tick.Ops(db), view)
        self.assertEqual(self._requests(db), [])

    def test_kst_month_boundary_decides(self):
        # 10월 31일 15:30 UTC = 11월 1일 00:30 KST
        at = datetime(2026, 10, 31, 15, 30, tzinfo=UTC)
        self.assertEqual(tick.kst_month(at), "2026-11")
        self.assertEqual(tick.kst_month(datetime(2026, 10, 31, 14, 30, tzinfo=UTC)), "2026-10")

    def test_not_live_means_no_batch(self):
        db, view = _live(datetime.now(UTC).isoformat())
        view.onboarding["status"] = "auditing"
        tick.maybe_enqueue_content(tick.Ops(db), view)
        self.assertEqual(self._requests(db), [])

    def test_dry_run_writes_nothing(self):
        db, view = _live(datetime.now(UTC).isoformat())
        tick.maybe_enqueue_content(tick.Ops(db, dry_run=True), view)
        self.assertEqual(self._requests(db), [])

    def test_turning_gate_on_releases_waiting_batch_once(self):
        now_iso = datetime.now(UTC).isoformat()
        db, view = _live(now_iso, last_content_batch_at=now_iso, content_hold_reason="awaiting_medical_eval")
        tick.maybe_enqueue_content(tick.Ops(db), view)
        self.assertEqual(self._requests(db), [])  # 게이트 꺼짐
        with mock.patch.dict(os.environ, {"CLINIC_CONTENT_AUTOPUBLISH": "1"}):
            tick.maybe_enqueue_content(tick.Ops(db), view)
            tick.maybe_enqueue_content(tick.Ops(db), view)
        self.assertEqual(len(self._requests(db)), 1)


class GenerateContentHandlerTests(unittest.TestCase):
    MONTH = datetime.now(KST).strftime("%Y-%m")

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        env = mock.patch.dict(os.environ, {"CLINIC_DATA_DIR": self.tmp.name, "CLINIC_APP_URL": "https://app.example"})
        env.start()
        self.addCleanup(env.stop)
        self.db = FakeDb(
            accounts=[{"brand_slug": SLUG, "email": "owner@clinic.example"}],
            brand_ops=[{"brand_slug": SLUG, "content_hold_reason": None}],
            brand_onboarding=[{"brand_slug": SLUG, "display_name": "예시의원", "status": "live", "version": 1}],
            ops_events=[], spend_ledger=[],
        )
        for name, target in (("mail", "send_customer_mail"), ("alert", "alert_operator")):
            patcher = mock.patch.object(worker.notify, target, return_value=True)
            setattr(self, name, patcher.start())
            self.addCleanup(patcher.stop)

    def _req(self, **over):
        return {"id": "r1", "kind": "generate_content", "brand_slug": SLUG, "attempts": 1,
                "payload": {"month": self.MONTH}, **over}

    def _script(self, result=None, returncode=0, cost=(0.5, 0.0, True), stderr=""):
        def fake(args, timeout):
            self.calls.append(args)
            path = args[args.index("--cost-file") + 1]
            Path(path).write_text(json.dumps(
                {"cost_usd": cost[0], "in_flight_usd": cost[1], "finished": cost[2]}), encoding="utf-8")
            return returncode, "로그 한 줄\n" + (json.dumps(result) if result else ""), stderr
        self.calls = []
        return mock.patch.object(worker, "_run_batch_script", side_effect=fake)

    VISIBLE = {"created": ["a"], "itemIds": ["a"], "replaced": 0, "shortfall": 0, "costUsd": 0.5,
               "visible": True, "holdReason": None}
    HELD = {**VISIBLE, "visible": False, "holdReason": "content_shortfall", "shortfall": 2}

    def _spent(self):
        return [(r["stage"], r["cost_usd"]) for r in self.db.tables["spend_ledger"]]

    def test_success_records_spend_mails_once_and_stamps(self):
        with self._script(self.VISIBLE):
            result = worker.handle_generate_content(self.db, self._req())
            worker.handle_generate_content(self.db, self._req())
        self.assertTrue(result["visible"])
        self.assertEqual(self._spent(), [("content", 0.5), ("content", 0.5)])
        self.assertEqual(self.mail.call_count, 1)
        self.assertEqual(self.mail.call_args[0][1], "content_ready")
        self.assertTrue(self.db.tables["brand_ops"][0]["last_content_batch_at"])
        self.assertEqual(list((Path(self.tmp.name) / SLUG / "content_batch").glob("cost_*")), [])

    def test_script_budget_is_capped_at_5_per_month_across_retries(self):
        now_iso = datetime.now(UTC).isoformat()
        self.db.tables["spend_ledger"] += [
            {"brand_slug": SLUG, "stage": "geo", "cost_usd": 8.0, "created_at": now_iso},
            {"brand_slug": SLUG, "stage": "content", "cost_usd": 2.0, "created_at": now_iso},
        ]
        with self._script(self.VISIBLE), mock.patch.object(worker, "CONTENT_BATCH_TIMEOUT_S", 2700):
            worker.handle_generate_content(self.db, self._req())
        args = self.calls[0]
        self.assertEqual(float(args[args.index("--budget-usd") + 1]), 3.0)
        self.assertEqual(args[args.index("--month") + 1], self.MONTH)
        self.assertEqual(worker.CONTENT_BATCH_TIMEOUT_S, 45 * 60)

    def test_budget_blocks_before_script_and_alerts_once_a_month(self):
        self.db.tables["spend_ledger"].append(
            {"brand_slug": SLUG, "stage": "geo", "cost_usd": 18.0, "created_at": datetime.now(UTC).isoformat()})
        with self._script(self.VISIBLE):
            for _ in range(2):
                with self.assertRaises(worker.Deferred):
                    worker.handle_generate_content(self.db, self._req())
        self.assertEqual(self.calls, [])
        self.assertEqual(self.alert.call_count, 1)
        self.assertEqual(self.db.tables["brand_ops"][0]["content_hold_reason"], "budget_cap")

    def test_spent_batch_cap_stops_without_running(self):
        self.db.tables["spend_ledger"].append(
            {"brand_slug": SLUG, "stage": "content", "cost_usd": 5.0, "created_at": datetime.now(UTC).isoformat()})
        with self._script(self.VISIBLE):
            with self.assertRaises(worker.Deferred) as caught:
                worker.handle_generate_content(self.db, self._req())
        self.assertEqual(self.calls, [])
        self.assertEqual(caught.exception.delay_seconds, 6 * 3600)
        self.assertEqual(self.db.tables["brand_ops"][0]["content_hold_reason"], "budget_cap")

    def _eight_judged(self, month=None):
        self.db.tables["content_items"] = [
            {"brand_slug": SLUG, "batch_month": month or self.MONTH, "status": "drafting",
             "version": 2, "qa_passed_version": 2, "visible_at": None} for _ in range(8)]

    def test_release_and_mail_retry_work_at_any_budget(self):
        self._eight_judged()
        self.db.tables["brand_ops"][0]["content_hold_reason"] = "awaiting_medical_eval"
        self.db.tables["spend_ledger"].append(
            {"brand_slug": SLUG, "stage": "geo", "cost_usd": 20.0, "created_at": datetime.now(UTC).isoformat()})
        with self._script(self.VISIBLE, cost=(0.0, 0.0, True)):
            result = worker.handle_generate_content(self.db, self._req())
        self.assertTrue(result["visible"])
        args = self.calls[0]
        self.assertEqual(float(args[args.index("--budget-usd") + 1]), 0.0)
        self.assertEqual(self.mail.call_count, 1)

    def test_budget_does_not_overwrite_awaiting_medical_eval(self):
        self._eight_judged()
        self.db.tables["brand_ops"][0]["content_hold_reason"] = "awaiting_medical_eval"
        self.db.tables["spend_ledger"].append(
            {"brand_slug": SLUG, "stage": "geo", "cost_usd": 20.0, "created_at": datetime.now(UTC).isoformat()})
        waiting = {**self.VISIBLE, "visible": False, "holdReason": "awaiting_medical_eval"}
        with self._script(waiting, cost=(0.0, 0.0, True)):
            worker.handle_generate_content(self.db, self._req())
        self.assertEqual(self.db.tables["brand_ops"][0]["content_hold_reason"], "awaiting_medical_eval")

    def test_seven_judged_still_needs_budget(self):
        self._eight_judged()
        self.db.tables["content_items"].pop()
        self.db.tables["spend_ledger"].append(
            {"brand_slug": SLUG, "stage": "geo", "cost_usd": 18.0, "created_at": datetime.now(UTC).isoformat()})
        with self._script(self.VISIBLE):
            with self.assertRaises(worker.Deferred):
                worker.handle_generate_content(self.db, self._req())
        self.assertEqual(self.calls, [])

    def test_retriable_stops_keep_the_month_open_with_6_hour_cooldown(self):
        for hold in ("budget_cap", "medical_judge_unavailable", "factbook_unconfirmed"):
            self.db.tables["brand_ops"][0].pop("last_content_batch_at", None)
            stopped = {**self.VISIBLE, "visible": False, "holdReason": hold, "shortfall": 3}
            with self._script(stopped):
                with self.assertRaises(worker.Deferred) as caught:
                    worker.handle_generate_content(self.db, self._req())
            self.assertEqual(caught.exception.delay_seconds, 6 * 3600, hold)
            self.assertFalse(self.db.tables["brand_ops"][0].get("last_content_batch_at"), hold)
            self.assertEqual(self.db.tables["brand_ops"][0]["content_hold_reason"], hold)

    def test_terminal_shortfall_and_gate_wait_close_the_month(self):
        for hold in ("content_shortfall", "awaiting_medical_eval"):
            self.db.tables["brand_ops"][0].pop("last_content_batch_at", None)
            with self._script({**self.VISIBLE, "visible": False, "holdReason": hold}):
                worker.handle_generate_content(self.db, self._req())
            self.assertTrue(self.db.tables["brand_ops"][0]["last_content_batch_at"], hold)

    def test_hold_alerts_once_and_sends_no_customer_mail(self):
        with self._script(self.HELD):
            for _ in range(2):
                worker.handle_generate_content(self.db, self._req())
        self.assertEqual(self.alert.call_count, 1)
        self.mail.assert_not_called()

    def test_killed_script_charges_recorded_cost_plus_in_flight_and_retries(self):
        with self._script(None, returncode=-9, cost=(1.25, 0.25, False)):
            with self.assertRaises(RuntimeError):
                worker.handle_generate_content(self.db, self._req())
        self.assertEqual(self._spent(), [("content", 1.5)])

    def test_cost_left_by_dead_worker_is_charged_on_next_attempt_once(self):
        folder = Path(self.tmp.name) / SLUG / "content_batch"
        folder.mkdir(parents=True)
        (folder / "cost_old.json").write_text(json.dumps({"cost_usd": 2.0, "in_flight_usd": 0.5, "finished": False}))
        with self._script(self.VISIBLE):
            worker.handle_generate_content(self.db, self._req())
        self.assertEqual(self._spent(), [("content", 2.5), ("content", 0.5)])

    def test_ledger_failure_keeps_cost_file_and_alerts(self):
        self.db.fail.add("insert:spend_ledger")
        with self._script(self.VISIBLE):
            worker.handle_generate_content(self.db, self._req())
        self.assertEqual(len(list((Path(self.tmp.name) / SLUG / "content_batch").glob("cost_*.json"))), 1)
        self.assertGreaterEqual(self.alert.call_count, 1)

    def test_last_attempt_failure_sets_hold_and_alerts(self):
        with self._script(None, returncode=1, stderr="boom", cost=(0.0, 0.0, True)):
            with self.assertRaises(RuntimeError):
                worker.handle_generate_content(self.db, self._req(attempts=worker.MAX_ATTEMPTS))
        self.assertEqual(self.db.tables["brand_ops"][0]["content_hold_reason"], "generation_failed")
        self.assertEqual(self.alert.call_count, 1)
        self.assertFalse(self.db.tables["brand_ops"][0].get("last_content_batch_at"))

    def test_stale_month_is_skipped_without_spending(self):
        with self._script(self.VISIBLE):
            result = worker.handle_generate_content(self.db, self._req(payload={"month": "2020-01"}))
        self.assertEqual(self.calls, [])
        self.assertIn("skipped", result)

    def test_bad_month_or_slug_is_terminal(self):
        with self.assertRaises(worker.TerminalFailure):
            worker.handle_generate_content(self.db, self._req(payload={"month": "2026-13; rm"}))
        with self.assertRaises(worker.TerminalFailure):
            worker.handle_generate_content(self.db, self._req(brand_slug="../x"))

    def test_handler_is_registered(self):
        self.assertIs(worker.HANDLERS["generate_content"], worker.handle_generate_content)


class PublishEnvTests(unittest.TestCase):
    """07 은 URL·키·ENV 를 같은 출처에서 찾는다. 샘플 config.py 의 dev 가 환경변수를 이기면 발행이 영영 막힌다."""

    def _args(self, env):
        view = tick.BrandView(slug=SLUG, onboarding=None, brand=None, ops={})
        with mock.patch.dict(os.environ, env), \
                mock.patch.object(tick, "cfg_get", return_value="dev"), \
                mock.patch.object(tick, "run_cmd", return_value=(True, "")) as run:
            tick.publish_run(view, "run-1", "시험")
        return run.call_args.args[0]

    def test_process_env_wins_over_config_file(self):
        args = self._args({"SUPABASE_ENV": "prod"})
        self.assertEqual(args[args.index("--env") + 1], "prod")

    def test_config_file_used_when_env_unset(self):
        with mock.patch.dict(os.environ):
            os.environ.pop("SUPABASE_ENV", None)
            args = self._args({})
        self.assertEqual(args[args.index("--env") + 1], "dev")


class InfoReminderTests(unittest.TestCase):
    """정보 입력 대기: 사람 대신 메일이 간다. 48시간 간격, 최대 3회, 그 뒤에야 사람에게."""

    def _world(self, hours_ago):
        at = (datetime.now(UTC) - timedelta(hours=hours_ago)).isoformat()
        row = {"brand_slug": SLUG, "display_name": "예시의원", "status": "awaiting_customer", "version": 2, "updated_at": at}
        db = FakeDb(accounts=[{"brand_slug": SLUG, "email": "owner@clinic.example"}], brand_ops=[{"brand_slug": SLUG}], ops_events=[])
        return db, tick.BrandView(slug=SLUG, onboarding=row, brand=None, ops={"brand_slug": SLUG})

    def _tick(self, db, view, mail_ok=True):
        with mock.patch.dict(os.environ, {"CLINIC_APP_URL": "https://app.example"}), \
                mock.patch.object(tick.notify, "send_customer_mail", return_value=mail_ok) as mail:
            tick.tick_brand(tick.Ops(db), view)
        return mail

    def test_no_mail_before_48_hours(self):
        db, view = self._world(47)
        self._tick(db, view).assert_not_called()
        self.assertEqual(view.ops["next_action"], "wait_customer")

    def test_mail_once_per_interval_with_onboarding_link(self):
        db, view = self._world(50)
        mail = self._tick(db, view)
        self.assertEqual(mail.call_args.args[1], "info_needed")
        self.assertEqual(mail.call_args.args[2]["url"], f"https://app.example/{SLUG}/onboarding")
        self.assertEqual(view.ops["next_action"], "wait_customer")
        self._tick(db, view).assert_not_called()

    def test_operator_only_after_three_mails(self):
        db, view = self._world(500)
        for _ in range(3):
            self.assertEqual(self._tick(db, view).call_count, 1)
            view.ops["last_reminder_at"] = (datetime.now(UTC) - timedelta(hours=49)).isoformat()
        self._tick(db, view).assert_not_called()
        self.assertEqual(view.ops["next_action"], "remind_customer")

    def test_failed_mail_goes_to_operator_without_recording(self):
        db, view = self._world(50)
        self._tick(db, view, mail_ok=False)
        self.assertEqual(view.ops["next_action"], "remind_customer")
        self.assertEqual(db.tables["ops_events"], [])


class ResearchStaleAlertTests(unittest.TestCase):
    """조사가 한 시간 넘게 끝나지 않으면 운영자에게 한 번 알린다."""

    def view(self, status="researching", hours=2.0, **row):
        created = (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat()
        onboarding = {"brand_slug": SLUG, "status": status, "version": 1, "display_name": "튼튼내과", "created_at": created, **row}
        db = FakeDb(brand_onboarding=[onboarding], brand_ops=[{"brand_slug": SLUG}], ops_events=[])
        return db, tick.BrandView(slug=SLUG, onboarding=db.tables["brand_onboarding"][0], brand=None,
                                  ops=db.tables["brand_ops"][0])

    def run_tick(self, db, view, *, dry_run=False, alert_ok=True):
        with mock.patch.object(tick, "maybe_enqueue_content"), \
                mock.patch.object(tick.inquiry_summary, "purge_stored_summary"), \
                mock.patch.object(tick.notify, "alert_operator", return_value=alert_ok) as alert:
            tick.tick_brand(tick.Ops(db, dry_run=dry_run), view)
        return alert

    def test_alerts_once_after_an_hour(self):
        db, view = self.view()
        self.assertEqual(self.run_tick(db, view).call_count, 1)
        self.assertEqual(self.run_tick(db, view).call_count, 0)
        self.assertEqual(view.ops["next_action"], "wait_research")

    def test_status_created_counts_too(self):
        db, view = self.view(status="created")
        self.assertEqual(self.run_tick(db, view).call_count, 1)

    def test_quiet_within_the_hour(self):
        db, view = self.view(hours=0.9)
        self.assertEqual(self.run_tick(db, view).call_count, 0)

    def test_retries_until_the_alert_goes_out(self):
        db, view = self.view()
        self.assertEqual(self.run_tick(db, view, alert_ok=False).call_count, 1)
        self.assertEqual(self.run_tick(db, view).call_count, 1)
        self.assertEqual(self.run_tick(db, view).call_count, 0)

    def test_a_customer_past_research_is_not_alerted(self):
        db, view = self.view(status="awaiting_customer")
        with mock.patch.object(tick, "remind_customer_info"):
            self.assertEqual(self.run_tick(db, view).call_count, 0)

    def test_dry_run_sends_nothing(self):
        db, view = self.view()
        self.assertEqual(self.run_tick(db, view, dry_run=True).call_count, 0)


class InfoChangeRequestTests(unittest.TestCase):
    """병원의 정보 변경 요청은 운영 보드가 닫는다. tick 은 운영자에게 알리기만 하고 요청을 건드리지 않는다."""

    def world(self):
        request = {"id": "r1", "brand_slug": SLUG, "kind": "info_change_request", "status": "pending",
                   "note": "전화번호가 바뀌었습니다", "payload": {}, "created_at": datetime.now(UTC).isoformat()}
        return FakeDb(ops_requests=[request], ops_events=[], brand_onboarding=[], brands=[], brand_ops=[])

    def test_tick_leaves_the_request_for_the_board(self):
        self.assertEqual(tick.tick_requests([{"kind": "info_change_request"}, {"kind": "run_audit"}]), [{"kind": "run_audit"}])
        self.assertNotIn("info_change_request", worker.HANDLERS)

    def test_worker_does_not_claim_it(self):
        db = self.world()
        self.assertEqual(worker.claim_requests(db, "w1"), [])
        self.assertEqual(db.tables["ops_requests"][0]["status"], "pending")

    def test_operator_is_alerted_once_with_the_note(self):
        db = self.world()
        with mock.patch.object(tick.notify, "alert_operator", return_value=True) as alert:
            tick.alert_info_change_requests(tick.Ops(db))
            tick.alert_info_change_requests(tick.Ops(db))
        alert.assert_called_once()
        self.assertIn("전화번호가 바뀌었습니다", alert.call_args[0][1])
        self.assertEqual(db.tables["ops_requests"][0]["status"], "pending")

    def test_a_failed_alert_retries(self):
        db = self.world()
        with mock.patch.object(tick.notify, "alert_operator", return_value=False) as alert:
            tick.alert_info_change_requests(tick.Ops(db))
        self.assertEqual(alert.call_count, 1)
        with mock.patch.object(tick.notify, "alert_operator", return_value=True) as alert:
            tick.alert_info_change_requests(tick.Ops(db))
        self.assertEqual(alert.call_count, 1)

    def test_dry_run_sends_nothing(self):
        db = self.world()
        with mock.patch.object(tick.notify, "alert_operator", return_value=True) as alert:
            tick.alert_info_change_requests(tick.Ops(db, dry_run=True))
        alert.assert_not_called()
