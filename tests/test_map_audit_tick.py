"""작업 3 tick 단계 maybe_map_check — FakeDb·HTTP 대역. 실제 지도 API·키 없음."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from map_audit import collect, platforms
from ops import budget_guard, tick
from tests.test_fact_watch_tick import SLUG, setup
from tests.test_map_audit import KEYS, SECRETS, FakeHttp, good_http, kakao_body, kakao_doc

UTC = timezone.utc
MAP_ENV = tuple(k for keys in platforms.ENV_KEYS.values() for k in keys)


def clean_env(**extra):
    env = {k: v for k, v in os.environ.items() if k not in MAP_ENV and k != "CLINIC_FACT_WATCH"}
    env.update(extra)
    return env


class Harness(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = self.tmp.name
        self.addCleanup(mock.patch.stopall)
        mock.patch.object(tick, "BRANDS_DIR", self.root).start()
        mock.patch.dict(os.environ, clean_env(**KEYS), clear=True).start()
        self.http = good_http()
        mock.patch.object(platforms, "default_http", side_effect=lambda *a, **k: self.http(*a, **k)).start()
        self.run_cmd = mock.patch.object(tick, "run_cmd", return_value=(True, "ok")).start()
        self.logs = []
        mock.patch.object(tick, "log", side_effect=lambda m: self.logs.append(str(m))).start()
        tick._map_check_column_missing_logged = False

    def make(self, **ops_extra):
        ops_extra.setdefault("last_map_check_at", None)
        self.n = getattr(self, "n", 0) + 1
        self.cur = os.path.join(self.root, f"r{self.n}")
        mock.patch.object(tick, "BRANDS_DIR", self.cur).start()
        db, view = setup(self.cur, **ops_extra)
        db.tables["brand_ops"][0].update({k: v for k, v in ops_extra.items()})
        return db, view

    def mc(self, db, view, ops=None):
        ops = ops or tick.Ops(db)
        tick.maybe_map_check(ops, view)
        return ops

    def reports(self):
        d = Path(getattr(self, "cur", self.root)) / SLUG / "map_audit"
        return sorted(d.glob("map_audit_*.json")) if d.exists() else []

    def stamp(self, db):
        return db.tables["brand_ops"][0].get("last_map_check_at")

    def events(self, db, prefix):
        return [e for e in db.tables["ops_events"] if str(e.get("kind", "")).startswith(prefix)]


class NoKeyTest(Harness):
    def test_no_key_does_nothing_at_all(self):
        db, view = self.make()
        with mock.patch.dict(os.environ, clean_env(), clear=True):
            self.mc(db, view)
        self.assertEqual(db.ops_log, [])
        self.assertEqual(self.http.calls, [])
        self.assertEqual(self.reports(), [])
        self.assertIsNone(self.stamp(db))
        self.run_cmd.assert_not_called()

    def test_no_key_tick_brand_db_traffic_unchanged(self):
        with mock.patch.dict(os.environ, clean_env(), clear=True):
            db1, view1 = self.make()
            tick.tick_brand(tick.Ops(db1), view1)
            with mock.patch.object(tick, "maybe_map_check"):
                db2, view2 = setup(os.path.join(self.root, "b"))  # 다른 폴더의 같은 병원
                db2.tables["brand_ops"][0]["last_map_check_at"] = None
                view2.ops["last_map_check_at"] = None
                with mock.patch.object(tick, "BRANDS_DIR", os.path.join(self.root, "b")):
                    tick.tick_brand(tick.Ops(db2), view2)
        self.assertEqual(db1.ops_log, db2.ops_log)
        self.assertEqual(view1.ops.get("next_action"), view2.ops.get("next_action"))
        self.assertEqual(self.http.calls, [])


class RunTest(Harness):
    def test_runs_writes_stamps_records_google_and_syncs(self):
        db, view = self.make()
        self.mc(db, view)
        self.assertEqual(sorted(set(self.http.platforms_called())), ["google", "kakao", "naver"])
        files = self.reports()
        self.assertEqual(len(files), 1)
        data = json.loads(files[0].read_text(encoding="utf-8"))
        self.assertEqual({p: v["state"] for p, v in data["platforms"].items()},
                         {"naver": "ok", "kakao": "ok", "google": "ok"})
        self.assertEqual(self.stamp(db), data["checked_at"])
        spend = [r for r in db.tables["spend_ledger"] if r["stage"] == "map_check"]
        self.assertEqual([r["cost_usd"] for r in spend], [collect.GOOGLE_COST_USD])
        self.run_cmd.assert_called_once()
        self.assertIn("scripts/site-audit-sync.ts", self.run_cmd.call_args[0][0])
        self.assertEqual(len(self.events(db, "map_check.checked")), 1)
        self.assertEqual(len(self.events(db, "map_check.attempted:")), 1)

    def test_wrong_phone_event_level_warn(self):
        self.http.responses["kakao"] = [(200, kakao_body([kakao_doc("튼튼피부과의원", "서울 강남구 테헤란로 123",
                                                                    phone="02-123-9999")]))]
        db, view = self.make()
        self.mc(db, view)
        ev = self.events(db, "map_check.checked")[0]
        self.assertEqual(ev["level"], "warn")
        self.assertEqual(ev["payload"]["wrong"], 1)

    def test_once_a_month(self):
        now = datetime.now(UTC)
        db, view = self.make(last_map_check_at=now.isoformat())
        self.mc(db, view)
        self.assertEqual(self.http.calls, [])
        self.assertEqual(db.ops_log, [])  # 이번 달 끝났으면 DB 도 읽지 않는다
        db, view = self.make(last_map_check_at=(now - timedelta(days=40)).isoformat())
        self.mc(db, view)
        self.assertTrue(self.http.calls)

    def test_not_live_or_no_onboarding(self):
        db, view = self.make()
        view.onboarding["status"] = "prompts_review"
        self.mc(db, view)
        view.onboarding = None
        self.mc(db, view)
        self.assertEqual(self.http.calls, [])

    def test_all_error_not_stamped_and_retried_once_a_day(self):
        down = [(500, {}), (500, {})]
        self.http.responses = {"naver": list(down), "kakao": list(down), "google": list(down)}
        db, view = self.make()
        self.mc(db, view)
        self.assertIsNone(self.stamp(db))
        # 작업 F(F3): 예전에는 전부 '확인 못 함'인 산출물도 남겼으나, 이번에도 이전에도 확인된 것이 없으면
        # 보고서를 쓰지 않고 Storage 동기화도 하지 않는다(최신본을 '확인 못 함'으로 덮지 않는다).
        self.assertEqual(len(self.reports()), 0)
        self.run_cmd.assert_not_called()
        self.assertEqual(len(self.events(db, "map_check.checked")), 1)
        n = len(self.http.calls)
        self.http.responses = {"naver": list(down), "kakao": list(down), "google": list(down)}
        self.mc(db, view)  # 같은 날 — 다시 부르지 않는다
        self.assertEqual(len(self.http.calls), n)
        with mock.patch.object(tick, "kst_day", return_value="2999-01-01"):  # 다음 날(KST)
            self.http = good_http()
            self.mc(db, view)
        self.assertGreater(len(self.http.calls), 0)
        self.assertIsNotNone(self.stamp(db))

    def test_failed_month_carries_last_results_without_stamping(self):
        """작업 F(F3): 지난달 확인한 지도 항목이 이번 달 전부 실패해도 사라지지 않는다. 시각은 찍지 않는다."""
        self.http.responses["kakao"] = [(200, kakao_body([kakao_doc("튼튼피부과의원", "서울 강남구 테헤란로 123",
                                                                    phone="02-123-9999")]))]
        db, view = self.make()
        self.mc(db, view)
        first = self.stamp(db)
        self.assertIsNotNone(first)
        # 다음 달 — 세 플랫폼 모두 실패
        db.tables["brand_ops"][0]["last_map_check_at"] = view.ops["last_map_check_at"] = "2000-01-01T00:00:00+00:00"
        down = [(500, {}), (500, {})]
        self.http.responses = {"naver": list(down), "kakao": list(down), "google": list(down)}
        self.run_cmd.reset_mock()
        with mock.patch.object(tick, "kst_day", return_value="2999-01-01"):
            self.mc(db, view)
        self.assertEqual(self.stamp(db), "2000-01-01T00:00:00+00:00")  # 이어받은 것은 확인으로 세지 않는다
        files = self.reports()
        self.assertEqual(len(files), 2)
        data = json.loads(files[-1].read_text(encoding="utf-8"))
        self.assertTrue(all(v.get("carried") for v in data["platforms"].values()))
        self.assertTrue(any(f["platform"] == "kakao" and f["verdict"] == "wrong" for f in data["findings"]))
        self.run_cmd.assert_called_once()  # 이어받은 보고서는 동기화한다(항목이 그대로 보이게)
        ev = self.events(db, "map_check.checked")[-1]
        # 구글은 같은 달 상한($0.07)에 이미 한 번 쓴 몫이 있어 예산으로 건너뛴다 — 이것도 '확인 못 함'이다
        self.assertEqual(ev["payload"]["states"], {"naver": "error", "kakao": "error", "google": "budget"})
        self.assertEqual(ev["payload"]["carried"], ["google", "kakao", "naver"])
        self.assertEqual(ev["level"], "info")  # 이어받은 틀림으로 매번 경고하지 않는다

    def test_partial_error_still_stamps(self):
        self.http.responses["naver"] = [(500, {}), (500, {})]
        db, view = self.make()
        self.mc(db, view)
        self.assertIsNotNone(self.stamp(db))

    def test_only_no_reference_states_write_nothing(self):
        db, view = self.make()
        db.tables["brand_onboarding"][0]["operator_facts"] = {"phone": ["02-123-4567"]}
        self.mc(db, view)
        self.assertEqual(self.http.calls, [])
        self.assertEqual(self.reports(), [])
        self.assertEqual(self.events(db, "map_check"), [])
        self.assertIsNone(self.stamp(db))

    def test_held_or_blocked_brand_does_nothing(self):
        """작업 F(F6): 보류·차단된 병원에서는 지도 점검(구글 유료 포함)을 하지 않는다."""
        for extra in ({"held_reason": "gate"}, {"blocked_reason": "audit: boom"}):
            with self.subTest(extra=extra):
                db, view = self.make(**extra)
                self.mc(db, view)
                self.assertEqual(self.http.calls, [])
                self.assertEqual(self.reports(), [])
                self.assertFalse([op for op in db.ops_log if op[0] != "select"])
        db, view = self.make()
        view.onboarding["status"] = "held"
        self.mc(db, view)
        self.assertEqual(self.http.calls, [])

    def test_dry_run_logs_only(self):
        db, view = self.make()
        self.mc(db, view, tick.Ops(db, dry_run=True))
        self.assertEqual(self.http.calls, [])
        self.assertEqual(self.reports(), [])
        self.assertFalse([op for op in db.ops_log if op[0] != "select"])
        self.assertTrue(any("dry-run" in m for m in self.logs))

    def test_marker_write_failure_means_no_calls(self):
        db, view = self.make()
        db.fail = {"insert:ops_events"}
        self.mc(db, view)
        self.assertEqual(self.http.calls, [])
        self.assertIsNone(self.stamp(db))

    def test_google_budget_blocked_by_month_cap_and_can_start(self):
        db, view = self.make()
        db.tables["spend_ledger"].append({"brand_slug": SLUG, "stage": "map_check",
                                          "cost_usd": budget_guard.MAP_CHECK_MONTH_CAP_USD,
                                          "created_at": datetime.now(UTC).isoformat()})
        self.mc(db, view)
        self.assertNotIn("google", self.http.platforms_called())
        data = json.loads(self.reports()[0].read_text(encoding="utf-8"))
        self.assertEqual(data["platforms"]["google"], {"state": "budget"})
        self.assertIsNotNone(self.stamp(db))  # 네이버·카카오는 확인했다

        db, view = self.make()
        db.tables["spend_ledger"].append({"brand_slug": SLUG, "stage": "geo", "cost_usd": 19.99,
                                          "created_at": datetime.now(UTC).isoformat()})
        self.http = good_http()
        self.mc(db, view)
        self.assertNotIn("google", self.http.platforms_called())

    def test_ledger_unreadable_blocks_google(self):
        db, view = self.make()
        db.fail = {"select:spend_ledger"}
        self.mc(db, view)
        self.assertNotIn("google", self.http.platforms_called())
        self.assertIn("naver", self.http.platforms_called())

    def test_spend_record_failure_is_event(self):
        db, view = self.make()
        db.fail = {"insert:spend_ledger"}
        self.mc(db, view)
        self.assertEqual(len(self.events(db, "map_check.spend_record_failed")), 1)

    def test_sync_failure_is_event(self):
        self.run_cmd.return_value = (False, "boom")
        db, view = self.make()
        self.mc(db, view)
        self.assertEqual(len(self.events(db, "map_check.sync_failed")), 1)
        self.assertIsNotNone(self.stamp(db))

    def test_per_tick_cap(self):
        ops = None
        for i in range(tick.MAP_CHECK_PER_TICK + 1):
            sub = os.path.join(self.root, f"t{i}")
            with mock.patch.object(tick, "BRANDS_DIR", sub):
                db, view = setup(sub, last_map_check_at=None)
                db.tables["brand_ops"][0]["last_map_check_at"] = None
                ops = ops or tick.Ops(db)
                ops.db = db
                self.http = good_http()
                tick.maybe_map_check(ops, view)
                called = bool(self.http.calls)
            self.assertEqual(called, i < tick.MAP_CHECK_PER_TICK, i)

    def test_keys_never_logged_or_stored(self):
        self.http.responses["naver"] = [(401, {"errorMessage": KEYS["NAVER_CLIENT_ID"]})]
        db, view = self.make()
        with mock.patch.object(platforms, "search", wraps=platforms.search):
            self.mc(db, view)
        text = "\n".join(self.logs) + json.dumps(db.tables, ensure_ascii=False, default=str)
        text += "".join(p.read_text(encoding="utf-8") for p in self.reports())
        for secret in SECRETS:
            self.assertNotIn(secret, text)


class IsolationTest(Harness):
    def test_column_missing_skips_quietly(self):
        db, view = setup(self.root)  # 0029 미적용: brand_ops 행에 last_map_check_at 키가 없다
        self.assertNotIn("last_map_check_at", view.ops)
        self.mc(db, view)
        self.mc(db, view)
        self.assertEqual(self.http.calls, [])
        self.assertEqual(sum("0029" in m for m in self.logs), 1)
        tick.tick_brand(tick.Ops(db), view)
        self.assertEqual(view.ops.get("next_action"), "paused")
        self.assertFalse(self.events(db, "tick.error"))

    def test_patch_missing_column_error_swallowed(self):
        db, view = self.make()
        original = db.patch

        def patch(table, params, data):
            if "last_map_check_at" in data:
                raise RuntimeError("HTTP 400 PGRST204 Could not find the 'last_map_check_at' column of 'brand_ops'")
            return original(table, params, data)

        db.patch = patch
        self.mc(db, view)
        self.assertTrue(any("0029" in m for m in self.logs))

    def test_any_exception_is_contained_and_tick_continues(self):
        for target, attr in ((collect, "run_map_check"), (collect, "write_report"), (platforms, "available_platforms")):
            with self.subTest(attr=attr):
                db, view = self.make()
                with mock.patch.object(target, attr, side_effect=RuntimeError("x " + KEYS["KAKAO_REST_API_KEY"])):
                    self.mc(db, view)
                    tick.tick_brand(tick.Ops(db), view)
                self.assertEqual(view.ops.get("next_action"), "paused")
                for secret in SECRETS:
                    self.assertFalse(any(secret in m for m in self.logs))

    def test_db_read_failure_contained(self):
        db, view = self.make()
        db.fail = {"select:brand_onboarding", "select:ops_events"}
        self.mc(db, view)
        self.assertEqual(self.http.calls, [])

    def test_tick_brand_calls_map_check_in_own_guard(self):
        db, view = self.make()
        with mock.patch.object(tick, "maybe_map_check", side_effect=RuntimeError("boom")) as m:
            tick.tick_brand(tick.Ops(db), view)
        m.assert_called_once()
        self.assertEqual(view.ops.get("next_action"), "paused")


if __name__ == "__main__":
    unittest.main()
