"""측정 주기 안의 사이트 진단. 네트워크·하위 프로세스 없이 대역으로 시험한다."""
from __future__ import annotations

import json
import os
import socket
import tempfile
import unittest
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from ops import site_cycle, tick
from tests.test_clinic_worker import FakeDb

UTC = timezone.utc
SLUG = "c_ab12cd34"
PUBLIC = lambda host, port, *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port or 0))]


def tech_json(*, chars=5000, status=200, root_error=False):
    return {
        "errors": [{"stage": "root_fetch", "message": "ConnectionError"}] if root_error else [],
        "sampled_pages": [{
            "url": "https://clinic.example.com/", "status_code": status,
            "checks": [{"id": "visible_text_volume", "status": "ok_observed", "observed": {"chars": chars}}],
        }],
    }


def blog_json(posts=12):
    return {"blog": {"posts_crawled": posts}, "errors": []}


class Env:
    """임시 작업 폴더 + 대역 FakeDb + 하위 프로세스 대역."""

    def __init__(self, tc, config, *, artifact=None, collect_ok=True, judge_ok=True, ops_row=None):
        self.tc = tc
        self.tmp = tempfile.TemporaryDirectory()
        tc.addCleanup(self.tmp.cleanup)
        self.brands = self.tmp.name
        self.brand_dir = Path(self.brands) / SLUG
        self.brand_dir.mkdir()
        (self.brand_dir / "brand_config.json").write_text(json.dumps(config), encoding="utf-8")
        self.artifact, self.collect_ok, self.judge_ok = artifact, collect_ok, judge_ok
        self.calls = []
        self.db = FakeDb(brand_ops=[{"brand_slug": SLUG, **(ops_row or {})}], ops_events=[])
        self.view = tick.BrandView(slug=SLUG, onboarding=None, brand=None, ops=dict(self.db.tables["brand_ops"][0]))
        self.ops = tick.Ops(self.db)

    def fake_run(self, args, *, cwd, timeout, env=None):
        self.calls.append(list(args))
        joined = " ".join(args)
        if "tsx" in joined:
            return True, ""
        for module, prefix in (("tech_audit", "tech_audit"), ("blog_audit", "blog_audit")):
            if f"{module}.collect" in joined:
                if not self.collect_ok:
                    return False, "boom"
                if self.artifact is not None:
                    out = self.brand_dir / module
                    out.mkdir(exist_ok=True)
                    (out / f"{prefix}_20261105-000000.json").write_text(json.dumps(self.artifact), encoding="utf-8")
                return True, ""
            if f"{module}.judge" in joined:
                return self.judge_ok, "" if self.judge_ok else "judge boom"
        raise AssertionError(joined)

    @contextmanager
    def patched(self):
        with mock.patch.object(tick, "BRANDS_DIR", self.brands), \
                mock.patch.object(site_cycle, "_run_cmd", self.fake_run), \
                mock.patch.object(tick, "run_cmd", lambda *a, **k: self.fake_run(*a, **k)), \
                mock.patch("common.url_safety.socket.getaddrinfo", side_effect=PUBLIC):
            yield

    def status(self):
        return json.loads((self.brand_dir / "site_audit_status.json").read_text(encoding="utf-8"))

    def events(self):
        return [e["kind"] for e in self.db.tables["ops_events"]]

    def last(self):
        return self.db.tables["brand_ops"][0].get("last_site_audit_at")

    def collect_calls(self):
        return [c for c in self.calls if ".collect" in " ".join(c)]


HOME = {"site": {"url": "https://clinic.example.com"}}
BLOG = {"site": {"url": "https://blog.naver.com/clinic_x"}, "owned_url_prefixes": ["blog.naver.com/clinic_x"]}


class RoutingTests(unittest.TestCase):
    def test_naver_blog_routes_to_blog_audit(self):
        env = Env(self, BLOG, artifact=blog_json())
        with env.patched():
            outcome = site_cycle.maybe_run_site_audit(env.ops, env.view)
        self.assertEqual((outcome.kind, outcome.ok, outcome.state), ("blog", True, "ok"))
        calls = env.collect_calls()
        self.assertEqual(len(calls), 1)
        self.assertIn("blog_audit.collect", " ".join(calls[0]))
        self.assertIn("https://blog.naver.com/clinic_x", calls[0])
        self.assertEqual(env.status()["kind"], "blog")

    def test_blog_only_clinic_without_site_url_uses_owned_prefix(self):
        env = Env(self, {"site": {"url": ""}, "owned_url_prefixes": ["blog.naver.com/clinic_x"]}, artifact=blog_json())
        with env.patched():
            outcome = site_cycle.run_site_audit(env.view)
        self.assertEqual(outcome.kind, "blog")
        self.assertIn("https://blog.naver.com/clinic_x", env.collect_calls()[0])

    def test_homepage_routes_to_tech_audit(self):
        env = Env(self, HOME, artifact=tech_json())
        with env.patched():
            outcome = site_cycle.maybe_run_site_audit(env.ops, env.view)
        self.assertEqual((outcome.kind, outcome.ok, outcome.state), ("tech", True, "ok"))
        text = " ".join(env.collect_calls()[0])
        self.assertIn("tech_audit.collect", text)
        self.assertNotIn("blog_audit", text)
        # 판정은 결정적 judge 모듈 — audit_pipeline.judges(LLM)는 쓰지 않는다
        self.assertTrue(any("tech_audit.judge" in " ".join(c) for c in env.calls))
        self.assertFalse(any("audit_pipeline" in " ".join(c) for c in env.calls))

    def test_no_url_is_none_and_retried_later(self):
        env = Env(self, {"site": {"url": ""}})
        with env.patched():
            outcome = site_cycle.maybe_run_site_audit(env.ops, env.view)
        self.assertEqual((outcome.kind, outcome.state, outcome.terminal), ("none", "unknown", False))
        self.assertEqual(env.collect_calls(), [])
        self.assertIsNone(env.last())
        self.assertEqual(env.status()["kind"], "none")


