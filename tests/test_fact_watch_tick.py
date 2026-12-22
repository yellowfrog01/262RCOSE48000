"""1b tick 단계 maybe_fact_watch — FakeDb(tests/test_clinic_worker.py 관례)·대역 추출기. 네트워크·키 없음."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from fact_watch import contracts, extract, run, store
from fact_watch.reference import reference_hash
from ops import budget_guard, tick
from tests.test_clinic_worker import FakeDb
from tests.test_fact_watch_run import (FACTS, FIXTURE, NAME, RUN_ID, ScriptedClient, fixture_client, reference,
                                       reply)

UTC = timezone.utc
SLUG = "c_tt12ab34"


class CheckDb(FakeDb):
    """복합 키 upsert(on_conflict="a,b")와 호출 기록을 더한 FakeDb."""

    def __init__(self, **tables):
        super().__init__(**tables)
        self.ops_log = []

    def select(self, table, params=None):
        self.ops_log.append(("select", table))
        return super().select(table, params)

    def insert(self, table, rows):
        self.ops_log.append(("insert", table))
        return super().insert(table, rows)

    def patch(self, table, params, data):
        self.ops_log.append(("patch", table))
        return super().patch(table, params, data)

    def upsert(self, table, rows, on_conflict):
        self.ops_log.append(("upsert", table))
        keys = on_conflict.split(",")
        with self.lock:
            self._check_fail("upsert", table)
            out = []
            for row in rows:
                hit = next((r for r in self._rows(table) if all(r.get(k) == row.get(k) for k in keys)), None)
                if hit:
                    hit.update(row)
                else:
                    hit = dict(row)
                    self._rows(table).append(hit)
                out.append(dict(hit))
            return out


def write_brand(root, slug, records, cfg=None):
    brand_dir = Path(root) / slug
    run_dir = brand_dir / "results" / "runs" / RUN_ID
    run_dir.mkdir(parents=True)
    (brand_dir / "brand_config.json").write_text(json.dumps(cfg or {"brand_slug": slug, "brand_name": NAME},
                                                            ensure_ascii=False), encoding="utf-8")
    with open(run_dir / "responses.jsonl", "w", encoding="utf-8") as handle:
        for rec in records:
            handle.write(json.dumps(rec, ensure_ascii=False) + "\n")
    return brand_dir


def setup(root, slug=SLUG, facts=None, status="live", **ops_extra):
    write_brand(root, slug, [r for _, r, _ in FIXTURE])
    onboarding = {"brand_slug": slug, "display_name": NAME, "status": status, "version": 5,
                  "operator_facts": dict(FACTS) if facts is None else facts}
    db = CheckDb(brand_onboarding=[dict(onboarding)], brand_ops=[{"brand_slug": slug}], spend_ledger=[],
                 ops_events=[], ai_fact_checks=[], ai_fact_dismissals=[], ops_requests=[])
    ops_row = {"brand_slug": slug, "last_published_run_id": RUN_ID, "cycle_enabled": False, **ops_extra}
    view = tick.BrandView(slug=slug, onboarding={k: onboarding[k] for k in ("brand_slug", "display_name", "status",
                                                                            "version")},
                          brand={"slug": slug, "latest_published_run_id": RUN_ID}, ops=ops_row)
    return db, view


def ago(**kw):
    return (datetime.now(UTC) - timedelta(**kw)).isoformat()


class Harness(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = self.tmp.name
        patches = [
            mock.patch.object(tick, "BRANDS_DIR", self.root),
            mock.patch.dict(os.environ, {"CLINIC_FACT_WATCH": "1"}),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.alert = mock.patch.object(tick.notify, "alert_operator", return_value=True).start()
        self.addCleanup(mock.patch.stopall)
        self.client = fixture_client()
        self.make_client = mock.patch.object(extract, "make_client", side_effect=lambda: self.client).start()

    def fw(self, db, view, ops=None):
        ops = ops or tick.Ops(db)
        tick.maybe_fact_watch(ops, view)
        return ops

    def check_row(self, db, slug=SLUG):
        rows = [r for r in db.tables["ai_fact_checks"] if r["brand_slug"] == slug]
        self.assertLessEqual(len(rows), 1)
        return rows[0] if rows else None

    def events(self, db, prefix):
        return [e for e in db.tables["ops_events"] if str(e.get("kind", "")).startswith(prefix)]


class SwitchTest(Harness):
    def test_switch_off_does_nothing_at_all(self):
        db, view = setup(self.root)
        for value in (None, "", "0", "true"):
            with self.subTest(value=value):
                env = {k: v for k, v in os.environ.items() if k != "CLINIC_FACT_WATCH"}
                if value is not None:
                    env["CLINIC_FACT_WATCH"] = value
                with mock.patch.dict(os.environ, env, clear=True):
                    self.fw(db, view)
        self.assertEqual(db.ops_log, [])
        self.make_client.assert_not_called()

    def test_switch_off_tick_brand_is_unchanged(self):
        db, view = setup(self.root)
        db.fail = {"select:ai_fact_checks", "upsert:ai_fact_checks"}
        env = {k: v for k, v in os.environ.items() if k != "CLINIC_FACT_WATCH"}
        with mock.patch.dict(os.environ, env, clear=True):
            tick.tick_brand(tick.Ops(db), view)
        self.assertFalse([op for op in db.ops_log if op[1] in ("ai_fact_checks", "ai_fact_dismissals")])
        self.assertEqual(view.ops.get("next_action"), "paused")


class RunConditionTest(Harness):
    def test_runs_for_live_published_run_and_records_spend(self):
        db, view = setup(self.root)
        self.fw(db, view)
        row = self.check_row(db)
        self.assertEqual((row["run_id"], row["status"], row["attempts"]), (RUN_ID, "done", 1))
        self.assertEqual(contracts.wrong_count(row["findings"]), 2)
        ledger = [r for r in db.tables["spend_ledger"] if r["stage"] == "fact_check"]
        self.assertEqual(len(ledger), 1)
        self.assertAlmostEqual(ledger[0]["cost_usd"], round(9 * 0.0002, 4))
        self.assertAlmostEqual(float(row["cost_usd"]), round(9 * 0.0002, 4))
        found = self.events(db, tick.FACT_WATCH_WRONG_EVENT)
        self.assertEqual(len(found), 1)
        self.assertEqual(found[0]["kind"], f"{tick.FACT_WATCH_WRONG_EVENT}:{RUN_ID}")
        self.assertEqual(found[0]["level"], "warn")
        self.alert.assert_not_called()  # 운영 이벤트만. 알림·고객 발송 없음
        # 다음 tick: 이미 done → 다시 부르지 않고 이벤트도 다시 남기지 않는다
        calls = len(self.client.called)
        self.fw(db, view)
        self.assertEqual(len(self.client.called), calls)
        self.assertEqual(len(self.events(db, tick.FACT_WATCH_WRONG_EVENT)), 1)
        self.assertEqual(len([r for r in db.tables["spend_ledger"] if r["stage"] == "fact_check"]), 1)

    def test_not_live_or_no_published_run(self):
        for status in ("audit_ready", "auditing", "gate", "held", "prompts_review"):
            with self.subTest(status=status):
                tmp = tempfile.mkdtemp(dir=self.root)
                with mock.patch.object(tick, "BRANDS_DIR", tmp):
                    db, view = setup(tmp, status=status)
                    self.fw(db, view)
                self.assertIsNone(self.check_row(db))
        tmp = tempfile.mkdtemp(dir=self.root)
        with mock.patch.object(tick, "BRANDS_DIR", tmp):
            db, view = setup(tmp)
            view.brand["latest_published_run_id"] = None
            view.ops["last_published_run_id"] = None
            self.fw(db, view)
        self.assertIsNone(self.check_row(db))
        self.make_client.assert_not_called()

    def test_held_newer_run_is_not_checked(self):
        """재측정이 held 에 걸려도 고객이 보는 것은 지난 발행본이다. 확인 대상도 발행된 회차뿐이다."""
        db, view = setup(self.root, held_reason="gate", last_audit_run_id="20261201-090000")
        held_dir = Path(self.root) / SLUG / "results" / "runs" / "20261201-090000"
        held_dir.mkdir(parents=True)
        (held_dir / "responses.jsonl").write_text("", encoding="utf-8")
        (Path(self.root) / SLUG / "results" / "latest_run.txt").write_text("20261201-090000", encoding="utf-8")
        self.fw(db, view)
        # 작업 F(F6): 보류(held_reason)된 병원은 오답 감시를 하지 않는다. 예전에는 발행 회차(RUN_ID)를 확인했으나
        # 이제 아무 회차도 확인하지 않는다. 새(보류된) 회차를 확인하지 않는다는 원래 요건도 그대로 지켜진다.
        self.assertEqual([r["run_id"] for r in db.tables["ai_fact_checks"]], [])
        view.ops.pop("held_reason")
        self.fw(db, view)
        self.assertEqual([r["run_id"] for r in db.tables["ai_fact_checks"]], [RUN_ID])

    def test_held_or_blocked_brand_does_nothing(self):
        """작업 F(F6): 보류·차단된 병원에서는 오답 감시(유료)·재대조를 하지 않는다."""
        for extra in ({"held_reason": "gate"}, {"blocked_reason": "audit: boom"}):
            with self.subTest(extra=extra):
                tmp = tempfile.mkdtemp(dir=self.root)
                with mock.patch.object(tick, "BRANDS_DIR", tmp):
                    db, view = setup(tmp, **extra)
                    self.fw(db, view)
                self.assertEqual(db.ops_log, [])
        tmp = tempfile.mkdtemp(dir=self.root)
        with mock.patch.object(tick, "BRANDS_DIR", tmp):
            db, view = setup(tmp)
            view.onboarding["status"] = "held"
            self.fw(db, view)
        self.assertEqual(db.ops_log, [])
        self.make_client.assert_not_called()

    def test_dry_run_only_logs(self):
        db, view = setup(self.root)
        self.fw(db, view, tick.Ops(db, dry_run=True))
        self.assertFalse([op for op in db.ops_log if op[0] in ("insert", "upsert", "patch")])
        self.make_client.assert_not_called()

    def test_no_reference_is_skipped_without_llm_then_runs_when_facts_arrive(self):
        db, view = setup(self.root, facts={})
        self.fw(db, view)
        row = self.check_row(db)
        self.assertEqual((row["status"], row["error"], row["attempts"]), ("skipped", "no_reference", 0))
        self.make_client.assert_not_called()
        self.assertEqual(db.tables["spend_ledger"], [])
        self.fw(db, view)  # 그대로면 다시 쓰지도 않는다
        self.assertEqual(sum(1 for op in db.ops_log if op == ("upsert", "ai_fact_checks")), 1)
        db.tables["brand_onboarding"][0]["operator_facts"] = dict(FACTS)
        self.fw(db, view)
        self.assertEqual(self.check_row(db)["status"], "done")

    def test_per_tick_brand_cap(self):
        slugs = [f"c_cap0000{i}" for i in range(5)]
        db = CheckDb(brand_onboarding=[], brand_ops=[], spend_ledger=[], ops_events=[], ai_fact_checks=[],
                     ai_fact_dismissals=[])
        views = []
        for slug in slugs:
            write_brand(self.root, slug, [r for _, r, _ in FIXTURE])
            db.tables["brand_onboarding"].append({"brand_slug": slug, "display_name": NAME, "status": "live",
                                                  "operator_facts": dict(FACTS)})
            views.append(tick.BrandView(slug=slug, onboarding={"display_name": NAME, "status": "live"},
                                        brand={"latest_published_run_id": RUN_ID}, ops={"brand_slug": slug}))
        self.client = ScriptedClient({m: o for m, _, o in FIXTURE})
        ops = tick.Ops(db)
        for view in views:
            self.client = fixture_client()
            tick.maybe_fact_watch(ops, view)
        done = sorted(r["brand_slug"] for r in db.tables["ai_fact_checks"])
        self.assertEqual(done, slugs[:tick.FACT_WATCH_PER_TICK])
        self.assertEqual(tick.FACT_WATCH_PER_TICK, 3)
        ops2 = tick.Ops(db)  # 다음 tick 은 나머지를 한다
        for view in views:
            tick.maybe_fact_watch(ops2, view)
        self.assertEqual(len(db.tables["ai_fact_checks"]), 5)


class RetryTest(Harness):
    def _failing(self):
        self.client = ScriptedClient({m: RuntimeError("down") for m, _, _ in FIXTURE})

    def test_retry_interval_and_three_failures_alert_once(self):
        db, view = setup(self.root)
        self._failing()
        self.fw(db, view)
        row = self.check_row(db)
        self.assertEqual((row["status"], row["attempts"]), ("failed", 1))
        calls = len(self.client.called)
        self.fw(db, view)  # 1시간이 안 지났다
        self.assertEqual(len(self.client.called), calls)
        for attempt in (2, 3):
            row["last_attempt_at"] = ago(hours=1, minutes=1)
            self.fw(db, view)
            self.assertEqual(self.check_row(db)["attempts"], attempt)
        self.assertEqual(self.alert.call_count, 1)
        self.assertIn("오답 감시", self.alert.call_args.args[0])
        self.assertEqual(len(self.events(db, tick.FACT_WATCH_FAILED_ALERTED_EVENT)), 1)
        calls = len(self.client.called)
        for _ in range(3):
            self.check_row(db)["last_attempt_at"] = ago(hours=5)
            self.fw(db, view)
        self.assertEqual(len(self.client.called), calls)  # 3회 뒤에는 더 부르지 않는다
        self.assertEqual(self.alert.call_count, 1)

    def test_failed_attempt_still_records_spend(self):
        db, view = setup(self.root)
        self.client = ScriptedClient({m: "망가진 출력" for m, _, _ in FIXTURE})
        self.fw(db, view)
        self.assertEqual(self.check_row(db)["status"], "failed")
        ledger = [r for r in db.tables["spend_ledger"] if r["stage"] == "fact_check"]
        self.assertAlmostEqual(ledger[0]["cost_usd"], round(9 * 0.0002, 4))

    def test_api_error_records_reserved_amount_in_ledger_and_row(self):
        """작업 F(F4): api_error 로 끝난 호출의 예약액이 meter → 행 cost_usd → 원장까지 이어진다."""
        db, view = setup(self.root)
        script = {m: o for m, _, o in FIXTURE}
        script["홍길동 원장"] = RuntimeError("down")
        self.client = ScriptedClient(script)
        self.fw(db, view)
        row = self.check_row(db)
        answer = next(a for a in run.load_answers(str(Path(self.root) / SLUG / "results" / "runs" / RUN_ID))
                      if "홍길동 원장" in a["text"])
        bound = run._bound(answer, reference(), extract.extract_model())
        expected = round(8 * 0.0002 + bound, 4)
        ledger = [r for r in db.tables["spend_ledger"] if r["stage"] == "fact_check"]
        self.assertEqual(len(ledger), 1)
        self.assertAlmostEqual(ledger[0]["cost_usd"], expected)
        self.assertAlmostEqual(float(row["cost_usd"]), expected)
        self.assertEqual(row["status"], "failed")

    def test_crash_mid_run_counts_as_attempt(self):
        db, view = setup(self.root)
        with mock.patch.object(run, "run_check", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.fw(db, view)
        row = self.check_row(db)
        self.assertEqual((row["status"], row["attempts"]), ("pending", 1))
        self.fw(db, view)  # 1시간 안이면 다시 하지 않는다
        self.assertEqual(self.check_row(db)["attempts"], 1)
        row["last_attempt_at"] = ago(hours=2)
        self.fw(db, view)
        self.assertEqual((self.check_row(db)["status"], self.check_row(db)["attempts"]), ("done", 2))

    def test_retry_reuses_extracted_answers(self):
        db, view = setup(self.root)
        script = {m: o for m, _, o in FIXTURE}
        script["일요일 10:00"] = RuntimeError("down")
        self.client = ScriptedClient(script)
        self.fw(db, view)
        self.check_row(db)["last_attempt_at"] = ago(hours=2)
        self.client = fixture_client()
        self.fw(db, view)
        self.assertEqual(self.client.called, ["일요일 10:00"])
        self.assertEqual(self.check_row(db)["status"], "done")


class BudgetTest(Harness):
    def test_month_cap_one_dollar_blocks_and_records_event_once(self):
        db, view = setup(self.root)
        db.tables["spend_ledger"].append({"brand_slug": SLUG, "stage": "fact_check", "cost_usd": 1.0,
                                          "created_at": datetime.now(UTC).isoformat()})
        for _ in range(4):
            self.fw(db, view)
        self.assertIsNone(self.check_row(db))
        self.make_client.assert_not_called()
        blocked = self.events(db, tick.FACT_WATCH_BUDGET_EVENT)
        self.assertEqual([e["kind"] for e in blocked], [f"{tick.FACT_WATCH_BUDGET_EVENT}:{RUN_ID}"])

    def test_can_start_blocks(self):
        db, view = setup(self.root)
        db.tables["spend_ledger"].append({"brand_slug": SLUG, "stage": "geo", "cost_usd": 19.8,
                                          "created_at": datetime.now(UTC).isoformat()})
        for _ in range(3):
            self.fw(db, view)
        self.assertIsNone(self.check_row(db))
        self.assertEqual(len(self.events(db, tick.FACT_WATCH_BUDGET_EVENT)), 1)

    def test_unreadable_ledger_blocks(self):
        db, view = setup(self.root)
        db.fail = {"select:spend_ledger"}
        self.fw(db, view)
        self.assertIsNone(self.check_row(db))
        self.make_client.assert_not_called()

    def test_run_budget_is_min_of_half_dollar_and_month_left(self):
        db, view = setup(self.root)
        db.tables["spend_ledger"].append({"brand_slug": SLUG, "stage": "fact_check", "cost_usd": 0.7,
                                          "created_at": datetime.now(UTC).isoformat()})
        with mock.patch.object(run, "run_check", wraps=run.run_check) as spy:
            self.fw(db, view)
        self.assertAlmostEqual(spy.call_args.kwargs["budget_usd"], 0.3)
        self.assertEqual(spy.call_args.kwargs["max_calls"], 120)
        self.assertEqual(budget_guard.FACT_CHECK_MONTH_CAP_USD, 1.0)
        empty = CheckDb(spend_ledger=[{"brand_slug": SLUG, "stage": "geo", "cost_usd": 5.0,
                                       "created_at": datetime.now(UTC).isoformat()}])
        self.assertEqual(budget_guard.fact_check_left_usd(empty, SLUG, datetime.now(UTC)), 1.0)
        last_month = CheckDb(spend_ledger=[{"brand_slug": SLUG, "stage": "fact_check", "cost_usd": 1.0,
                                            "created_at": ago(days=40)}])
        self.assertEqual(budget_guard.fact_check_left_usd(last_month, SLUG, datetime.now(UTC)), 1.0)

    def test_existing_caps_unchanged(self):
        self.assertEqual((budget_guard.MEASURE_CAP_USD, budget_guard.CONTENT_BATCH_CAP_USD,
                          budget_guard.BRAND_MONTH_CAP_USD, budget_guard.DAILY_TOTAL_CAP_USD,
                          budget_guard.DAILY_UNAPPROVED_CAP_USD), (8.0, 5.0, 20.0, 100.0, 10.0))


class RecompareTest(Harness):
    def test_reference_change_rebuilds_findings_without_llm(self):
        db, view = setup(self.root)
        self.fw(db, view)
        self.assertEqual(contracts.wrong_count(self.check_row(db)["findings"]), 2)
        db.tables["brand_onboarding"][0]["operator_facts"] = {**FACTS, "phone": ["02-123-4567", "02-123-9999"]}
        self.make_client.side_effect = AssertionError("LLM 호출 금지")
        self.fw(db, view)
        row = self.check_row(db)
        self.assertEqual(contracts.wrong_count(row["findings"]), 1)
        self.assertEqual(row["reference_hash"], reference_hash(reference(**{**FACTS, "phone": ["02-123-4567",
                                                                                             "02-123-9999"]})))
        self.assertEqual(len([r for r in db.tables["spend_ledger"] if r["stage"] == "fact_check"]), 1)

    def test_comparator_version_change_rebuilds(self):
        db, view = setup(self.root)
        self.fw(db, view)
        row = self.check_row(db)
        for f in row["findings"]:
            f["comparator_version"] = "0"
        self.make_client.side_effect = AssertionError("LLM 호출 금지")
        self.fw(db, view)
        self.assertTrue(all(f["comparator_version"] == contracts.COMPARATOR_VERSION
                            for f in self.check_row(db)["findings"]))

    def test_comparator_bump_reverifies_stored_claims_with_new_rules(self):
        """작업 F: 대조 규칙 버전이 바뀌면 저장된 claims 를 답변 원문으로 다시 검증·대조한다(LLM 없이).
        옛 규칙(버전 1)에서 통과했던 '값이 인용문에 없는' 주장이 이번에는 value_not_in_quote 로 빠진다."""
        db, view = setup(self.root)
        self.fw(db, view)
        row = self.check_row(db)
        target = next(c for c in row["claims"] if c["field"] == "phone" and "02-123-4567" in c["quote"])
        target["raw_value"] = "02-123-4568"   # 옛 규칙에서 저장된, 잘못 옮겨 적은 값
        target["discard_reason"] = None
        for f in row["findings"]:
            f["comparator_version"] = "1"
        self.make_client.side_effect = AssertionError("LLM 호출 금지")
        self.fw(db, view)
        row = self.check_row(db)
        again = next(c for c in row["claims"] if c["claim_id"] == target["claim_id"])
        self.assertEqual(again["discard_reason"], "value_not_in_quote")
        self.assertTrue(all(f["comparator_version"] == contracts.COMPARATOR_VERSION for f in row["findings"]))
        self.assertEqual(len(self.events(db, "fact_watch.recompared")), 1)

    def test_same_reference_does_not_rewrite(self):
        db, view = setup(self.root)
        self.fw(db, view)
        writes = sum(1 for op in db.ops_log if op == ("upsert", "ai_fact_checks"))
        self.fw(db, view)
        self.assertEqual(sum(1 for op in db.ops_log if op == ("upsert", "ai_fact_checks")), writes)


class IsolationTest(Harness):
    def test_missing_table_is_quiet(self):
        """0027 미적용 DB: 표가 없다는 PostgREST 오류에도 tick 은 그대로 돈다."""
        db, view = setup(self.root)
        real_select = db.select

        def select(table, params=None):
            if table == "ai_fact_checks":
                raise RuntimeError('supabase select ai_fact_checks 실패 HTTP 404: {"code":"PGRST205",'
                                   '"message":"Could not find the table \'public.ai_fact_checks\'"}')
            return real_select(table, params)

        with mock.patch.object(db, "select", side_effect=select):
            self.fw(db, view)
            tick.tick_brand(tick.Ops(db), view)
        self.assertEqual(self.events(db, "tick.error"), [])
        self.make_client.assert_not_called()
        self.assertEqual(view.ops.get("next_action"), "paused")

    def test_exception_inside_fact_watch_does_not_break_tick_brand(self):
        db, view = setup(self.root)
        for target in ("load_check", "load_onboarding", "save_check"):
            with self.subTest(target=target), mock.patch.object(store, target, side_effect=RuntimeError("x")):
                view.ops.pop("next_action", None)
                tick.tick_brand(tick.Ops(db), view)
                self.assertEqual(view.ops.get("next_action"), "paused")
        with mock.patch.object(tick, "maybe_fact_watch", side_effect=RuntimeError("boom")):
            view.ops.pop("next_action", None)
            tick.tick_brand(tick.Ops(db), view)
        self.assertEqual(view.ops.get("next_action"), "paused")

    def test_maybe_fact_watch_never_raises(self):
        db, view = setup(self.root)
        for target, module in (("run_check", run), ("record_spend", budget_guard), ("save_check", store),
                               ("load_dismissed_keys", store)):
            with self.subTest(target=target), mock.patch.object(module, target, side_effect=RuntimeError("x")):
                db.tables["ai_fact_checks"] = []
                tick.maybe_fact_watch(tick.Ops(db), view)

    def test_spend_recorded_even_if_saving_row_fails(self):
        db, view = setup(self.root)
        real = store.save_check
        calls = []

        def save(db_, row):
            calls.append(row["status"])
            if len(calls) > 1:
                raise RuntimeError("db down")
            return real(db_, row)

        with mock.patch.object(store, "save_check", side_effect=save):
            tick.maybe_fact_watch(tick.Ops(db), view)
        self.assertEqual(calls, ["pending", "done"])
        self.assertEqual(len([r for r in db.tables["spend_ledger"] if r["stage"] == "fact_check"]), 1)

    def test_pending_row_write_failure_spends_nothing(self):
        db, view = setup(self.root)
        with mock.patch.object(store, "save_check", side_effect=RuntimeError("db down")):
            tick.maybe_fact_watch(tick.Ops(db), view)
        self.make_client.assert_not_called()
        self.assertEqual(db.tables["spend_ledger"], [])

    def test_dismissed_findings_do_not_raise_event(self):
        db, view = setup(self.root)
        self.fw(db, view)
        keys = store.wrong_keys(self.check_row(db)["findings"])
        db.tables["ai_fact_checks"] = []
        db.tables["ops_events"] = []
        db.tables["ai_fact_dismissals"] = [{"brand_slug": SLUG, "finding_key": k} for k in keys]
        self.fw(db, view)
        self.assertEqual(self.events(db, tick.FACT_WATCH_WRONG_EVENT), [])


if __name__ == "__main__":
    unittest.main()
