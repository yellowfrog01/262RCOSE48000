"""tick 은 worker 전용 요청을 건드리지 않고, ops_events 에 token 을 남기지 않는다."""
import json
import unittest
from unittest import mock

from ops import tick


class FakeDb:
    def __init__(self, requests):
        self.requests = requests
        self.events = []
        self.patches = []

    def select(self, table, params=None):
        return [dict(r) for r in self.requests] if table == "ops_requests" else []

    def insert(self, table, rows):
        if table == "ops_events":
            self.events.extend(rows)
        return rows

    def patch(self, table, match, data):
        self.patches.append((table, match, data))
        return []


class RedactionTest(unittest.TestCase):
    def test_event_payload_redacts_token(self):
        db = FakeDb([])
        ops = tick.Ops(db)
        ops.event("c_1", "request.start", "x", payload={
            "request_id": "r", "payload": {"email": "a@b.c", "token": "SECRET-TOKEN", "n": [{"token": "S2"}]}})
        dumped = json.dumps(db.events)
        self.assertNotIn("SECRET-TOKEN", dumped)
        self.assertNotIn("S2", dumped)
        self.assertIn("a@b.c", dumped)

    def test_worker_kinds_are_skipped(self):
        pending = [{"id": str(i), "kind": k, "brand_slug": "c_1", "payload": {"token": "T"}}
                   for i, k in enumerate(sorted(tick.WORKER_REQUEST_KINDS))]
        pending.append({"id": "x", "kind": "run_audit", "brand_slug": "c_1", "payload": {}})
        kept = tick.tick_requests(pending)
        self.assertEqual([r["kind"] for r in kept], ["run_audit"])
        self.assertEqual(
            tick.WORKER_REQUEST_KINDS,
            {"start_research", "send_password_reset", "process_inquiries", "release_hold", "generate_content"},
        )

    def test_main_loop_leaves_worker_requests_pending(self):
        reqs = [
            {"id": "a", "kind": "send_password_reset", "brand_slug": "c_gone", "payload": {"token": "PLAINTOK"}},
            {"id": "b", "kind": "start_research", "brand_slug": "c_gone", "payload": {}},
        ]
        db = FakeDb(reqs)
        world = mock.Mock(views=[])
        with mock.patch.object(tick, "OpsDb", return_value=db), \
                mock.patch.object(tick, "World", return_value=world), \
                mock.patch.object(tick, "LOCK_PATH", "/tmp/clinic-test-tick.lock"), \
                mock.patch.object(tick, "send_digest", create=True):
            try:
                tick.main([])
            except Exception:
                pass  # 요청 처리 이후 단계는 이 시험의 관심사가 아니다
        self.assertEqual([p for p in db.patches if p[0] == "ops_requests"], [])
        self.assertNotIn("PLAINTOK", json.dumps(db.events))


if __name__ == "__main__":
    unittest.main()