class ScheduleTests(unittest.TestCase):
    def test_is_due_month_boundary_in_kst(self):
        now = datetime(2026, 11, 5, 3, 0, tzinfo=UTC)
        self.assertTrue(site_cycle.is_due(None, now))
        self.assertFalse(site_cycle.is_due("2026-11-01T00:00:00+09:00", now))   # 11/1 00:00 KST = 같은 달
        self.assertFalse(site_cycle.is_due("2026-10-31T16:00:00Z", now))        # = 11/1 01:00 KST
        self.assertTrue(site_cycle.is_due("2026-10-31T14:00:00Z", now))         # = 10/31 23:00 KST
        self.assertTrue(site_cycle.is_due("2026-10-05T00:00:00Z", now))

    def test_runs_before_first_measure_then_monthly_only(self):
        env = Env(self, HOME, artifact=tech_json())
        with env.patched():
            self.assertIsNotNone(site_cycle.maybe_run_site_audit(env.ops, env.view))
            self.assertIsNotNone(env.last())
            self.assertIsNone(site_cycle.maybe_run_site_audit(env.ops, env.view))  # 같은 달 두 번째는 건너뜀
        self.assertEqual(len(env.collect_calls()), 1)
        env.view.ops["last_site_audit_at"] = (datetime.now(UTC) - timedelta(days=40)).isoformat()
        with env.patched():
            self.assertIsNotNone(site_cycle.maybe_run_site_audit(env.ops, env.view))
        self.assertEqual(len(env.collect_calls()), 2)

    def _cycle(self, env, *, budget=True, prompts=(True, "")):
        order = []
        geo = mock.Mock(side_effect=lambda *a, **k: order.append("geo") or {"ok": False, "error": "stop", "run_id": "", "cost": 0.0})
        site = mock.Mock(side_effect=lambda *a, **k: order.append("site"))
        checks = mock.Mock(side_effect=lambda *a, **k: order.append("prompts") or prompts)
        with env.patched(), \
                mock.patch.object(tick, "dashboard_job_alive", return_value=False), \
                mock.patch.object(tick.audit_run, "_brand_lock", lambda d: _free()), \
                mock.patch.object(tick, "budget_allows", return_value=budget), \
                mock.patch.object(tick, "export_caches", return_value=(True, "")), \
                mock.patch.object(tick, "check_prompts_csv", checks), \
                mock.patch.object(tick, "reset_geo_checkpoints", return_value=True), \
                mock.patch.object(tick, "record_cycle_spend"), \
                mock.patch.object(tick.audit_run, "_resolve_effective_config_snapshot", return_value={}), \
                mock.patch.object(tick.audit_run, "_run_geo", geo), \
                mock.patch.object(tick.site_cycle, "maybe_run_site_audit", site):
            tick.execute_cycle(env.ops, env.view, mode="fresh", reason="t")
        return order

    def test_cycle_runs_site_audit_after_checks_and_before_paid_step(self):
        env = Env(self, HOME)
        self.assertEqual(self._cycle(env), ["prompts", "site", "geo"])

    def test_cycle_skips_site_audit_when_budget_blocks_or_prompts_invalid(self):
        env = Env(self, HOME)
        self.assertEqual(self._cycle(env, budget=False), [])
        self.assertEqual(self._cycle(env, prompts=(False, "질문 29개")), ["prompts"])

    def test_site_audit_exception_does_not_stop_measure(self):
        env = Env(self, HOME)
        with env.patched(), mock.patch.object(site_cycle, "run_site_audit", side_effect=RuntimeError("x")):
            self.assertIsNone(site_cycle.maybe_run_site_audit(env.ops, env.view))
        self.assertIn("site_audit.error", env.events())
        self.assertIsNone(env.last())


@contextmanager
def _free():
    yield True


