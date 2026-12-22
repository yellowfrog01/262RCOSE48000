"""첫 시범 QA C21: 상태가 바뀐 그 자리에서 brand_ops.next_action 도 바뀐다(다음 tick 을 기다리지 않는다)."""
from __future__ import annotations

import unittest
from unittest import mock

from ops import tick, worker
from tests.test_clinic_worker import FakeDb

SLUG = "c_next0001"


def _world(status):
    onboarding = {"brand_slug": SLUG, "status": status, "version": 2, "display_name": "예시의원"}
    db = FakeDb(brand_onboarding=[onboarding], brand_ops=[{"brand_slug": SLUG, "next_action": "wait_research"}],
                ops_events=[], spend_ledger=[])
    view = tick.BrandView(slug=SLUG, onboarding=dict(onboarding), brand=None,
                          ops={"brand_slug": SLUG, "next_action": "wait_research"})
    return db, view


class NextActionTests(unittest.TestCase):
    def test_every_onboarding_status_has_a_default(self):
        for status in ("created", "researching", "research_failed", "awaiting_customer", "submitted",
                       "operator_confirming", "generating", "prompts_review", "audit_ready", "auditing",
                       "gate", "held", "live"):
            code, _ = tick.next_action_for(status)
            self.assertNotEqual(code, "unknown", status)

    def test_tick_transition_updates_next_action_in_the_same_call(self):
        db, view = _world("audit_ready")
        self.assertTrue(tick.Ops(db).transition(view, ["audit_ready"], "auditing"))
        self.assertEqual(db.tables["brand_ops"][0]["next_action"], "auditing")

    def test_generate_success_shows_prompts_review_in_same_tick(self):
        db, view = _world("generating")

        def script_moves_status(*_args, **_kwargs):
            db.tables["brand_onboarding"][0]["status"] = "prompts_review"  # onboard-generate.ts 가 DB 에서 바꾼다
            return True, ""

        with mock.patch.object(tick, "run_cmd", side_effect=script_moves_status), \
                mock.patch.object(tick.inquiry_summary, "should_wait_for_upload", return_value=False), \
                mock.patch.object(tick.inquiry_summary, "purge_stored_summary"), \
                mock.patch.object(tick, "maybe_enqueue_content"), \
                mock.patch.object(tick, "mail_prompts_ready"):
            tick.tick_brand(tick.Ops(db), view)
        self.assertEqual(db.tables["brand_ops"][0]["next_action"], "prompts_review")

    def test_worker_research_transition_updates_next_action(self):
        db, _ = _world("researching")
        self.assertTrue(worker._move_onboarding(db, SLUG, ["researching"], {"status": "awaiting_customer"}))
        self.assertEqual(db.tables["brand_ops"][0]["next_action"], "wait_customer")

    def test_worker_lost_race_leaves_next_action(self):
        db, _ = _world("awaiting_customer")
        self.assertFalse(worker._move_onboarding(db, SLUG, ["researching"], {"status": "awaiting_customer"}))
        self.assertEqual(db.tables["brand_ops"][0]["next_action"], "wait_research")


if __name__ == "__main__":
    unittest.main()
