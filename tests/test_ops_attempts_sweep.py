"""고장 시험 후속: auth_attempts(·signup_attempts) 오래된 행을 일꾼이 하루 한 번 지운다."""
from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone

from ops import tick
from tests.test_clinic_worker import FakeDb

UTC = timezone.utc


def _at(hours_ago):
    return (datetime.now(UTC) - timedelta(hours=hours_ago)).isoformat()


class AttemptSweepTests(unittest.TestCase):
    def _db(self):
        return FakeDb(
            auth_attempts=[{"attempt_id": "old", "created_at": _at(30)}, {"attempt_id": "new", "created_at": _at(1)}],
            signup_attempts=[{"ip_hash": "x", "created_at": _at(25)}, {"ip_hash": "y", "created_at": _at(2)}],
            ops_events=[],
        )

    def test_deletes_rows_older_than_a_day_once_per_kst_day(self):
        db = self._db()
        tick.sweep_attempts_daily(tick.Ops(db))
        self.assertEqual([r["attempt_id"] for r in db.tables["auth_attempts"]], ["new"])
        self.assertEqual([r["ip_hash"] for r in db.tables["signup_attempts"]], ["y"])
        db.tables["auth_attempts"].append({"attempt_id": "old2", "created_at": _at(40)})
        tick.sweep_attempts_daily(tick.Ops(db))  # 같은 날 두 번째는 건너뛴다(60초 일꾼)
        self.assertEqual(len(db.tables["auth_attempts"]), 2)
        swept = [e for e in db.tables["ops_events"] if e["kind"].startswith(tick.ATTEMPTS_SWEPT_EVENT)]
        self.assertEqual(len(swept), 1)
        self.assertEqual(swept[0]["payload"], {"auth_attempts": 1, "signup_attempts": 1})

    def test_failure_is_retried_next_tick(self):
        db = self._db()
        db.fail.add("delete:signup_attempts")
        tick.sweep_attempts_daily(tick.Ops(db))
        self.assertEqual(db.tables["ops_events"], [])
        db.fail.clear()
        tick.sweep_attempts_daily(tick.Ops(db))
        self.assertEqual(len(db.tables["signup_attempts"]), 1)

    def test_dry_run_deletes_nothing(self):
        db = self._db()
        tick.sweep_attempts_daily(tick.Ops(db, dry_run=True))
        self.assertEqual(len(db.tables["auth_attempts"]), 2)


if __name__ == "__main__":
    unittest.main()