class FailureTests(unittest.TestCase):
    def test_unreachable_site_is_unknown_not_zero_and_measure_continues(self):
        env = Env(self, HOME, artifact=tech_json(root_error=True, status=None))
        with env.patched():
            outcome = site_cycle.maybe_run_site_audit(env.ops, env.view)  # 예외 없이 돌아온다
        self.assertEqual((outcome.ok, outcome.state, outcome.terminal), (False, "unknown", True))
        status = env.status()
        self.assertEqual(status["state"], "unknown")
        self.assertTrue(status["reason"])
        self.assertIsNotNone(env.last())            # 종결 상태라 이번 달은 다시 돌지 않는다
        self.assertIn("site_audit.unknown", env.events())
        self.assertEqual(
            [e["level"] for e in env.db.tables["ops_events"] if e["kind"] == "site_audit.unknown"], ["warn"])

    def test_http_error_page_is_unknown(self):
        env = Env(self, HOME, artifact=tech_json(status=503))
        with env.patched():
            self.assertEqual(site_cycle.run_site_audit(env.view).state, "unknown")

    def test_js_only_site_marked_needs_check(self):
        env = Env(self, HOME, artifact=tech_json(chars=42))
        with env.patched():
            outcome = site_cycle.maybe_run_site_audit(env.ops, env.view)
        self.assertEqual((outcome.ok, outcome.state), (False, "needs_check"))
        self.assertEqual(env.status()["state"], "needs_check")
        self.assertIsNotNone(env.last())

    def test_text_just_over_threshold_is_ok(self):
        env = Env(self, HOME, artifact=tech_json(chars=site_cycle.JS_ONLY_MIN_CHARS))
        with env.patched():
            self.assertEqual(site_cycle.run_site_audit(env.view).state, "ok")

    def test_blog_with_no_readable_posts_needs_check(self):
        env = Env(self, BLOG, artifact=blog_json(posts=0))
        with env.patched():
            self.assertEqual(site_cycle.run_site_audit(env.view).state, "needs_check")

    def test_collector_crash_is_unknown_and_retried_next_cycle(self):
        for kwargs in ({"collect_ok": False}, {"judge_ok": False, "artifact": tech_json()}, {}):  # 마지막: 산출물 없음
            env = Env(self, HOME, **kwargs)
            with env.patched():
                outcome = site_cycle.maybe_run_site_audit(env.ops, env.view)
            self.assertEqual((outcome.ok, outcome.state, outcome.terminal), (False, "unknown", False), kwargs)
            self.assertIsNone(env.last(), kwargs)       # 갱신하지 않아 다음 주기에 다시 돈다
            self.assertEqual(env.status()["state"], "unknown")
            self.assertIn("site_audit.retry", env.events())

    def test_timeout_message_from_run_cmd_is_a_crash(self):
        env = Env(self, HOME)
        env.fake_run = lambda *a, **k: (False, "타임아웃 600s: python -m tech_audit.collect")
        with env.patched(), mock.patch.object(site_cycle, "_run_cmd", env.fake_run):
            self.assertFalse(site_cycle.run_site_audit(env.view).terminal)


class UrlSafetyTests(unittest.TestCase):
    def test_private_and_metadata_targets_are_never_fetched(self):
        for url in ("http://169.254.169.254/latest/meta-data/", "http://localhost:3000", "http://10.0.0.7/", "file:///etc/passwd", "ftp://x.example.com"):
            env = Env(self, {"site": {"url": url}}, artifact=tech_json())
            with env.patched():
                outcome = site_cycle.maybe_run_site_audit(env.ops, env.view)
            self.assertEqual(env.collect_calls(), [], url)
            self.assertEqual((outcome.ok, outcome.state), (False, "unknown"), url)

    def test_subprocess_gets_public_only_env(self):
        seen = {}

        def fake_run_cmd(args, *, cwd, timeout, env=None):
            seen["env"] = env
            return True, ""

        env = Env(self, HOME)
        with mock.patch.object(tick, "run_cmd", fake_run_cmd):
            site_cycle._run_cmd(["x"], cwd=".", timeout=1)
        self.assertEqual(seen["env"]["SITE_AUDIT_PUBLIC_ONLY"], "1")


class SyncTests(unittest.TestCase):
    def test_status_is_synced_even_when_not_ok(self):
        env = Env(self, HOME, artifact=tech_json(chars=3))
        with env.patched():
            site_cycle.maybe_run_site_audit(env.ops, env.view)
        self.assertTrue(any("site-audit-sync.ts" in " ".join(c) and SLUG in c for c in env.calls))

    def test_sync_failure_is_logged_not_raised(self):
        env = Env(self, HOME, artifact=tech_json())
        with env.patched(), mock.patch.object(site_cycle, "sync_status", return_value=(False, "no env")):
            site_cycle.maybe_run_site_audit(env.ops, env.view)
        self.assertIn("site_audit.sync_failed", env.events())


if __name__ == "__main__":
    unittest.main()
