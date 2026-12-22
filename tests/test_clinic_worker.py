"""상시 일꾼·알림·예산 상한. 네트워크·실DB 없이 PostgREST 필터를 흉내 낸 대역으로 시험한다."""
from __future__ import annotations

import contextlib
import io
import json
import os
import plistlib
import signal
import smtplib
import ssl
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from audit_pipeline import run as audit_run
from ops import budget_guard, notify, tick, worker

ROOT = Path(__file__).resolve().parents[1]
UTC = timezone.utc
KST = timezone(timedelta(hours=9))


def _ts(value):
    text = str(value)
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    return datetime.fromisoformat(text)


def _split_top(text):
    parts, depth, cur = [], 0, ""
    for ch in text:
        if ch == "," and depth == 0:
            parts.append(cur)
            cur = ""
            continue
        depth += ch == "("
        depth -= ch == ")"
        cur += ch
    if cur:
        parts.append(cur)
    return parts


def _cmp(row_value, op, raw):
    if op == "is":
        assert raw == "null", raw
        return row_value is None
    if row_value is None:
        return False
    if op == "eq":
        return str(row_value) == raw
    if op == "in":
        return str(row_value) in _split_top(raw.strip("()"))
    if op in {"lt", "lte", "gte", "gt"}:
        a, b = _ts(row_value), _ts(raw)
        return {"lt": a < b, "lte": a <= b, "gte": a >= b, "gt": a > b}[op]
    raise AssertionError(f"FakeDb 가 모르는 연산: {op}")


def _match_expr(row, expr):
    """`or(a.eq.1,and(b.lt.2,c.is.null))` 또는 `col.op.value` 하나."""
    for logic, fn in (("or", any), ("and", all)):
        if expr.startswith(f"{logic}("):
            return fn(_match_expr(row, e) for e in _split_top(expr[len(logic) + 1:-1]))
    col, op, raw = expr.split(".", 2)
    return _cmp(row.get(col), op, raw)


class FakeDb:
    """OpsDb 대역 — 조건부 PATCH 를 한 문장(락 안)으로 처리해 PostgREST 의 원자성을 흉내 낸다."""

    def __init__(self, **tables):
        self.tables = {k: [dict(r) for r in v] for k, v in tables.items()}
        self.lock = threading.Lock()
        self.fail = set()  # {"select:spend_ledger", ...}
        self.after_select = None  # 경쟁 상황 재현용 훅

    def _rows(self, table):
        return self.tables.setdefault(table, [])

    def _check_fail(self, op, table):
        if f"{op}:{table}" in self.fail:
            raise RuntimeError(f"injected {op} {table}")

    @staticmethod
    def _match(row, params):
        for key, value in (params or {}).items():
            if key in {"select", "order", "limit", "offset"}:
                continue
            if key in {"or", "and"}:
                if not _match_expr(row, f"{key}{value}"):
                    return False
                continue
            op, raw = value.split(".", 1)
            if not _cmp(row.get(key), op, raw):
                return False
        return True

    def select(self, table, params=None):
        with self.lock:
            self._check_fail("select", table)
            rows = [dict(r) for r in self._rows(table) if self._match(r, params)]
            order = (params or {}).get("order")
            if order:
                col = order.split(".")[0]
                rows.sort(key=lambda r: str(r.get(col) or ""))
            limit = (params or {}).get("limit")
            if limit:
                rows = rows[: int(limit)]
        hook, self.after_select = self.after_select, None
        if hook:
            hook()
        return rows

    def insert(self, table, rows):
        with self.lock:
            self._check_fail("insert", table)
            out = []
            for row in rows:
                new = {"created_at": datetime.now(UTC).isoformat(), **row}
                self._rows(table).append(new)
                out.append(dict(new))
            return out

    def upsert(self, table, rows, on_conflict):
        with self.lock:
            self._check_fail("upsert", table)
            out = []
            for row in rows:
                hit = next((r for r in self._rows(table) if r.get(on_conflict) == row.get(on_conflict)), None)
                if hit:
                    hit.update(row)
                else:
                    hit = dict(row)
                    self._rows(table).append(hit)
                out.append(dict(hit))
            return out

    def delete(self, table, params):
        with self.lock:
            self._check_fail("delete", table)
            gone = [r for r in self._rows(table) if self._match(r, params)]
            self.tables[table] = [r for r in self._rows(table) if r not in gone]
            return [dict(r) for r in gone]

    def patch(self, table, params, data):
        with self.lock:
            self._check_fail("patch", table)
            hits = [r for r in self._rows(table) if self._match(r, params)]
            for row in hits:
                row.update(data)
            return [dict(r) for r in hits]


def reset_request(rid="r1", token="SECRET-TOKEN-abc", **extra):
    return {
        "id": rid, "brand_slug": "_account", "kind": "send_password_reset", "status": "pending",
        "payload": {"account_id": "a1", "email": "owner@clinic.example", "token": token},
        "attempts": 0, "claimed_at": None, "claimed_by": None, "retry_at": None,
        "created_at": datetime.now(UTC).isoformat(), **extra,
    }


def spend(slug, cost, at):
    return {"brand_slug": slug, "stage": "geo", "cost_usd": cost, "created_at": at.isoformat()}


class ClaimTests(unittest.TestCase):
    def test_two_workers_cannot_claim_same_request(self):
        db = FakeDb(ops_requests=[reset_request()])
        won_a = []

        # B 가 후보를 읽은 직후, 조건부 PATCH 전에 A 가 먼저 가져간다(실제 경쟁 창).
        db.after_select = lambda: won_a.extend(worker.claim_requests(db, "A"))
        won_b = worker.claim_requests(db, "B")

        self.assertEqual([r["id"] for r in won_a], ["r1"])
        self.assertEqual(won_b, [])
        row = db.tables["ops_requests"][0]
        self.assertEqual(row["claimed_by"], "A")
        self.assertEqual(row["status"], "running")
        self.assertEqual(row["attempts"], 1)
        self.assertIsNotNone(row["claimed_at"])

    def test_many_threads_produce_one_winner(self):
        db = FakeDb(ops_requests=[reset_request()])
        barrier = threading.Barrier(8)
        wins = []

        def go(n):
            barrier.wait()
            wins.extend(worker.claim_requests(db, f"w{n}"))

        threads = [threading.Thread(target=go, args=(n,)) for n in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(len(wins), 1)
        self.assertEqual(db.tables["ops_requests"][0]["attempts"], 1)

    def test_stale_claim_after_restart_is_reclaimed(self):
        old = (datetime.now(UTC) - timedelta(minutes=16)).isoformat()
        db = FakeDb(ops_requests=[reset_request(status="running", claimed_at=old, claimed_by="dead", attempts=1)])
        won = worker.claim_requests(db, "new")
        self.assertEqual([r["id"] for r in won], ["r1"])
        self.assertEqual(db.tables["ops_requests"][0]["claimed_by"], "new")
        self.assertEqual(db.tables["ops_requests"][0]["attempts"], 2)

    def test_fresh_claim_is_not_reclaimed(self):
        recent = (datetime.now(UTC) - timedelta(minutes=14)).isoformat()
        db = FakeDb(ops_requests=[reset_request(status="running", claimed_at=recent, claimed_by="alive", attempts=1)])
        self.assertEqual(worker.claim_requests(db, "new"), [])
        self.assertEqual(db.tables["ops_requests"][0]["claimed_by"], "alive")

    def test_long_running_handler_keeps_its_claim_alive(self):
        old = (datetime.now(UTC) - timedelta(minutes=16)).isoformat()
        db = FakeDb(ops_requests=[reset_request(status="running", claimed_at=old, claimed_by="me", attempts=1)])
        worker.renew_claims(db, "me", ["r1"])
        self.assertEqual(worker.claim_requests(db, "other"), [])

    def test_claim_respects_limit_and_ignores_other_kinds(self):
        rows = [reset_request(f"r{i}") for i in range(7)]
        rows.append({**reset_request("audit"), "kind": "run_audit"})
        db = FakeDb(ops_requests=rows)
        self.assertEqual(len(worker.claim_requests(db, "A", limit=5)), 5)
        audit = next(r for r in db.tables["ops_requests"] if r["id"] == "audit")
        self.assertEqual(audit["status"], "pending")

    def test_retry_waits_until_retry_at(self):
        later = (datetime.now(UTC) + timedelta(minutes=5)).isoformat()
        db = FakeDb(ops_requests=[reset_request(retry_at=later, attempts=1)])
        self.assertEqual(worker.claim_requests(db, "A"), [])

    def test_db_failure_midway_returns_rows_already_won(self):
        db = FakeDb(ops_requests=[reset_request("r1"), reset_request("r2"), reset_request("r3")])
        real_patch = db.patch
        calls = []

        def flaky(table, params, data):
            calls.append(params["id"])
            if len(calls) == 2:
                raise RuntimeError("DB 끊김")
            return real_patch(table, params, data)

        with mock.patch.object(db, "patch", side_effect=flaky):
            won = worker.claim_requests(db, "A")
        self.assertEqual([r["id"] for r in won], ["r1"])
        self.assertEqual(len(calls), 2, "실패 뒤에는 더 시도하지 않는다")
        rows = {r["id"]: r for r in db.tables["ops_requests"]}
        self.assertEqual(rows["r2"]["status"], "pending")
        self.assertEqual(rows["r3"]["status"], "pending")

    def test_exclude_ids_are_not_reclaimed_and_do_not_use_up_the_limit(self):
        old = (datetime.now(UTC) - timedelta(minutes=30)).isoformat()
        db = FakeDb(ops_requests=[
            reset_request("live", status="running", claimed_at=old, claimed_by="me", attempts=1,
                          created_at="2026-01-01T00:00:00+00:00"),
            reset_request("next"),
        ])
        won = worker.claim_requests(db, "me", limit=1, exclude_ids={"live"})
        self.assertEqual([r["id"] for r in won], ["next"])
        live = next(r for r in db.tables["ops_requests"] if r["id"] == "live")
        self.assertEqual(live["attempts"], 1)
        self.assertEqual(live["claimed_at"], old)

    def test_kind_without_handler_stays_pending_and_logs_at_most_hourly(self):
        # process_inquiries 에 핸들러가 생겼으므로, 아직 등록되지 않은 종류를 흉내 낸다.
        patcher = mock.patch.object(
            worker, "HANDLERS", {k: v for k, v in worker.HANDLERS.items() if k != "process_inquiries"})
        patcher.start()
        self.addCleanup(patcher.stop)
        db = FakeDb(ops_requests=[{**reset_request("x"), "kind": "process_inquiries", "brand_slug": "c_1"}])
        self.assertEqual(worker.claim_requests(db, "A"), [])
        logged = {}
        with mock.patch.object(worker, "log") as log:
            worker.log_unhandled(db, logged, 1000.0)
            worker.log_unhandled(db, logged, 1000.0 + 3599)
            self.assertEqual(log.call_count, 1)
            worker.log_unhandled(db, logged, 1000.0 + 3601)
            self.assertEqual(log.call_count, 2)
        row = db.tables["ops_requests"][0]
        self.assertEqual(row["status"], "pending")
        self.assertEqual(row["attempts"], 0)


class LoopTests(unittest.TestCase):
    def _stop_after(self, n):
        calls = {"n": 0}

        def stop():
            calls["n"] += 1
            return calls["n"] > n
        return stop

    def _run(self, db, polls=6, **kw):
        kw.setdefault("tick_fn", lambda: None)
        worker.run_loop(db, poll_seconds=0.01, stop=self._stop_after(polls), worker_id="host:1", **kw)

    def test_loop_survives_handler_exception(self):
        db = FakeDb(ops_requests=[reset_request("bad"), reset_request("good")])
        seen = []

        def handler(_db, req):
            seen.append(req["id"])
            if req["id"] == "bad":
                raise ValueError("boom")
            return {"ok": True}

        with mock.patch.dict(worker.HANDLERS, {"send_password_reset": handler}):
            self._run(db)
        rows = {r["id"]: r for r in db.tables["ops_requests"]}
        self.assertIn("bad", seen)
        self.assertEqual(rows["good"]["status"], "done")
        self.assertEqual(rows["bad"]["status"], "pending")  # 재시도 대기
        self.assertEqual(rows["bad"]["attempts"], 1)
        self.assertIsNotNone(rows["bad"]["retry_at"])

    def test_loop_survives_db_outage_and_beats_when_back(self):
        db = FakeDb(ops_requests=[])
        db.fail = {"select:ops_requests", "upsert:worker_heartbeat"}
        self._run(db)  # 예외 없이 끝나야 한다
        db.fail = set()
        self._run(db)
        self.assertEqual(db.tables["worker_heartbeat"][0]["worker_id"], "host")

    def test_loop_survives_tick_exception(self):
        db = FakeDb(ops_requests=[reset_request("r1")])
        with mock.patch.dict(worker.HANDLERS, {"send_password_reset": lambda _d, _r: {}}):
            self._run(db, tick_fn=mock.Mock(side_effect=RuntimeError("tick 폭발")))
        self.assertEqual(db.tables["ops_requests"][0]["status"], "done")

    def test_slow_tick_does_not_stall_queue_or_start_double_work(self):
        db = FakeDb(ops_requests=[reset_request("r1")])
        release = threading.Event()
        started = []

        def slow_tick():
            started.append(1)
            release.wait(5)

        with mock.patch.dict(worker.HANDLERS, {"send_password_reset": lambda _d, _r: {}}):
            done = threading.Event()

            def stop():
                # 큐가 처리된 뒤에도 몇 번 더 돌아 tick 이 겹치는지 본다.
                row = db.tables["ops_requests"][0]
                if row["status"] == "done":
                    if done.is_set():
                        return True
                    done.set()
                    time.sleep(0.05)
                return False

            t = threading.Thread(target=worker.run_loop, args=(db,), kwargs=dict(
                poll_seconds=0.01, stop=stop, worker_id="host:1", tick_fn=slow_tick,
                tick_every=0.0, shutdown_grace=0.1))
            t.start()
            t.join(5)
            alive = t.is_alive()
            release.set()
            t.join(5)
        self.assertFalse(alive, "느린 tick 이 대기열 처리를 막았다")
        self.assertEqual(len(started), 1, "이전 tick 이 끝나기 전에 다음 tick 이 시작됐다")

    def _run_with_live_handler(self, db, body):
        """핸들러가 살아 있는 동안 body() 를 실행하고, 루프를 끝낸 뒤 실행 횟수를 돌려준다."""
        release, started, finished = threading.Event(), threading.Event(), threading.Event()
        runs = []

        def handler(_db, req):
            runs.append(req["id"])
            started.set()
            release.wait(5)
            return {}

        def stop():
            return finished.is_set()

        with mock.patch.dict(worker.HANDLERS, {"send_password_reset": handler}):
            t = threading.Thread(target=worker.run_loop, args=(db,), kwargs=dict(
                poll_seconds=0.01, stop=stop, worker_id="host:1", tick_fn=lambda: None,
                tick_every=3600.0, shutdown_grace=5.0), daemon=True)
            t.start()
            try:
                self.assertTrue(started.wait(5))
                body()
                time.sleep(0.1)  # 루프가 몇 바퀴 더 돈다
            finally:
                finished.set()
                release.set()
                t.join(5)
        return runs

    @staticmethod
    def _age_claim(db, minutes=30):
        with db.lock:
            db.tables["ops_requests"][0]["claimed_at"] = (datetime.now(UTC) - timedelta(minutes=minutes)).isoformat()

    def test_live_request_survives_long_sleep_or_outage(self):
        # 맥 잠자기·긴 DB 장애 직후: 살아 있는 핸들러의 선점이 15분을 넘긴 상태.
        db = FakeDb(ops_requests=[reset_request()])
        runs = self._run_with_live_handler(db, lambda: self._age_claim(db))
        row = db.tables["ops_requests"][0]
        self.assertEqual(runs, ["r1"])
        self.assertEqual(row["attempts"], 1)
        self.assertEqual(row["status"], "done")

    def test_claim_is_renewed_before_claiming_again(self):
        db = FakeDb(ops_requests=[reset_request()])
        renewed_at = []
        real_claim = worker.claim_requests
        claims = []

        def first_only(*args, **kwargs):  # 재선점이 아니라 연장으로 시각이 바뀌는지만 본다
            claims.append(1)
            return real_claim(*args, **kwargs) if len(claims) == 1 else []

        def body():
            self._age_claim(db)
            time.sleep(0.05)
            renewed_at.append(_ts(db.tables["ops_requests"][0]["claimed_at"]))

        with mock.patch.object(worker, "claim_requests", side_effect=first_only):
            self._run_with_live_handler(db, body)
        self.assertGreater(renewed_at[0], datetime.now(UTC) - timedelta(minutes=1))

    def test_no_new_claims_while_renewal_fails(self):
        db = FakeDb(ops_requests=[reset_request("r1")])
        with mock.patch.object(worker, "claim_requests", wraps=worker.claim_requests) as claim, \
                mock.patch.object(worker, "renew_claims", side_effect=RuntimeError("DB 끊김")):
            seen = []

            def body():
                claim.reset_mock()
                time.sleep(0.05)
                seen.append(claim.call_count)

            runs = self._run_with_live_handler(db, body)
        self.assertEqual(seen, [0], "연장 실패 중에는 선점하지 않는다")
        self.assertEqual(runs, ["r1"])

    def test_in_flight_id_returned_by_claim_is_not_executed_twice(self):
        db = FakeDb(ops_requests=[reset_request()])
        real_claim = worker.claim_requests

        def replay(_db, wid, limit=5, exclude_ids=()):
            if exclude_ids:
                return [dict(db.tables["ops_requests"][0])]
            return real_claim(_db, wid, limit, exclude_ids=exclude_ids)

        with mock.patch.object(worker, "claim_requests", side_effect=replay):
            runs = self._run_with_live_handler(db, lambda: None)
        self.assertEqual(runs, ["r1"])

    def test_sigterm_stops_loop_cleanly(self):
        previous = signal.getsignal(signal.SIGTERM)
        try:
            stop_event = worker.install_signal_handlers()
            self.assertFalse(stop_event.is_set())
            os.kill(os.getpid(), signal.SIGTERM)
            deadline = time.time() + 2
            while not stop_event.is_set() and time.time() < deadline:
                time.sleep(0.01)
            self.assertTrue(stop_event.is_set())
            db = FakeDb(ops_requests=[reset_request()])
            worker.run_loop(db, poll_seconds=0.01, stop=stop_event.is_set, worker_id="h:1", tick_fn=lambda: None)
            self.assertEqual(db.tables["ops_requests"][0]["status"], "pending")
        finally:
            signal.signal(signal.SIGTERM, previous)
            signal.signal(signal.SIGINT, signal.default_int_handler)

    def test_beat_upserts_heartbeat(self):
        db = FakeDb()
        worker.beat(db, "host")
        worker.beat(db, "host")
        rows = db.tables["worker_heartbeat"]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["worker_id"], "host")
        self.assertIsNotNone(_ts(rows[0]["last_seen_at"]))


class PasswordResetTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.dict(os.environ, {"CLINIC_APP_URL": "https://app.example/"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def _process(self, db, wid="w:1"):
        for req in worker.claim_requests(db, wid):
            worker.process_request(db, wid, req)

    def test_success_sends_link_and_nulls_token(self):
        db = FakeDb(ops_requests=[reset_request()])
        with mock.patch.object(worker.notify, "send_customer_mail", return_value=True) as send:
            self._process(db)
        send.assert_called_once()
        to, template, ctx = send.call_args.args
        self.assertEqual((to, template), ("owner@clinic.example", "password_reset"))
        self.assertEqual(ctx["url"], "https://app.example/reset-password?token=SECRET-TOKEN-abc")
        row = db.tables["ops_requests"][0]
        self.assertEqual(row["status"], "done")
        self.assertIn("token", row["payload"])
        self.assertIsNone(row["payload"]["token"])
        self.assertEqual(row["payload"]["email"], "owner@clinic.example")

    def test_retries_three_times_then_fails_and_nulls_token(self):
        db = FakeDb(ops_requests=[reset_request()])
        with mock.patch.object(worker.notify, "send_customer_mail", return_value=False) as send:
            for expected in (1, 2):
                self._process(db)
                row = db.tables["ops_requests"][0]
                self.assertEqual(row["status"], "pending", expected)
                self.assertEqual(row["payload"]["token"], "SECRET-TOKEN-abc")
                row["retry_at"] = None  # 재시도 대기 시간 건너뜀
            self._process(db)
            self._process(db)  # 더 시도하지 않는다
        row = db.tables["ops_requests"][0]
        self.assertEqual(send.call_count, 3)
        self.assertEqual(row["status"], "failed")
        self.assertIsNone(row["payload"]["token"])

    def test_crash_on_last_attempt_still_nulls_token(self):
        old = (datetime.now(UTC) - timedelta(minutes=20)).isoformat()
        db = FakeDb(ops_requests=[reset_request(status="running", claimed_at=old, claimed_by="dead", attempts=3)])
        with mock.patch.object(worker.notify, "send_customer_mail", return_value=True) as send:
            self._process(db)
        send.assert_not_called()
        row = db.tables["ops_requests"][0]
        self.assertEqual(row["status"], "failed")
        self.assertIsNone(row["payload"]["token"])

    def test_expired_token_is_not_mailed(self):
        old = (datetime.now(UTC) - timedelta(hours=2)).isoformat()
        db = FakeDb(ops_requests=[reset_request(created_at=old)])
        with mock.patch.object(worker.notify, "send_customer_mail", return_value=True) as send:
            self._process(db)
        send.assert_not_called()
        row = db.tables["ops_requests"][0]
        self.assertEqual(row["status"], "failed")
        self.assertIsNone(row["payload"]["token"])

    def test_missing_app_url_does_not_send_a_broken_link(self):
        db = FakeDb(ops_requests=[reset_request()])
        with mock.patch.dict(os.environ, {"CLINIC_APP_URL": ""}), \
                mock.patch.object(worker.notify, "send_customer_mail", return_value=True) as send:
            self._process(db)
        send.assert_not_called()
        self.assertEqual(db.tables["ops_requests"][0]["status"], "pending")

    def test_token_never_appears_in_events_logs_or_results(self):
        db = FakeDb(ops_requests=[reset_request("ok"), reset_request("boom"), reset_request("no")])
        out = io.StringIO()

        calls = []

        def fake_send(_to, _template, ctx):
            # 요청 순서대로: 성공 → 예외(링크 포함) → 실패
            calls.append(ctx["url"])
            if len(calls) == 2:
                raise RuntimeError(f"SMTP refused {ctx['url']}")
            return len(calls) == 1

        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out), \
                mock.patch.object(worker.notify, "send_customer_mail", side_effect=fake_send):
            self._process(db)
        self.assertEqual(len(calls), 3)
        rows = {r["id"]: r for r in db.tables["ops_requests"]}
        finished = json.dumps(rows["ok"], ensure_ascii=False)
        self.assertNotIn("SECRET-TOKEN-abc", finished)
        self.assertNotIn("SECRET-TOKEN-abc", json.dumps(rows["boom"].get("result"), ensure_ascii=False))
        self.assertNotIn("SECRET-TOKEN-abc", json.dumps(db.tables.get("ops_events", []), ensure_ascii=False))
        self.assertNotIn("SECRET-TOKEN-abc", out.getvalue())
        self.assertIn("[redacted]", out.getvalue())  # 스크럽이 실제로 동작했는지


class BudgetGuardTests(unittest.TestCase):
    NOW = datetime(2026, 11, 5, 3, 0, tzinfo=UTC)  # KST 11/5 12:00

    def test_blocks_when_measure_cap_exceeded(self):
        db = FakeDb(spend_ledger=[])
        ok, reason = budget_guard.can_start(db, "c_1", 8.01, self.NOW)
        self.assertFalse(ok)
        self.assertIn("8", reason)
        self.assertEqual(budget_guard.can_start(db, "c_1", 8.0, self.NOW), (True, ""))

    def test_second_measure_blocked_only_above_12_spent(self):
        """상한 비교는 초과(>)다. 원장 $12 + 예상 $8 = 정확히 $20 은 통과한다."""
        at_limit = FakeDb(spend_ledger=[spend("c_1", 12, self.NOW)])
        self.assertEqual(budget_guard.can_start(at_limit, "c_1", 8.0, self.NOW), (True, ""))
        over = FakeDb(spend_ledger=[spend("c_1", 12.01, self.NOW)])
        ok, reason = budget_guard.can_start(over, "c_1", 8.0, self.NOW)
        self.assertFalse(ok)
        self.assertIn("20", reason)

    def test_blocks_when_brand_month_cap_exceeded(self):
        db = FakeDb(spend_ledger=[spend("c_1", 14, self.NOW), spend("other", 50, self.NOW)])
        self.assertFalse(budget_guard.can_start(db, "c_1", 6.01, self.NOW)[0])
        self.assertTrue(budget_guard.can_start(db, "c_1", 6.0, self.NOW)[0])

    def test_blocks_when_daily_total_cap_exceeded(self):
        db = FakeDb(spend_ledger=[spend("a", 50, self.NOW), spend("b", 47, self.NOW)])
        ok, reason = budget_guard.can_start(db, "c_1", 3.01, self.NOW)
        self.assertFalse(ok)
        self.assertIn("100", reason)
        self.assertTrue(budget_guard.can_start(db, "c_1", 3.0, self.NOW)[0])

    def test_daily_cap_reads_env(self):
        db = FakeDb(spend_ledger=[spend("a", 5, self.NOW)])
        with mock.patch.dict(os.environ, {"DAILY_TOTAL_CAP_USD": "6"}):
            self.assertFalse(budget_guard.can_start(db, "c_1", 2, self.NOW)[0])
        with mock.patch.dict(os.environ, {"DAILY_TOTAL_CAP_USD": "garbage"}):
            self.assertTrue(budget_guard.can_start(db, "c_1", 2, self.NOW)[0])

    def test_month_cap_reads_env(self):
        db = FakeDb(spend_ledger=[spend("c_1", 19.95, self.NOW)])
        self.assertFalse(budget_guard.can_start(db, "c_1", 8, self.NOW)[0])
        with mock.patch.dict(os.environ, {"BRAND_MONTH_CAP_USD": "30"}):
            ok, reason = budget_guard.can_start(db, "c_1", 8, self.NOW)
            self.assertTrue(ok, reason)
            over = FakeDb(spend_ledger=[spend("c_1", 22.01, self.NOW)])
            ok, reason = budget_guard.can_start(over, "c_1", 8, self.NOW)
            self.assertFalse(ok)
            self.assertIn("$30", reason)
        with mock.patch.dict(os.environ, {"BRAND_MONTH_CAP_USD": "garbage"}):
            self.assertFalse(budget_guard.can_start(db, "c_1", 8, self.NOW)[0])

    def test_kst_day_boundary(self):
        # KST 11/5 00:30 = UTC 11/4 15:30. UTC 로는 같은 날이지만 KST 로는 어제인 지출.
        now = datetime(2026, 11, 4, 15, 30, tzinfo=UTC)
        yesterday_kst = datetime(2026, 11, 4, 14, 59, tzinfo=UTC)
        today_kst = datetime(2026, 11, 4, 15, 0, tzinfo=UTC)
        db = FakeDb(spend_ledger=[spend("a", 95, yesterday_kst)])
        self.assertTrue(budget_guard.can_start(db, "c_1", 8, now)[0])
        db = FakeDb(spend_ledger=[spend("a", 95, today_kst)])
        self.assertFalse(budget_guard.can_start(db, "c_1", 8, now)[0])

    def test_kst_month_boundary(self):
        # KST 12/1 00:10 = UTC 11/30 15:10.
        now = datetime(2026, 11, 30, 15, 10, tzinfo=UTC)
        last_month_kst = datetime(2026, 11, 30, 14, 59, tzinfo=UTC)
        this_month_kst = datetime(2026, 11, 30, 15, 0, tzinfo=UTC)
        db = FakeDb(spend_ledger=[spend("c_1", 19, last_month_kst)])
        self.assertTrue(budget_guard.can_start(db, "c_1", 8, now)[0])
        db = FakeDb(spend_ledger=[spend("c_1", 19, this_month_kst)])
        self.assertFalse(budget_guard.can_start(db, "c_1", 8, now)[0])

    def test_fails_closed_when_ledger_unreadable(self):
        db = FakeDb(spend_ledger=[])
        db.fail = {"select:spend_ledger"}
        ok, reason = budget_guard.can_start(db, "c_1", 1, self.NOW)
        self.assertFalse(ok)
        self.assertTrue(reason)

    def test_fails_closed_on_garbage_rows_and_full_page(self):
        db = FakeDb(spend_ledger=[spend("c_1", "not-a-number", self.NOW)])
        self.assertFalse(budget_guard.can_start(db, "c_1", 1, self.NOW)[0])
        db = FakeDb(spend_ledger=[spend("c_1", 0.0001, self.NOW) for _ in range(budget_guard.PAGE_LIMIT)])
        self.assertFalse(budget_guard.can_start(db, "c_1", 1, self.NOW)[0])

    def test_rejects_invalid_estimate(self):
        db = FakeDb(spend_ledger=[])
        for bad in (-1, float("nan"), float("inf")):
            self.assertFalse(budget_guard.can_start(db, "c_1", bad, self.NOW)[0], bad)

    def test_numeric_strings_from_postgrest_are_summed(self):
        db = FakeDb(spend_ledger=[spend("c_1", "14.0000", self.NOW)])
        self.assertFalse(budget_guard.can_start(db, "c_1", 6.5, self.NOW)[0])

    def test_record_spend(self):
        db = FakeDb(spend_ledger=[])
        budget_guard.record_spend(db, "c_1", "geo", 1.23456)
        budget_guard.record_spend(db, "c_1", "geo", 0)
        rows = db.tables["spend_ledger"]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["brand_slug"], "c_1")
        self.assertEqual(rows[0]["stage"], "geo")
        self.assertAlmostEqual(rows[0]["cost_usd"], 1.2346)
        with self.assertRaises(ValueError):
            budget_guard.record_spend(db, "c_1", "geo", -1)


class TickWiringTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(tick, "check_prompts_csv", return_value=(True, ""))  # 30개 검사는 test_clinic_tick 에서
        patcher.start()
        self.addCleanup(patcher.stop)
        for patcher in (
            mock.patch.object(tick, "evaluate_gate", return_value=tick.gate.GateResult(True, [])),  # test_gate 에서
            mock.patch.object(tick, "mail_results_ready"),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.object(tick, "BRANDS_DIR", self.tmp.name)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.makedirs(os.path.join(self.tmp.name, "c_ab12cd34"))

    def _view(self, db, **ops):
        row = {"brand_slug": "c_ab12cd34", "max_cost_usd": 8, "max_calls": 180, **ops}
        db.tables.setdefault("brand_ops", []).append(row)
        onboarding = {"brand_slug": "c_ab12cd34", "status": "audit_ready", "version": 1, "display_name": "예시의원"}
        db.tables.setdefault("brand_onboarding", []).append(dict(onboarding))
        return tick.BrandView(
            slug="c_ab12cd34",
            onboarding=onboarding,
            brand=None, ops=dict(row),
        )

    def _patches(self, outcome=None):
        return [
            mock.patch.object(tick, "export_caches", return_value=(True, "")),
            mock.patch.object(tick, "publish_run", return_value=(True, "")),
            mock.patch.object(audit_run, "_resolve_effective_config_snapshot", return_value={}),
            mock.patch.object(audit_run, "_run_geo", return_value=outcome or {
                "ok": True, "run_id": "20261105-000000-000000-c", "cost": 2.5, "error": ""}),
            mock.patch.object(tick.notify, "alert_operator", return_value=True),
        ]

    def _with(self, patches):
        ctx = contextlib.ExitStack()
        mocks = [ctx.enter_context(p) for p in patches]
        self.addCleanup(ctx.close)
        return mocks

    def test_blocked_cycle_sets_reason_alerts_once_and_is_not_a_failure(self):
        now = datetime.now(UTC)
        db = FakeDb(spend_ledger=[spend("c_ab12cd34", 19, now)])
        view = self._view(db)
        _e, _p, _s, geo, alert = self._with(self._patches())
        ops = tick.Ops(db)

        self.assertFalse(tick.execute_cycle(ops, view, mode="fresh", reason="t"))
        self.assertFalse(tick.execute_cycle(ops, view, mode="fresh", reason="t"))

        geo.assert_not_called()
        self.assertEqual(alert.call_count, 1)
        self.assertEqual(view.ops["next_action"], "budget_blocked")
        self.assertIn("20", view.ops["next_action_note"])
        self.assertFalse(view.ops.get("consecutive_failures"))
        self.assertFalse(view.ops.get("blocked_reason"))

    def test_can_start_uses_configured_cost_limit_as_estimate(self):
        db = FakeDb(spend_ledger=[])
        view = self._view(db, max_cost_usd=30)
        _e, _p, _s, geo, alert = self._with(self._patches())
        self.assertFalse(tick.execute_cycle(tick.Ops(db), view, mode="fresh", reason="t"))
        geo.assert_not_called()
        alert.assert_called_once()

    def test_ledger_outage_blocks_cycle(self):
        db = FakeDb(spend_ledger=[])
        db.fail = {"select:spend_ledger"}
        view = self._view(db)
        _e, _p, _s, geo, _a = self._with(self._patches())
        self.assertFalse(tick.execute_cycle(tick.Ops(db), view, mode="fresh", reason="t"))
        geo.assert_not_called()
        self.assertEqual(view.ops["next_action"], "budget_blocked")

    def test_success_records_actual_cost(self):
        db = FakeDb(spend_ledger=[])
        view = self._view(db)
        self._with(self._patches())
        self.assertTrue(tick.execute_cycle(tick.Ops(db), view, mode="fresh", reason="t"))
        rows = db.tables["spend_ledger"]
        self.assertEqual(len(rows), 1)
        self.assertAlmostEqual(rows[0]["cost_usd"], 2.5)

    def test_failed_cycle_still_records_cost(self):
        db = FakeDb(spend_ledger=[])
        view = self._view(db)
        self._with(self._patches({"ok": False, "run_id": "r", "cost": 1.5, "error": "x"}))
        self.assertFalse(tick.execute_cycle(tick.Ops(db), view, mode="fresh", reason="t"))
        self.assertAlmostEqual(db.tables["spend_ledger"][0]["cost_usd"], 1.5)
        self.assertEqual(view.ops["consecutive_failures"], 1)

    def test_ledger_write_failure_alerts_but_cycle_continues(self):
        db = FakeDb(spend_ledger=[])
        db.fail = {"insert:spend_ledger"}
        view = self._view(db)
        _e, publish, _s, _g, alert = self._with(self._patches())
        self.assertTrue(tick.execute_cycle(tick.Ops(db), view, mode="fresh", reason="t"))
        publish.assert_called_once()
        alert.assert_called_once()

    def test_held_brand_lock_prevents_double_work(self):
        db = FakeDb(spend_ledger=[])
        view = self._view(db)
        export, _p, _s, geo, _a = self._with(self._patches())
        with audit_run._brand_lock(view.brand_dir) as acquired:
            self.assertTrue(acquired)
            self.assertFalse(tick.execute_cycle(tick.Ops(db), view, mode="fresh", reason="t"))
        geo.assert_not_called()
        export.assert_not_called()
        self.assertEqual(db.tables["spend_ledger"], [])
        self.assertEqual(view.ops["next_action"], "auditing")
        # 60초마다 도는 일꾼이 ops_events 를 쌓지 않는다.
        self.assertEqual([e for e in db.tables.get("ops_events", []) if e["kind"] == "cycle.start"], [])

    def test_failed_brand_is_not_retried_every_minute(self):
        db = FakeDb(spend_ledger=[])
        view = self._view(db, consecutive_failures=1, last_failure_at=datetime.now(UTC).isoformat())
        with mock.patch.object(tick, "execute_cycle") as cycle, \
                mock.patch.object(tick, "local_unpublished_run", return_value=""):
            tick.tick_brand(tick.Ops(db), view)
        cycle.assert_not_called()
        self.assertEqual(view.ops["next_action"], "retry_wait")

        view.ops["last_failure_at"] = (datetime.now(UTC) - timedelta(minutes=61)).isoformat()
        with mock.patch.object(tick, "execute_cycle") as cycle, \
                mock.patch.object(tick, "local_unpublished_run", return_value=""):
            tick.tick_brand(tick.Ops(db), view)
        cycle.assert_called_once()

    def test_failed_generate_is_not_retried_every_minute(self):
        db = FakeDb()
        view = self._view(db, consecutive_failures=1, last_failure_at=datetime.now(UTC).isoformat())
        view.onboarding["status"] = "generating"
        with mock.patch.object(tick, "run_generate") as generate:
            tick.tick_brand(tick.Ops(db), view)
        generate.assert_not_called()

    # ---- 생성 단계: 예산 게이트·원장·질문 준비 메일 ----

    def _generate_view(self, db, brand_dir, **ops):
        view = self._view(db, **ops)
        view.onboarding["status"] = "generating"
        patcher = mock.patch.object(tick, "BRANDS_DIR", str(Path(brand_dir).parent))
        patcher.start()
        self.addCleanup(patcher.stop)
        view.slug = Path(brand_dir).name
        return view

    def _fake_generate(self, brand_dir, *, ok=True, cost=0.71, reused=False, started=True, finished=True):
        def fake(args, *, cwd, timeout):
            self.generate_args = args
            invocation = args[args.index("--invocation-id") + 1]
            if started:
                (Path(brand_dir) / "prompt_generation_attempt.json").write_text(
                    json.dumps({"generation_invocation_id": invocation}), encoding="utf-8")
            if started and finished:
                (Path(brand_dir) / "prompt_generation_invocation.json").write_text(json.dumps({
                    "generation_invocation_id": invocation, "status": "success" if ok else "failed",
                    "reused": reused, "cost_usd": 0.0 if reused else cost}), encoding="utf-8")
            return ok, "" if ok else "02 실패"
        return fake

    def _brand_dir(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = Path(tmp.name) / "c_ab12cd34"
        path.mkdir()
        return path

    def test_generate_is_budget_gated_and_never_starts_over_cap(self):
        db = FakeDb(spend_ledger=[{"brand_slug": "c_ab12cd34", "stage": "geo", "cost_usd": 19.5,
                                   "created_at": datetime.now(UTC).isoformat()}])
        view = self._generate_view(db, self._brand_dir())
        with mock.patch.object(tick, "run_cmd") as run, \
                mock.patch.object(tick.notify, "alert_operator", return_value=True):
            tick.tick_brand(tick.Ops(db), view)
        run.assert_not_called()
        self.assertEqual(view.ops["next_action"], "budget_blocked", "다음 안내가 막힘 사유를 덮어쓰면 안 된다")

    def test_generate_records_reported_cost_and_mails_customer(self):
        brand_dir = self._brand_dir()
        db = FakeDb(spend_ledger=[], accounts=[{"brand_slug": "c_ab12cd34", "email": "owner@clinic.example"}])
        view = self._generate_view(db, brand_dir)
        with mock.patch.object(tick, "run_cmd", self._fake_generate(brand_dir)), \
                mock.patch.dict(os.environ, {"CLINIC_APP_URL": "https://app.example/"}), \
                mock.patch.object(tick.notify, "send_customer_mail", return_value=True) as mail:
            self.assertTrue(tick.run_generate(tick.Ops(db), view))
        self.assertIn("--budget-usd", self.generate_args)
        self.assertEqual([(r["stage"], r["cost_usd"]) for r in db.tables["spend_ledger"]], [("generate", 0.71)])
        mail.assert_called_once_with("owner@clinic.example", "prompts_ready", {
            "clinic_name": "예시의원", "url": "https://app.example/c_ab12cd34/prompts"})

    def test_generate_cache_hit_records_nothing(self):
        brand_dir = self._brand_dir()
        db = FakeDb(spend_ledger=[])
        view = self._generate_view(db, brand_dir)
        with mock.patch.object(tick, "run_cmd", self._fake_generate(brand_dir, reused=True)), \
                mock.patch.object(tick.notify, "send_customer_mail", return_value=True):
            tick.run_generate(tick.Ops(db), view)
        self.assertEqual(db.tables["spend_ledger"], [])

    def test_failed_generate_still_records_spend_and_sends_no_mail(self):
        brand_dir = self._brand_dir()
        db = FakeDb(spend_ledger=[], accounts=[{"brand_slug": "c_ab12cd34", "email": "owner@clinic.example"}])
        view = self._generate_view(db, brand_dir)
        with mock.patch.object(tick, "run_cmd", self._fake_generate(brand_dir, ok=False, cost=0.4)), \
                mock.patch.object(tick.notify, "alert_operator", return_value=True), \
                mock.patch.object(tick.notify, "send_customer_mail", return_value=True) as mail:
            self.assertFalse(tick.run_generate(tick.Ops(db), view))
        self.assertEqual([r["cost_usd"] for r in db.tables["spend_ledger"]], [0.4])
        mail.assert_not_called()
        self.assertEqual(view.ops["consecutive_failures"], 1)

    def test_killed_generate_charges_the_hard_cap(self):
        """02 가 시작했는데 비용 기록이 없으면(타임아웃 등) 쓴 돈을 모른다 — 하드캡만큼 잡는다."""
        brand_dir = self._brand_dir()
        db = FakeDb(spend_ledger=[])
        view = self._generate_view(db, brand_dir)
        with mock.patch.object(tick, "run_cmd", self._fake_generate(brand_dir, ok=False, finished=False)), \
                mock.patch.object(tick.notify, "alert_operator", return_value=True):
            tick.run_generate(tick.Ops(db), view)
        self.assertEqual([r["cost_usd"] for r in db.tables["spend_ledger"]], [tick.GENERATE_BUDGET_USD])

    def test_failure_before_02_started_charges_nothing_and_ignores_stale_ledger(self):
        brand_dir = self._brand_dir()
        (brand_dir / "prompt_generation_invocation.json").write_text(json.dumps({
            "generation_invocation_id": "older", "status": "success", "reused": False, "cost_usd": 0.9,
        }), encoding="utf-8")
        db = FakeDb(spend_ledger=[])
        view = self._generate_view(db, brand_dir)
        with mock.patch.object(tick, "run_cmd", self._fake_generate(brand_dir, ok=False, started=False)), \
                mock.patch.object(tick.notify, "alert_operator", return_value=True):
            tick.run_generate(tick.Ops(db), view)
        self.assertEqual(db.tables["spend_ledger"], [])

    def test_mail_failure_does_not_fail_generation(self):
        brand_dir = self._brand_dir()
        db = FakeDb(spend_ledger=[], accounts=[{"brand_slug": "c_ab12cd34", "email": "owner@clinic.example"}])
        view = self._generate_view(db, brand_dir)
        with mock.patch.object(tick, "run_cmd", self._fake_generate(brand_dir)), \
                mock.patch.dict(os.environ, {"CLINIC_APP_URL": "https://app.example"}), \
                mock.patch.object(tick.notify, "alert_operator", return_value=True) as alert, \
                mock.patch.object(tick.notify, "send_customer_mail", return_value=False):
            self.assertTrue(tick.run_generate(tick.Ops(db), view))
        alert.assert_called_once()
        self.assertEqual(int(view.ops.get("consecutive_failures") or 0), 0)

    def test_generate_reserves_the_full_02_cap(self):
        """상한까지 쓸 수 있으면 그만큼 잡아 둔다. $18.5 + $2 > $20 이라 막혀야 한다."""
        db = FakeDb(spend_ledger=[{"brand_slug": "c_ab12cd34", "stage": "geo", "cost_usd": 18.5,
                                   "created_at": datetime.now(UTC).isoformat()}])
        view = self._generate_view(db, self._brand_dir())
        with mock.patch.object(tick, "run_cmd") as run, \
                mock.patch.object(tick.notify, "alert_operator", return_value=True):
            tick.run_generate(tick.Ops(db), view)
        run.assert_not_called()
        self.assertEqual(tick.GENERATE_ESTIMATE_USD, tick.GENERATE_BUDGET_USD)

    def test_generate_defers_when_the_unapproved_share_is_used_up(self):
        db = FakeDb(spend_ledger=[{"brand_slug": "other", "stage": "research", "cost_usd": 9.5,
                                   "created_at": datetime.now(UTC).isoformat()}])
        view = self._generate_view(db, self._brand_dir())
        with mock.patch.dict(os.environ, {"DAILY_UNAPPROVED_CAP_USD": "10"}), \
                mock.patch.object(tick, "run_cmd") as run, \
                mock.patch.object(tick.notify, "alert_operator", return_value=True):
            self.assertFalse(tick.run_generate(tick.Ops(db), view))
        run.assert_not_called()
        self.assertEqual(view.ops["next_action"], tick.BUDGET_BLOCKED)
        self.assertEqual(int(view.ops.get("consecutive_failures") or 0), 0, "실패로 세지 않는다")

    def test_three_early_exits_book_nothing(self):
        brand_dir = self._brand_dir()
        db = FakeDb(spend_ledger=[])
        view = self._generate_view(db, brand_dir)
        with mock.patch.object(tick, "run_cmd", self._fake_generate(brand_dir, ok=False, started=False)), \
                mock.patch.object(tick.notify, "alert_operator", return_value=True):
            for _ in range(3):
                tick.run_generate(tick.Ops(db), view)
        self.assertEqual(db.tables["spend_ledger"], [])

    def test_prompts_ready_mail_goes_once_across_retries(self):
        brand_dir = self._brand_dir()
        db = FakeDb(spend_ledger=[], accounts=[{"brand_slug": "c_ab12cd34", "email": "owner@clinic.example"}])
        view = self._generate_view(db, brand_dir)
        fail_then_ok = [self._fake_generate(brand_dir, ok=False), self._fake_generate(brand_dir), self._fake_generate(brand_dir)]
        with mock.patch.dict(os.environ, {"CLINIC_APP_URL": "https://app.example"}), \
                mock.patch.object(tick.notify, "alert_operator", return_value=True), \
                mock.patch.object(tick.notify, "send_customer_mail", return_value=True) as mail:
            for fake in fail_then_ok:
                with mock.patch.object(tick, "run_cmd", fake):
                    tick.run_generate(tick.Ops(db), view)
            view.onboarding["status"] = "prompts_review"
            view.onboarding["prompts_review_started_at"] = datetime.now(UTC).isoformat()
            tick.tick_brand(tick.Ops(db), view)
        mail.assert_called_once()

    def test_review_tick_mails_when_generate_died_after_the_transition(self):
        """전이 직후 프로세스가 죽으면 run_generate 는 실패로 끝난다. 다음 tick 이 메일을 대신 보낸다."""
        db = FakeDb(accounts=[{"brand_slug": "c_ab12cd34", "email": "owner@clinic.example"}])
        view = self._view(db)
        view.onboarding["status"] = "prompts_review"
        view.onboarding["prompts_review_started_at"] = datetime.now(UTC).isoformat()
        with mock.patch.dict(os.environ, {"CLINIC_APP_URL": "https://app.example"}), \
                mock.patch.object(tick.notify, "send_customer_mail", return_value=True) as mail:
            tick.tick_brand(tick.Ops(db), view)
            tick.tick_brand(tick.Ops(db), view)
        mail.assert_called_once()

    def test_mail_failure_alerts_once_but_keeps_retrying(self):
        db = FakeDb(accounts=[{"brand_slug": "c_ab12cd34", "email": "owner@clinic.example"}])
        view = self._view(db)
        with mock.patch.dict(os.environ, {"CLINIC_APP_URL": "https://app.example"}), \
                mock.patch.object(tick.notify, "alert_operator", return_value=True) as alert, \
                mock.patch.object(tick.notify, "send_customer_mail", return_value=False) as mail:
            tick.mail_prompts_ready(tick.Ops(db), view)
            tick.mail_prompts_ready(tick.Ops(db), view)
        self.assertEqual(mail.call_count, 2)
        alert.assert_called_once()

    def test_unreadable_mail_record_sends_nothing(self):
        db = FakeDb(accounts=[{"brand_slug": "c_ab12cd34", "email": "owner@clinic.example"}])
        db.fail.add("select:ops_events")
        view = self._view(db)
        with mock.patch.dict(os.environ, {"CLINIC_APP_URL": "https://app.example"}), \
                mock.patch.object(tick.notify, "send_customer_mail", return_value=True) as mail:
            tick.mail_prompts_ready(tick.Ops(db), view)
        mail.assert_not_called()

    def test_geo_cfg_pins_clinic_engines(self):
        db = FakeDb()
        self.assertEqual(tick.geo_cfg_for(self._view(db))["engines"], "openai,gemini,searchapi")
        db = FakeDb()
        view = self._view(db, engines="openai")
        self.assertEqual(tick.geo_cfg_for(view)["engines"], "openai")

    def test_record_failure_stamps_time(self):
        db = FakeDb()
        view = self._view(db)
        tick.Ops(db).record_failure(view, "geo", "x")
        self.assertIsNotNone(_ts(view.ops["last_failure_at"]))

    def test_resume_does_not_recharge_success_call_keys(self):
        """일꾼 쪽: 미완 체크포인트가 있으면 지우지 않고 같은 run 으로 재진입한다.

        03 쪽: 재개 시 성공 call_key 를 건너뛴다(아래 completed_success_keys 실물 호출).
        같은 run_id 재사용 자체는 test_audit_orchestrator.test_geo_timeout_resumes_the_same_run_id 가 증명한다.
        """
        db = FakeDb(spend_ledger=[])
        view = self._view(db)
        state = {"stages": {"geo.audit": {"status": "failed", "run_id": "RUN1", "cost": 3.0}}}
        audit_run._write_state(view.brand_dir, state)
        self._with(self._patches({"ok": False, "run_id": "RUN1", "cost": 0.0, "error": "x"}))

        tick.execute_cycle(tick.Ops(db), view, mode="fresh", reason="재개")

        kept = audit_run._read_state(view.brand_dir)["stages"]["geo.audit"]
        self.assertEqual(kept["run_id"], "RUN1")
        self.assertEqual(audit_run._run_geo.call_args.kwargs["force"], False)
        self.assertEqual(db.tables["spend_ledger"], [])  # 재개가 비용을 더 쓰지 않으면 원장도 그대로

        import pipeline.cost_utils as cost_utils
        runner = cost_utils._runner_module()
        ok_key = runner.make_call_key("P1", "openai", 1)
        failed_key = runner.make_call_key("P2", "openai", 1)
        prior = [
            {"call_key": ok_key, "status": "success", "raw_response": "답변", "response": "답변", "text": "답변",
             "attempt": 1, "prompt_id": "P1", "engine": "openai", "run_number": 1},
            {"call_key": failed_key, "status": "error", "prompt_id": "P2", "engine": "openai", "run_number": 1},
        ]
        done = runner.completed_success_keys(prior)
        self.assertIn(ok_key, done)
        self.assertNotIn(failed_key, done)


class Killed(BaseException):
    """launchd 의 kill 흉내 — except Exception 에 잡히지 않는다."""


class ForceCrashTests(unittest.TestCase):
    """force_next 로 시작한 사이클이 죽은 뒤 재시작해도 유료 03 을 새 예산으로 다시 돌리지 않는다."""

    def setUp(self):
        patcher = mock.patch.object(tick, "check_prompts_csv", return_value=(True, ""))  # 30개 검사는 test_clinic_tick 에서
        patcher.start()
        self.addCleanup(patcher.stop)
        from tests.test_audit_orchestrator import AuditOrchestratorTestCase
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.brand_dir = Path(self.tmp.name) / "sample"
        self.brand_dir.mkdir()
        (self.brand_dir / "brand_config.json").write_text(json.dumps(
            {"brand_name": "Sample", "brand_slug": "sample", "geo_audit": {"enabled": True}}), encoding="utf-8")
        (self.brand_dir / "prompts.csv").write_text("prompt_id,prompt_text\np1,question\n", encoding="utf-8")
        self.writer = AuditOrchestratorTestCase("test_file_signature_uses_content_not_mtime")
        self.writer.brand_dir = self.brand_dir
        self.writer.cfg = self.brand_dir / "brand_config.json"
        self.writer.prompts = self.brand_dir / "prompts.csv"
        self.db = FakeDb(spend_ledger=[], brand_ops=[
            {"brand_slug": "sample", "max_cost_usd": 8, "max_calls": 180, "force_next": True}])
        self.calls = []
        self.kill_at = None
        for patcher in (
            mock.patch.object(tick, "BRANDS_DIR", self.tmp.name),
            mock.patch.object(tick, "export_caches", return_value=(True, "")),
            mock.patch.object(tick, "publish_run", return_value=(True, "")),
            mock.patch.object(tick, "evaluate_gate", return_value=tick.gate.GateResult(True, [])),
            mock.patch.object(tick.notify, "alert_operator", return_value=True),
            mock.patch.object(audit_run, "_resolve_effective_config_snapshot", return_value=None),
            mock.patch("audit_pipeline.stages_geo._estimate_geo_cost",
                       return_value={"cost_usd": 1.0, "basis": "test"}),
            mock.patch("audit_pipeline.stages_geo._run_pipeline_step", side_effect=self._step),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def _step(self, script, _cfg, extra=None):
        extra = extra or []
        self.calls.append(script)
        if script == self.kill_at:
            raise Killed()
        self.writer._write_geo_output(script, extra)
        return True, ""

    def _restart_view(self):
        row = next(r for r in self.db.tables["brand_ops"] if r["brand_slug"] == "sample")
        return tick.BrandView(slug="sample", brand=None, ops=dict(row), onboarding={
            "brand_slug": "sample", "status": "live", "version": 1})

    def _cycle(self):
        view = self._restart_view()
        return tick.execute_cycle(tick.Ops(self.db), view, mode="fresh", reason="t",
                                  force=bool(view.ops.get("force_next")))

    def _assert_no_new_paid_audit_after_kill(self, kill_at):
        self.kill_at = kill_at
        with self.assertRaises(Killed):
            self._cycle()
        self.assertEqual(self.calls.count("03_run_audit.py"), 1)
        self.assertFalse(self._restart_view().ops["force_next"], "kill 전에 지워져 있어야 한다")

        self.kill_at = None
        for _ in range(3):  # KeepAlive 재시작 여러 번
            self.assertFalse(self._cycle())
        self.assertEqual(self.calls.count("03_run_audit.py"), 1, "재시작이 03 을 다시 돌렸다")
        self.assertEqual(self.calls.count("04_parse_responses.py"), 1 if kill_at == "04_parse_responses.py" else 0)

    def test_kill_during_03_does_not_start_new_paid_03(self):
        self._assert_no_new_paid_audit_after_kill("03_run_audit.py")

    def test_kill_after_03_does_not_start_new_paid_03(self):
        self._assert_no_new_paid_audit_after_kill("04_parse_responses.py")

    def test_kill_between_stages_does_not_start_new_paid_03(self):
        # 03 은 success 로 기록됐고 다음 단계의 running 표시가 아직 없을 때 죽은 경우.
        real = audit_run._run_geo

        def killed_after_03(*args, **kwargs):
            self.kill_at = "04_parse_responses.py"
            try:
                real(*args, **kwargs)
            except Killed:
                state = audit_run._read_state(str(self.brand_dir))
                state["stages"].pop("geo.04", None)
                audit_run._write_state(str(self.brand_dir), state)
                raise

        with mock.patch.object(audit_run, "_run_geo", side_effect=killed_after_03):
            with self.assertRaises(Killed):
                self._cycle()
        self.kill_at = None
        self.calls.clear()
        self.assertTrue(self._cycle())
        self.assertEqual(self.calls.count("03_run_audit.py"), 0, "재시작이 03 을 다시 돌렸다")
        self.assertEqual(self.calls.count("04_parse_responses.py"), 1)

    def test_finished_cycle_still_starts_fresh_next_time(self):
        self.assertTrue(self._cycle())
        self.assertEqual(self.calls.count("03_run_audit.py"), 1)
        self.assertTrue(self._cycle())
        self.assertEqual(self.calls.count("03_run_audit.py"), 2)

    def test_cycle_does_not_start_when_force_cannot_be_cleared(self):
        real_patch = self.db.patch

        def flaky(table, params, data):
            if "force_next" in data and data["force_next"] is False and len(data) == 1:
                raise RuntimeError("DB 끊김")
            return real_patch(table, params, data)

        with mock.patch.object(self.db, "patch", side_effect=flaky):
            self.assertFalse(self._cycle())
        self.assertEqual(self.calls, [])
        self.assertTrue(self._restart_view().ops["force_next"])

    def test_cycle_does_not_start_when_force_row_is_missing(self):
        real_patch = self.db.patch

        def empty(table, params, data):
            if "force_next" in data and len(data) == 1:
                return []
            return real_patch(table, params, data)

        with mock.patch.object(self.db, "patch", side_effect=empty):
            self.assertFalse(self._cycle())
        self.assertEqual(self.calls, [])


class WorldTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.object(tick, "BRANDS_DIR", self.tmp.name)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_brand_dir_created_for_new_signup(self):
        db = FakeDb(brand_onboarding=[{"brand_slug": "c_ab12cd34", "status": "created"}], brands=[], brand_ops=[])
        world = tick.World(db)
        self.assertEqual([v.slug for v in world.views], ["c_ab12cd34"])
        self.assertTrue(os.path.isdir(os.path.join(self.tmp.name, "c_ab12cd34")))

    def test_dry_run_does_not_create_dirs(self):
        db = FakeDb(brand_onboarding=[{"brand_slug": "c_ab12cd34", "status": "created"}], brands=[], brand_ops=[])
        world = tick.World(db, create_dirs=False)
        self.assertEqual(world.views, [])
        self.assertFalse(os.path.exists(os.path.join(self.tmp.name, "c_ab12cd34")))

    def test_unsafe_slug_is_skipped(self):
        db = FakeDb(brand_onboarding=[{"brand_slug": "../evil", "status": "created"}], brands=[], brand_ops=[])
        world = tick.World(db)
        self.assertEqual(world.views, [])
        self.assertFalse(os.path.exists(os.path.join(os.path.dirname(self.tmp.name), "evil")))


class RunPassTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        for name, value in (("BRANDS_DIR", self.tmp.name),
                            ("LOCK_PATH", os.path.join(self.tmp.name, ".tick.lock"))):
            patcher = mock.patch.object(tick, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def _db(self):
        return FakeDb(brand_onboarding=[{"brand_slug": "c_1", "status": "created"}], brands=[], brand_ops=[],
                      ops_requests=[])

    def test_quiet_pass_runs_brands_without_tick_event(self):
        db = self._db()
        self.assertEqual(tick.run_pass(db, quiet=True), 0)
        self.assertEqual(db.tables["brand_ops"][0]["next_action"], "wait_research")
        self.assertEqual([e for e in db.tables.get("ops_events", []) if e["kind"] == "tick"], [])

    def test_pass_skips_when_another_holds_tick_lock(self):
        db = self._db()
        import fcntl
        with open(tick.LOCK_PATH, "a+", encoding="utf-8") as handle:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
            self.assertEqual(tick.run_pass(db, quiet=True), 0)
        self.assertEqual(db.tables["brand_ops"], [])

    def test_worker_kinds_stay_pending_in_pass(self):
        db = self._db()
        db.tables["ops_requests"].append(reset_request())
        tick.run_pass(db, quiet=True)
        self.assertEqual(db.tables["ops_requests"][0]["status"], "pending")


class NotifyTests(unittest.TestCase):
    SMTP_ENV = {
        "CLINIC_SMTP_HOST": "smtp.example", "CLINIC_SMTP_PORT": "587", "CLINIC_SMTP_USER": "u",
        "CLINIC_SMTP_PASSWORD": "p", "CLINIC_SMTP_FROM": "ops@clinic.example",
    }

    def _clean_env(self, **env):
        keys = [k for k in os.environ
                if k.startswith("CLINIC_SMTP_") or k in ("OPS_DIGEST_TO", "OPERATOR_ALERT_WEBHOOK_URL")]
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        for key in keys:
            if key not in env:
                os.environ.pop(key, None)

    def test_missing_smtp_config_returns_false_and_logs(self):
        self._clean_env()
        with mock.patch.object(notify, "log") as log, mock.patch.object(smtplib, "SMTP") as smtp:
            self.assertFalse(notify.send_customer_mail("a@b.example", "password_reset", {"url": "https://x/y"}))
            self.assertFalse(notify.alert_operator("제목", "본문"))
        smtp.assert_not_called()
        self.assertTrue(log.called)

    def test_every_template_renders_and_sends(self):
        self._clean_env(**self.SMTP_ENV)
        for template in ("password_reset", "info_needed", "prompts_ready", "results_ready", "content_ready"):
            with mock.patch.object(smtplib, "SMTP") as smtp:
                ok = notify.send_customer_mail("a@b.example", template, {"url": "https://x/y", "clinic_name": "예시의원"})
            self.assertTrue(ok, template)
            server = smtp.return_value.__enter__.return_value
            server.starttls.assert_called_once()
            server.login.assert_called_once_with("u", "p")
            message = server.send_message.call_args.args[0]
            self.assertEqual(message["To"], "a@b.example")
            self.assertIn("https://x/y", message.get_content())

    def test_port_465_uses_ssl(self):
        self._clean_env(**{**self.SMTP_ENV, "CLINIC_SMTP_PORT": "465"})
        with mock.patch.object(smtplib, "SMTP_SSL") as ssl, mock.patch.object(smtplib, "SMTP") as plain:
            self.assertTrue(notify.alert_operator("제목", "본문"))
        ssl.assert_called_once()
        plain.assert_not_called()

    def _assert_verified(self, context):
        self.assertIsInstance(context, ssl.SSLContext)
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(context.check_hostname)

    def test_starttls_verifies_certificate(self):
        self._clean_env(**self.SMTP_ENV)
        with mock.patch.object(smtplib, "SMTP") as smtp:
            self.assertTrue(notify.alert_operator("제목", "본문"))
        self._assert_verified(smtp.return_value.__enter__.return_value.starttls.call_args.kwargs["context"])

    def test_smtp_ssl_verifies_certificate(self):
        self._clean_env(**{**self.SMTP_ENV, "CLINIC_SMTP_PORT": "465"})
        with mock.patch.object(smtplib, "SMTP_SSL") as smtp_ssl:
            self.assertTrue(notify.alert_operator("제목", "본문"))
        self._assert_verified(smtp_ssl.call_args.kwargs["context"])

    def test_unknown_template_and_missing_ctx_return_false(self):
        self._clean_env(**self.SMTP_ENV)
        with mock.patch.object(smtplib, "SMTP") as smtp:
            self.assertFalse(notify.send_customer_mail("a@b.example", "nope", {}))
            self.assertFalse(notify.send_customer_mail("a@b.example", "password_reset", {}))
        smtp.assert_not_called()

    def test_smtp_failure_returns_false_without_leaking_body(self):
        self._clean_env(**self.SMTP_ENV)
        url = "https://x/reset-password?token=LEAKME"
        out = io.StringIO()
        with contextlib.redirect_stdout(out), mock.patch.object(
                smtplib, "SMTP", side_effect=OSError(f"refused {url}")):
            self.assertFalse(notify.send_customer_mail("a@b.example", "password_reset", {"url": url}))
        self.assertNotIn("LEAKME", out.getvalue())

    def test_header_injection_is_rejected(self):
        self._clean_env(**self.SMTP_ENV)
        with mock.patch.object(smtplib, "SMTP"):
            self.assertFalse(notify.send_customer_mail("a@b.example\nBcc: x@y.example", "password_reset",
                                                       {"url": "https://x/y"}))

    def test_operator_alert_posts_webhook_even_without_smtp(self):
        self._clean_env(OPERATOR_ALERT_WEBHOOK_URL="https://hooks.example/secret-token")
        import requests
        ok = mock.Mock(ok=True)
        with mock.patch.object(requests, "post", return_value=ok) as post, mock.patch.object(smtplib, "SMTP") as smtp:
            self.assertTrue(notify.alert_operator("제목", "본문"))
        smtp.assert_not_called()
        self.assertEqual(post.call_args.args[0], "https://hooks.example/secret-token")
        self.assertEqual(post.call_args.kwargs["json"], {"text": "제목\n본문"})

    def test_operator_webhook_failure_falls_back_to_mail_without_leaking_url(self):
        self._clean_env(**self.SMTP_ENV, OPERATOR_ALERT_WEBHOOK_URL="https://hooks.example/secret-token")
        import requests
        out = io.StringIO()
        with contextlib.redirect_stdout(out), \
                mock.patch.object(requests, "post", side_effect=OSError("https://hooks.example/secret-token")), \
                mock.patch.object(smtplib, "SMTP") as smtp:
            self.assertTrue(notify.alert_operator("제목", "본문"))
        smtp.return_value.__enter__.return_value.send_message.assert_called_once()
        self.assertNotIn("secret-token", out.getvalue())

    def test_operator_alert_goes_to_digest_address(self):
        self._clean_env(**self.SMTP_ENV, OPS_DIGEST_TO="me@clinic.example")
        with mock.patch.object(smtplib, "SMTP") as smtp:
            self.assertTrue(notify.alert_operator("제목", "본문"))
        message = smtp.return_value.__enter__.return_value.send_message.call_args.args[0]
        self.assertEqual(message["To"], "me@clinic.example")

    def test_digest_no_longer_reads_outreach_config(self):
        src = (ROOT / "ops" / "tick.py").read_text(encoding="utf-8")
        self.assertNotIn("smtp_config.json", src)
        self.assertNotIn("outreach", src)
        with mock.patch.object(tick.notify, "alert_operator", return_value=True) as alert, \
                mock.patch.object(tick.subprocess, "run"):
            tick.send_digest("[요약]\n본문")
        alert.assert_called_once_with("[요약]", "[요약]\n본문")


class LaunchdTests(unittest.TestCase):
    def test_worker_plist_is_templated_keepalive(self):
        path = ROOT / "ops" / "launchd" / "com.clinicauto.worker.plist"
        data = plistlib.loads(path.read_bytes())
        self.assertEqual(data["Label"], "com.clinicauto.worker")
        self.assertTrue(data["KeepAlive"])
        self.assertTrue(data["RunAtLoad"])
        text = path.read_text(encoding="utf-8")
        self.assertIn("__REPO_ROOT__", text)
        self.assertIn("__HOME__", text)
        self.assertNotIn("/Users/", text)
        self.assertGreater(data["ExitTimeOut"], worker.SHUTDOWN_GRACE_SECONDS)

    def test_install_script_installs_worker(self):
        text = (ROOT / "ops" / "launchd" / "install.sh").read_text(encoding="utf-8")
        self.assertIn("ops/launchd/com.clinicauto.worker.plist", text)

    def test_wrapper_execs_python_so_sigterm_reaches_it_and_loads_env(self):
        path = ROOT / "ops" / "run_worker.sh"
        self.assertTrue(os.access(path, os.X_OK))
        text = path.read_text(encoding="utf-8")
        self.assertRegex(text, r'exec "\$PY"')
        self.assertIn("ops/.env", text)
        self.assertIn("ops/.env", (ROOT / "ops" / "run_tick.sh").read_text(encoding="utf-8"))
        for key in ("CLINIC_SMTP_HOST", "CLINIC_SMTP_PORT", "CLINIC_SMTP_USER", "CLINIC_SMTP_PASSWORD",
                    "CLINIC_SMTP_FROM", "CLINIC_APP_URL", "CLINIC_DATA_DIR", "DAILY_TOTAL_CAP_USD"):
            self.assertRegex((ROOT / "ops" / ".env.example").read_text(encoding="utf-8"), rf"(?m)^{key}=", key)


class ConstantsTests(unittest.TestCase):
    def test_contract_values(self):
        self.assertEqual(budget_guard.MEASURE_CAP_USD, 8)
        self.assertEqual(budget_guard.BRAND_MONTH_CAP_USD, 20)
        self.assertEqual(worker.STALE_CLAIM_MINUTES, 15)
        self.assertEqual(worker.MAX_ATTEMPTS, 3)
        self.assertEqual(set(worker.HANDLERS), {
            "send_password_reset", "start_research", "release_hold", "generate_content", "process_inquiries"})
        self.assertTrue(set(worker.HANDLERS) <= tick.WORKER_REQUEST_KINDS)


if __name__ == "__main__":
    unittest.main()
