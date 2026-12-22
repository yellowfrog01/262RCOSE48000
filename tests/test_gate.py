"""공개 게이트: 측정 결과는 게이트를 통과해야 고객에게 보인다. 걸리면 멈추고 운영자에게 한 번 알린다."""
from __future__ import annotations

import csv
import json
import os
import shutil
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from audit_pipeline.state import _brand_lock
from ops import gate, tick, worker
from pipeline import cost_utils
from tests.test_clinic_worker import FakeDb

UTC = timezone.utc
SLUG = "c_gate0001"
CFG = {"brand_name": "예시의원", "brand_keywords": ["예시의원 강남점"], "location_tiers": [{"name": "강남구", "type": "district", "weight": 8}]}
ENGINES = ("openai", "gemini", "searchapi")
PARSED_COLUMNS = ["run_id", "call_key", "engine", "category_code", "mention_brand", "parse_failed",
                  "parse_estimated_cost_usd", "response_preview"]


def make_run(
    runs_dir, run_id, *, planned=60, success=None, statuses=None, mentions=None, text="강남구 예시의원을 추천합니다",
    cost=0.01, parse_cost=0.0, status="complete", skip=(), category="NEUTRAL",
):
    """03·04 산출물과 같은 모양의 run 디렉터리를 만든다.

    success·statuses·mentions 는 엔진별 값. mentions 는 언급한 답변 수. text 는 문자열 또는 번호 → 문자열.
    """
    run_dir = Path(runs_dir) / run_id
    run_dir.mkdir(parents=True)
    success = {e: planned for e in ENGINES} if success is None else success
    statuses = statuses or {}
    mentions = {e: 0 for e in ENGINES} if mentions is None else mentions
    manifest_engines = {}
    records, rows = [], []
    for engine in ENGINES:
        counts = {"success": success.get(engine, 0), **statuses.get(engine, {})}
        manifest_engines[engine] = {
            "planned_calls": planned, "selected_calls": planned,
            "success_calls": success.get(engine, 0), "status_counts": counts,
        }
        for index in range(success.get(engine, 0)):
            key = f"P{index}|{engine}|1"
            mentioned = index < mentions.get(engine, 0)
            records.append({"call_key": key, "engine": engine, "status": "success",
                            "response": (text(index) if callable(text) else text) if mentioned else "다른 병원을 추천합니다",
                            "cost_usd": cost})
            rows.append({"run_id": run_id, "call_key": key, "engine": engine, "category_code": category,
                         "mention_brand": "Y" if mentioned else "N", "parse_failed": "N",
                         "parse_estimated_cost_usd": parse_cost, "response_preview": ""})
    if "manifest" not in skip:
        (run_dir / "manifest.json").write_text(json.dumps({
            "run_id": run_id, "status": status, "planned_calls": planned * len(ENGINES),
            "artifacts": {"responses_jsonl": "responses.jsonl"}, "engines": manifest_engines,
        }), encoding="utf-8")
    if "responses" not in skip:
        with open(run_dir / "responses.jsonl", "w", encoding="utf-8") as handle:
            for record in records:
                handle.write(json.dumps(record, ensure_ascii=False) + "\n")
    if "parsed" not in skip:
        with open(run_dir / "parsed_results_all.csv", "w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=PARSED_COLUMNS)
            writer.writeheader()
            writer.writerows(rows)
    return str(run_dir)


class GateCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = tmp.name

    def _eval(self, previous=None, cfg=None, **kwargs):
        run_dir = make_run(self.root, "run-now", **kwargs)
        return gate.evaluate_measurement_gate(run_dir, previous, CFG if cfg is None else cfg)


class EvaluateGateTests(GateCase):
    def test_clean_run_passes(self):
        result = self._eval()
        self.assertTrue(result.ok, result.reasons)
        self.assertEqual(result.reasons, [])

    def test_engine_failure_rate_20_percent_holds(self):
        result = self._eval(planned=100, success={"openai": 80, "gemini": 100, "searchapi": 100},
                            statuses={"openai": {"error": 20}})
        self.assertFalse(result.ok)
        self.assertIn("openai", result.reasons[0])

    def test_failure_rate_19_percent_passes(self):
        result = self._eval(planned=100, success={"openai": 81, "gemini": 100, "searchapi": 100},
                            statuses={"openai": {"error": 19}})
        self.assertTrue(result.ok, result.reasons)

    def test_ai_overview_absent_counts_separately_from_failure(self):
        result = self._eval(planned=60, success={"openai": 60, "gemini": 60, "searchapi": 53},
                            statuses={"searchapi": {"empty": 7}})
        self.assertTrue(result.ok, result.reasons)
        self.assertTrue(any("7" in note and "searchapi" in note for note in result.notes), result.notes)

    def test_all_empty_ai_overview_holds(self):
        result = self._eval(planned=60, success={"openai": 60, "gemini": 60, "searchapi": 0},
                            statuses={"searchapi": {"empty": 60}})
        self.assertFalse(result.ok)
        self.assertTrue(any("미노출" in reason for reason in result.reasons), result.reasons)

    def test_half_absent_holds_and_just_under_half_passes(self):
        held = self._eval(planned=60, success={"openai": 60, "gemini": 60, "searchapi": 30},
                          statuses={"searchapi": {"empty": 30}})
        self.assertFalse(held.ok)
        run_dir = make_run(self.root, "run-29", planned=60, success={"openai": 60, "gemini": 60, "searchapi": 31},
                           statuses={"searchapi": {"empty": 29}})
        self.assertTrue(gate.evaluate_measurement_gate(run_dir, None, CFG).ok)

    def test_absence_jump_of_30_points_holds(self):
        previous = self._previous(planned=100, success={"openai": 100, "gemini": 100, "searchapi": 95},
                                  statuses={"searchapi": {"empty": 5}})
        result = self._eval(previous, planned=100, success={"openai": 100, "gemini": 100, "searchapi": 65},
                            statuses={"searchapi": {"empty": 35}})
        self.assertFalse(result.ok)
        self.assertTrue(any("급증" in reason for reason in result.reasons), result.reasons)

    def test_absence_rise_under_30_points_passes(self):
        previous = self._previous(planned=100, success={"openai": 100, "gemini": 100, "searchapi": 95},
                                  statuses={"searchapi": {"empty": 5}})
        result = self._eval(previous, planned=100, success={"openai": 100, "gemini": 100, "searchapi": 66},
                            statuses={"searchapi": {"empty": 34}})
        self.assertTrue(result.ok, result.reasons)

    def test_ai_overview_errors_still_count_with_absences_excluded(self):
        result = self._eval(planned=60, success={"openai": 60, "gemini": 60, "searchapi": 28},
                            statuses={"searchapi": {"empty": 20, "error": 12}})
        self.assertFalse(result.ok)
        self.assertIn("searchapi", result.reasons[0])

    def test_empty_answer_from_other_engine_is_a_failure(self):
        result = self._eval(planned=60, success={"openai": 48, "gemini": 60, "searchapi": 60},
                            statuses={"openai": {"empty": 12}})
        self.assertFalse(result.ok)

    def test_calls_that_never_ran_count_as_failures(self):
        # 회로 차단으로 멈추면 오류 기록은 적어도 응답이 모자란다.
        result = self._eval(planned=100, success={"openai": 60, "gemini": 100, "searchapi": 100},
                            statuses={"openai": {"error": 5}})
        self.assertFalse(result.ok)

    def _previous(self, **kwargs):
        return {"run_id": "run-old", "run_dir": make_run(self.root, "run-old", **kwargs)}

    def test_change_outside_error_range_holds(self):
        previous = self._previous(mentions={e: 30 for e in ENGINES})
        result = self._eval(previous, mentions={e: 5 for e in ENGINES})
        self.assertFalse(result.ok)
        self.assertTrue(any("언급률" in reason for reason in result.reasons), result.reasons)

    def test_change_inside_error_range_passes(self):
        previous = self._previous(mentions={e: 30 for e in ENGINES})
        result = self._eval(previous, mentions={e: 27 for e in ENGINES})
        self.assertTrue(result.ok, result.reasons)

    def test_one_engine_shift_alone_holds(self):
        previous = self._previous(mentions={"openai": 40, "gemini": 30, "searchapi": 30})
        result = self._eval(previous, mentions={"openai": 5, "gemini": 30, "searchapi": 30})
        self.assertFalse(result.ok)
        self.assertTrue(any("openai" in reason for reason in result.reasons), result.reasons)

    def test_change_outside_neutral_questions_is_ignored(self):
        previous = self._previous(mentions={e: 60 for e in ENGINES}, category="BRAND_ONLY")
        result = self._eval(previous, mentions={e: 0 for e in ENGINES}, category="BRAND_ONLY")
        self.assertTrue(result.ok, result.reasons)

    def test_overall_uses_common_engines_only(self):
        row = lambda engine, mentioned: {"engine": engine, "category_code": "NEUTRAL", "mention_brand": "Y" if mentioned else "N"}
        before = [row("openai", i < 50) for i in range(60)] + [row("gemini", i < 5) for i in range(60)]
        now = [row("openai", i < 50) for i in range(60)]
        run_dir = Path(self.root) / "run-old"
        run_dir.mkdir()
        with open(run_dir / "parsed_results_all.csv", "w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=["call_key", "engine", "category_code", "mention_brand"])
            writer.writeheader()
            writer.writerows({"call_key": str(i), **r} for i, r in enumerate(before))
        reasons, notes = gate._check_change(now, {"run_id": "run-old", "run_dir": str(run_dir)})
        self.assertEqual(reasons, [])  # 전 엔진으로 더했으면 55/120 → 50/60 이라 막혔을 것이다
        self.assertTrue(any("gemini" in note for note in notes), notes)

    def test_small_samples_are_not_compared(self):
        previous = self._previous(planned=29, mentions={e: 29 for e in ENGINES})
        result = self._eval(previous, planned=29, mentions={e: 0 for e in ENGINES})
        self.assertFalse(any("언급률" in reason and "전체" not in reason for reason in result.reasons), result.reasons)

    def test_first_run_has_no_change_check(self):
        result = self._eval(None, mentions={e: 50 for e in ENGINES})
        self.assertTrue(result.ok, result.reasons)
        self.assertFalse(any("언급률" in reason for reason in result.reasons))

    def test_unavailable_previous_run_skips_check_with_a_note(self):
        previous = {"run_id": "run-gone", "run_dir": None}
        result = self._eval(previous, mentions={e: 50 for e in ENGINES})
        self.assertTrue(result.ok, result.reasons)
        self.assertTrue(any("run-gone" in note for note in result.notes), result.notes)

    def _region(self, text, count=10, cfg=None, **kwargs):
        return self._eval(cfg=cfg, mentions={"openai": count, "gemini": 0, "searchapi": 0}, text=text, **kwargs)

    def test_brand_mentions_without_expected_region_hold(self):
        # 설정 지역과 다른 곳을 브랜드와 함께 말하는 답변이 반복되면 다른 병원으로 알고 있는 것이다.
        result = self._region("부산 해운대구에 있는 예시의원은 진료 경험이 많습니다.")
        self.assertFalse(result.ok)
        self.assertTrue(any("병원 인식" in reason for reason in result.reasons), result.reasons)

    def test_answer_naming_no_place_is_not_evidence(self):
        self.assertTrue(self._region("예시의원은 상담이 친절하다는 후기가 많습니다.", count=30).ok)

    def test_tier_forms_and_containing_region_match(self):
        cfg = {**CFG, "location_tiers": [{"name": "서울 강남구"}]}
        for text in ("강남역 근처 예시의원", "서울 예시의원", "예시의원(서울특별시 강남구 소재)", "강남 예시의원"):
            self.assertTrue(self._region(text, cfg=cfg).ok, text)
            shutil.rmtree(Path(self.root) / "run-now")

    def test_containing_province_counts_for_city_tier(self):
        cfg = {**CFG, "location_tiers": [{"name": "수원"}]}
        self.assertTrue(self._region("경기도 예시의원은 야간 진료를 합니다.", cfg=cfg).ok)

    def test_place_on_next_list_item_or_far_away_does_not_count(self):
        next_line = self._region("1. 예시의원: 상담이 친절합니다.\n2. 부산 해운대구 다른의원: 야간 진료")
        self.assertTrue(next_line.ok, next_line.reasons)
        shutil.rmtree(Path(self.root) / "run-now")
        far = self._region("예시의원은 " + "상담이 친절하다는 후기가 많은 곳입니다 " * 8 + "부산 해운대구도 있습니다")
        self.assertTrue(far.ok, far.reasons)

    def test_non_neutral_questions_do_not_count(self):
        self.assertTrue(self._region("부산 해운대구 예시의원", category="BRAND_ONLY").ok)

    def test_four_conflicting_rows_are_too_few(self):
        self.assertTrue(self._region("부산 해운대구 예시의원", count=4).ok)

    def test_conflicting_rows_must_be_half_of_rows_with_a_place(self):
        minority = self._region(lambda i: "부산 해운대구 예시의원" if i < 5 else "강남구 예시의원", count=11)
        self.assertTrue(minority.ok, minority.reasons)
        shutil.rmtree(Path(self.root) / "run-now")
        half = self._region(lambda i: "부산 해운대구 예시의원" if i < 5 else "강남구 예시의원", count=10)
        self.assertFalse(half.ok)

    def test_word_that_looks_like_a_place_is_not_one(self):
        for text in ("경기가 어려워도 예시의원은 붐빕니다", "서울대병원 출신 의사가 있는 예시의원"):
            self.assertFalse(gate.korean_places.names_a_place(text.replace("예시의원", "")), text)

    def _brand_cfg(self, brand, tier, **extra):
        return {"brand_name": brand, "location_tiers": [{"name": tier}], **extra}

    def _reset(self):
        shutil.rmtree(Path(self.root) / "run-now")

    def test_place_inside_brand_name_is_not_a_conflict(self):
        cfg = self._brand_cfg("인천예시의원", "부천")
        self.assertTrue(self._region("인천예시의원은 상담이 친절합니다.", cfg=cfg, count=30).ok)

    def test_seoul_named_clinic_in_suwon_passes(self):
        cfg = self._brand_cfg("서울예시의원", "수원")
        self.assertTrue(self._region("서울예시의원은 상담이 친절합니다.", cfg=cfg, count=30).ok)
        self._reset()
        self.assertTrue(self._region("수원 서울예시의원은 야간 진료를 합니다.", cfg=cfg, count=30).ok)

    def test_real_conflict_still_holds_with_place_in_brand_name(self):
        cfg = self._brand_cfg("인천예시의원", "부천")
        self.assertFalse(self._region("대구 수성구의 인천예시의원을 추천합니다.", cfg=cfg).ok)

    def test_place_in_brand_name_is_not_proof_of_own_region(self):
        cfg = self._brand_cfg("부산예시의원", "부산")
        self.assertFalse(self._region("대전 유성구의 부산예시의원을 추천합니다.", cfg=cfg).ok)

    def test_place_in_competitor_name_is_not_a_conflict(self):
        text = "예시의원과 부산다른의원을 비교해 보세요."
        for competitors in ([{"name": "부산다른의원"}], ["부산다른의원"], [{"name": "부산 다른의원"}]):
            cfg = self._brand_cfg("예시의원", "강남구", competitors=competitors)
            self.assertTrue(self._region(text, cfg=cfg, count=30).ok, competitors)
            self._reset()
        # 등록되지 않은 이름이면 이 사전으로는 지명과 구분하지 못한다.
        self.assertFalse(self._region(text, cfg=self._brand_cfg("예시의원", "강남구"), count=30).ok)

    def test_place_in_competitor_name_is_not_proof_of_own_region(self):
        cfg = self._brand_cfg("예시의원", "강남구", competitors=["강남다른의원"])
        self.assertFalse(self._region("부산 해운대구 예시의원과 강남다른의원", cfg=cfg).ok)

    def test_tier_outside_gazetteer_skips_check_with_a_note(self):
        cfg = self._brand_cfg("예시의원", "구월동")
        result = self._region("서울 예시의원을 추천합니다.", cfg=cfg, count=30)
        self.assertTrue(result.ok, result.reasons)
        self.assertTrue(any("구월동" in note and "건너뜀" in note for note in result.notes), result.notes)

    def test_unknown_tier_beside_known_tier_keeps_check(self):
        cfg = {"brand_name": "예시의원", "location_tiers": [{"name": "구월동"}, {"name": "인천"}]}
        self.assertTrue(self._region("구월동 예시의원", cfg=cfg).ok)
        self._reset()
        self.assertFalse(self._region("부산 해운대구 예시의원", cfg=cfg).ok)

    def test_no_configured_region_skips_check_with_a_note(self):
        result = self._region("부산 해운대구 예시의원", cfg={"brand_name": "예시의원"})
        self.assertTrue(result.ok, result.reasons)
        self.assertTrue(any("지역" in note for note in result.notes), result.notes)

    def test_run_cost_over_cap_holds(self):
        result = self._eval(cost=0.05, parse_cost=0.0)  # 180 x 0.05 = $9
        self.assertFalse(result.ok)
        self.assertTrue(any("비용" in reason for reason in result.reasons), result.reasons)

    def test_parse_cost_counts_toward_run_cost(self):
        result = self._eval(cost=0.04, parse_cost=0.01)  # 180 x 0.05 = $9
        self.assertFalse(result.ok)

    def test_run_cost_at_cap_passes(self):
        result = self._eval(planned=80, cost=0.0333)  # 240 x 0.0333 = $7.99
        self.assertTrue(result.ok, result.reasons)

    def test_unreadable_inputs_fail_closed(self):
        for missing in ("manifest", "responses", "parsed"):
            run_dir = make_run(self.root, f"run-{missing}", skip=(missing,))
            result = gate.evaluate_measurement_gate(run_dir, None, CFG)
            self.assertFalse(result.ok, missing)
            self.assertEqual(result.reasons, [gate.INPUT_UNREADABLE], missing)

    def test_malformed_inputs_fail_closed(self):
        run_dir = make_run(self.root, "run-bad-json")
        (Path(run_dir) / "manifest.json").write_text("{", encoding="utf-8")
        self.assertEqual(gate.evaluate_measurement_gate(run_dir, None, CFG).reasons, [gate.INPUT_UNREADABLE])
        run_dir = make_run(self.root, "run-no-rows", success={e: 0 for e in ENGINES}, planned=0)
        self.assertEqual(gate.evaluate_measurement_gate(run_dir, None, CFG).reasons, [gate.INPUT_UNREADABLE])
        self.assertEqual(gate.evaluate_measurement_gate(os.path.join(self.root, "nope"), None, CFG).reasons,
                         [gate.INPUT_UNREADABLE])

    def test_wilson_matches_dashboard_formula(self):
        low, high = gate.wilson_interval(30, 60)
        self.assertAlmostEqual(low, 0.3773, places=3)
        self.assertAlmostEqual(high, 0.6227, places=3)


class AiOverviewFetchTests(unittest.TestCase):
    """AI Overview 본문을 못 가져온 호출은 '안 뜸'이 아니라 실패다."""

    def _call(self, second):
        runner = cost_utils._runner_module()
        first = mock.Mock(ok=True, status_code=200)
        first.json.return_value = {"ai_overview": {"page_token": "tok"}}
        with mock.patch("requests.get", side_effect=[first, second]), \
                mock.patch.object(runner, "SEARCHAPI_API_KEY_VAL", "secret-key", create=True):
            return runner.call_searchapi(object(), "google-ai-overview", "질문", 30)

    def test_http_failure_raises(self):
        runner = cost_utils._runner_module()
        with self.assertRaises(runner.AiOverviewFetchError):
            self._call(mock.Mock(ok=False, status_code=500))

    def test_network_failure_raises_without_leaking_key(self):
        runner = cost_utils._runner_module()
        import requests
        with self.assertRaises(runner.AiOverviewFetchError) as caught:
            self._call(requests.ConnectionError("https://x?api_key=secret-key"))
        self.assertNotIn("secret-key", str(caught.exception))

    def test_failure_is_a_plain_error_that_does_not_stop_the_run(self):
        runner = cost_utils._runner_module()
        retry, circuit, ambiguous, _ = runner.classify_call_error(runner.AiOverviewFetchError("timeout"))
        self.assertEqual((retry, circuit, ambiguous), (False, False, False))

    def test_real_absence_stays_empty(self):
        runner = cost_utils._runner_module()
        only = mock.Mock(ok=True, status_code=200)
        only.json.return_value = {}
        with mock.patch("requests.get", return_value=only), \
                mock.patch.object(runner, "SEARCHAPI_API_KEY_VAL", "secret-key", create=True):
            self.assertEqual(runner.call_searchapi(object(), "google-ai-overview", "질문", 30)["content"], "")


class AiOverviewCoverageTests(unittest.TestCase):
    """AI Overview 가 안 뜬 질문 때문에 03 이 run 전체를 못 쓴다고 판정하면 게이트에 닿지도 못한다."""

    def test_absent_ai_overview_keeps_engine_usable(self):
        runner = cost_utils._runner_module()
        entry = runner.engine_coverage("searchapi", selected=60, success=20, empty=40, minimum=0.8)
        self.assertTrue(entry["usable"])
        self.assertEqual(entry["success_calls"], 20)
        self.assertEqual(entry["not_shown_calls"], 40)

    def test_empty_from_other_engine_does_not_help(self):
        runner = cost_utils._runner_module()
        self.assertFalse(runner.engine_coverage("openai", selected=60, success=20, empty=40, minimum=0.8)["usable"])

    def test_searchapi_errors_still_make_it_unusable(self):
        runner = cost_utils._runner_module()
        self.assertFalse(runner.engine_coverage("searchapi", selected=60, success=10, empty=10, minimum=0.8)["usable"])


class CycleCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.brands_dir = tmp.name
        self.brand_dir = Path(tmp.name) / SLUG
        self.runs = self.brand_dir / "results" / "runs"
        self.runs.mkdir(parents=True)
        (self.brand_dir / "brand_config.json").write_text(json.dumps(CFG, ensure_ascii=False), encoding="utf-8")
        for target, kwargs in (
            (tick, {"BRANDS_DIR": tmp.name}),
            (tick, {"export_caches": mock.Mock(return_value=(True, ""))}),
            (tick, {"check_prompts_csv": mock.Mock(return_value=(True, ""))}),
            (tick.site_cycle, {"maybe_run_site_audit": mock.Mock()}),
            (tick.audit_run, {"_resolve_effective_config_snapshot": mock.Mock(return_value={})}),
        ):
            patcher = mock.patch.multiple(target, **kwargs)
            patcher.start()
            self.addCleanup(patcher.stop)
        env = mock.patch.dict(os.environ, {"CLINIC_APP_URL": "https://app.example"})
        env.start()
        self.addCleanup(env.stop)
        self.publish = self._start(mock.patch.object(tick, "publish_run", return_value=(True, "")))
        self.mail = self._start(mock.patch.object(tick.notify, "send_customer_mail", return_value=True))
        self.alert = self._start(mock.patch.object(tick.notify, "alert_operator", return_value=True))

    def _start(self, patcher):
        started = patcher.start()
        self.addCleanup(patcher.stop)
        return started

    def _db(self, *, status="audit_ready", ops=None, published=None, onboarding=True):
        ops_row = {"brand_slug": SLUG, "cycle_enabled": True, "max_calls": 180, "max_cost_usd": 8,
                   "audit_interval_days": 30, "consecutive_failures": 0, **(ops or {})}
        return FakeDb(
            accounts=[{"brand_slug": SLUG, "email": "owner@clinic.example"}],
            brand_onboarding=([{"brand_slug": SLUG, "display_name": "예시의원", "status": status, "version": 4}]
                              if onboarding else []),
            brands=[{"slug": SLUG, "name": "예시의원", "status": "active", "latest_published_run_id": published}],
            brand_ops=[ops_row], ops_events=[], ops_requests=[], spend_ledger=[],
        )

    def _view(self, db):
        return tick.World(db, only=SLUG).views[0]

    def _status(self, db):
        return db.tables["brand_onboarding"][0]["status"]

    def _ops(self, db):
        return db.tables["brand_ops"][0]

    def _events(self, db, prefix):
        return [e for e in db.tables["ops_events"] if str(e.get("kind", "")).startswith(prefix)]

    def _tick(self, db, times=1):
        for _ in range(times):
            tick.tick_brand(tick.Ops(db), self._view(db))

    def _geo(self, run_id="run-1"):
        return self._start(mock.patch.object(
            tick.audit_run, "_run_geo",
            return_value={"ok": True, "run_id": run_id, "cost": 1.0, "error": ""}))

    def _good_run(self, run_id="run-1", **kwargs):
        return make_run(self.runs, run_id, **kwargs)

    def _bad_run(self, run_id="run-1"):
        return make_run(self.runs, run_id, planned=100, success={"openai": 50, "gemini": 100, "searchapi": 100},
                        statuses={"openai": {"error": 50}})


class FirstMeasurementTests(CycleCase):
    def test_passing_run_is_published_then_customer_notified(self):
        self._good_run()
        geo = self._geo()
        order = []
        self.publish.side_effect = lambda *a, **k: (order.append("publish"), (True, ""))[1]
        self.mail.side_effect = lambda *a, **k: (order.append("mail"), True)[1]
        db = self._db()
        self._tick(db)
        geo.assert_called_once()
        self.assertEqual(order, ["publish", "mail"])
        self.assertEqual(self.mail.call_args.args[1], "results_ready")
        self.assertEqual(self.mail.call_args.args[2]["url"], f"https://app.example/{SLUG}")
        self.assertEqual(self._status(db), "live")
        self.assertEqual(self._ops(db)["last_published_run_id"], "run-1")
        self.assertIsNone(self._ops(db)["report_due_run_id"])
        self.assertEqual(self._ops(db)["next_action"], "wait_cycle")
        moves = [e["message"] for e in self._events(db, "transition")]
        self.assertEqual(moves, ["온보딩 상태 audit_ready → auditing", "온보딩 상태 auditing → gate",
                                 "온보딩 상태 gate → live"])
        self.alert.assert_not_called()

    def test_status_is_auditing_while_measuring(self):
        self._good_run()
        geo = self._geo()
        db = self._db()
        seen = []
        geo.side_effect = lambda *a, **k: (seen.append(self._status(db)),
                                           {"ok": True, "run_id": "run-1", "cost": 1.0, "error": ""})[1]
        self._tick(db)
        self.assertEqual(seen, ["auditing"])

    def test_budget_block_leaves_status_at_audit_ready(self):
        geo = self._geo()
        db = self._db()
        with mock.patch.object(tick.budget_guard, "can_start", return_value=(False, "상한")):
            self._tick(db)
        geo.assert_not_called()
        self.assertEqual(self._status(db), "audit_ready")

    def test_failed_move_to_auditing_does_not_stop_measuring(self):
        self._good_run()
        geo = self._geo()
        db = self._db()
        real = tick.Ops.transition
        def flaky(ops, view, from_statuses, to, patch=None):
            return False if to == "auditing" else real(ops, view, from_statuses, to, patch)
        with mock.patch.object(tick.Ops, "transition", flaky):
            self._tick(db)
        geo.assert_called_once()
        self.assertEqual(self._status(db), "live")

    def test_held_run_is_not_published_and_operator_alerted(self):
        self._bad_run()
        geo = self._geo()
        db = self._db()
        self._tick(db)
        self.publish.assert_not_called()
        self.mail.assert_not_called()
        self.assertEqual(self._status(db), "held")
        self.assertIn("openai", self._ops(db)["held_reason"])
        self.assertEqual(self._ops(db)["next_action"], "held")
        self.alert.assert_called_once()
        self.assertIn("openai", self.alert.call_args.args[1])
        self.assertEqual(self._events(db, "gate.held")[0]["payload"]["origin"], "first")
        # 멈춘 동안은 다시 재지 않고 다시 알리지 않는다.
        self._tick(db, times=3)
        geo.assert_called_once()
        self.alert.assert_called_once()
        self.assertEqual(len(self._events(db, "gate.held")), 1)

    def test_alert_that_could_not_be_sent_is_retried(self):
        self._bad_run()
        self._geo()
        self.alert.return_value = False
        db = self._db()
        self._tick(db)
        self.alert.return_value = True
        self._tick(db, times=3)
        self.assertEqual(self.alert.call_count, 2)

    def test_unreadable_gate_input_holds(self):
        make_run(self.runs, "run-1", skip=("parsed",))
        self._geo()
        db = self._db()
        self._tick(db)
        self.publish.assert_not_called()
        self.assertEqual(self._status(db), "held")
        self.assertEqual(self._ops(db)["held_reason"], gate.INPUT_UNREADABLE)

    def test_missing_brand_config_holds(self):
        self._good_run()
        (self.brand_dir / "brand_config.json").unlink()
        self._geo()
        db = self._db()
        self._tick(db)
        self.publish.assert_not_called()
        self.assertEqual(self._ops(db)["held_reason"], gate.INPUT_UNREADABLE)

    def test_crash_in_gate_resumes_evaluation_without_measuring(self):
        self._good_run()
        geo = self._geo()
        db = self._db(status="gate", ops={"last_audit_run_id": "run-1"})
        self._tick(db)
        geo.assert_not_called()
        self.publish.assert_called_once()
        self.assertEqual(self._status(db), "live")

    def test_crash_in_gate_after_publish_does_not_publish_twice(self):
        self._good_run()
        db = self._db(status="gate", published="run-1", ops={"last_audit_run_id": "run-1"})
        self._tick(db)
        self.publish.assert_not_called()
        self.assertEqual(self._status(db), "live")

    def test_publish_failure_in_gate_is_retried_without_measuring(self):
        self._good_run()
        geo = self._geo()
        self.publish.return_value = (False, "boom")
        db = self._db()
        self._tick(db)
        self.assertEqual(self._status(db), "gate")
        self.assertEqual(self._ops(db)["consecutive_failures"], 1)
        self._ops(db)["last_failure_at"] = (datetime.now(UTC) - timedelta(hours=2)).isoformat()
        self.publish.return_value = (True, "")
        self._tick(db)
        geo.assert_called_once()
        self.assertEqual(self._status(db), "live")


class LiveClinicTests(CycleCase):
    def _live_db(self):
        return self._db(status="live", published="run-0", ops={
            "last_published_run_id": "run-0", "last_audit_run_id": "run-0",
            "next_audit_at": (datetime.now(UTC) - timedelta(days=1)).isoformat(),
        })

    def test_live_clinic_stays_live_while_measuring_and_publishes(self):
        self._good_run()
        geo = self._geo()
        db = self._live_db()
        seen = []
        geo.side_effect = lambda *a, **k: (seen.append(self._status(db)),
                                           {"ok": True, "run_id": "run-1", "cost": 1.0, "error": ""})[1]
        self._tick(db)
        self.assertEqual(seen, ["live"])
        self.assertEqual(self._status(db), "live")
        self.publish.assert_called_once()
        self.assertEqual(self._events(db, "transition"), [])
        self.assertEqual(self.mail.call_args.args[1], "results_ready")

    def test_live_hold_keeps_published_run_and_remembers_origin(self):
        self._bad_run()
        self._geo()
        db = self._live_db()
        self._tick(db)
        self.assertEqual(self._status(db), "held")
        self.assertEqual(self._ops(db)["last_published_run_id"], "run-0")
        self.assertEqual(db.tables["brands"][0]["latest_published_run_id"], "run-0")
        self.assertEqual(self._events(db, "gate.held")[0]["payload"]["origin"], "live")
        self.publish.assert_not_called()

    def test_change_compares_against_last_published_run(self):
        make_run(self.runs, "run-0", mentions={e: 30 for e in ENGINES})
        self._good_run(mentions={e: 5 for e in ENGINES})
        self._geo()
        db = self._live_db()
        self._tick(db)
        self.assertEqual(self._status(db), "held")
        self.assertIn("언급률", self._ops(db)["held_reason"])

    def test_missing_previous_run_does_not_hold_and_is_noted_in_event(self):
        self._good_run()
        self._geo()
        db = self._live_db()
        self._tick(db)
        self.assertEqual(self._status(db), "live")
        evaluated = self._events(db, "gate.evaluated")[0]
        self.assertTrue(any("run-0" in note for note in evaluated["payload"]["notes"]))

    def test_crash_before_gate_resumes_without_measuring(self):
        self._good_run()
        geo = self._geo()
        db = self._live_db()
        self._ops(db)["last_audit_run_id"] = "run-1"
        state = {"stages": {f"geo.0{n}": {"status": "success", "run_id": "run-1"} for n in (3, 4, 5, 6)}}
        tick.audit_run._write_state(str(self.brand_dir), state)
        self._tick(db)
        geo.assert_not_called()
        self.publish.assert_called_once()
        self.assertEqual(self._ops(db)["last_published_run_id"], "run-1")

    def test_failed_run_is_not_resumed_as_ready(self):
        self._good_run()
        db = self._live_db()
        self._ops(db)["last_audit_run_id"] = "run-1"
        self._ops(db)["next_audit_at"] = (datetime.now(UTC) + timedelta(days=5)).isoformat()
        state = {"stages": {"geo.03": {"status": "success", "run_id": "run-1"},
                            "geo.04": {"status": "failed", "run_id": "run-1"}}}
        tick.audit_run._write_state(str(self.brand_dir), state)
        self._tick(db)
        self.publish.assert_not_called()

    def test_clinic_without_onboarding_row_can_still_be_held(self):
        self._bad_run()
        geo = self._geo()
        db = self._db(onboarding=False, published="run-0", ops={
            "last_published_run_id": "run-0", "last_audit_run_id": "run-0",
            "next_audit_at": (datetime.now(UTC) - timedelta(days=1)).isoformat(),
        })
        self._tick(db, times=3)
        geo.assert_called_once()
        self.publish.assert_not_called()
        self.assertEqual(self._ops(db)["next_action"], "held")

    def test_failed_transition_to_held_heals_on_next_tick(self):
        self._bad_run()
        self._geo()
        db = self._live_db()
        real = tick.Ops.transition
        with mock.patch.object(tick.Ops, "transition", return_value=False):
            self._tick(db)
        self.assertEqual(self._status(db), "live")
        self.assertTrue(self._ops(db)["held_reason"])
        with mock.patch.object(tick.Ops, "transition", real):
            self._tick(db)
        self.assertEqual(self._status(db), "held")


class ReleaseHoldTests(CycleCase):
    def _held_db(self, *, published=None, reason="openai 실패율 50%"):
        ops = {"last_audit_run_id": "run-1", "held_reason": reason, "next_action": "held"}
        if published:
            ops["last_published_run_id"] = published
        return self._db(status="held", published=published, ops=ops)

    def _release(self, db, **payload):
        return worker.handle_release_hold(db, {"brand_slug": SLUG, "payload": payload})

    def test_handler_is_registered(self):
        self.assertIs(worker.HANDLERS["release_hold"], worker.handle_release_hold)

    def test_release_hold_publishes_exactly_once(self):
        self._bad_run()
        db = self._held_db()
        self._release(db)
        self.publish.assert_called_once()
        self.assertEqual(self.publish.call_args.args[1], "run-1")
        self.assertEqual(self._status(db), "live")
        self.assertIsNone(self._ops(db)["held_reason"])
        self.assertEqual(self._ops(db)["last_published_run_id"], "run-1")
        self.assertTrue(self._ops(db)["next_audit_at"])
        self.assertEqual(self.mail.call_count, 1)
        self._release(db)
        self.publish.assert_called_once()
        self.assertEqual(self.mail.call_count, 1)

    def test_retry_after_crash_between_publish_and_finish_does_not_republish(self):
        self._bad_run()
        db = self._held_db()
        db.tables["brands"][0]["latest_published_run_id"] = "run-1"  # 07 은 끝났는데 기록 전에 죽음
        self._release(db)
        self.publish.assert_not_called()
        self.assertEqual(self._status(db), "live")
        self.assertEqual(self._ops(db)["last_published_run_id"], "run-1")

    def test_failed_publish_stays_held_and_retries(self):
        self._bad_run()
        self.publish.return_value = (False, "boom")
        db = self._held_db()
        with self.assertRaises(RuntimeError):
            self._release(db)
        self.assertEqual(self._status(db), "held")
        self.assertTrue(self._ops(db)["held_reason"])
        self.mail.assert_not_called()

    def test_release_of_clinic_not_on_hold_does_nothing(self):
        db = self._db(status="live", published="run-0")
        self.assertIn("skipped", self._release(db))
        self.publish.assert_not_called()

    def test_unknown_action_is_terminal(self):
        with self.assertRaises(worker.TerminalFailure):
            self._release(self._held_db(), action="explode")

    def test_recheck_publishes_when_run_now_passes(self):
        self._good_run()  # 보류 사유가 사라진 뒤(예: 보강 수집) 다시 점검하면 통과한다
        db = self._held_db()
        result = self._release(db, action="recheck")
        self.publish.assert_called_once()
        self.assertEqual(self._status(db), "live")
        self.assertIsNone(self._ops(db)["held_reason"])
        self.assertTrue(result)

    def test_recheck_still_failing_stays_held_with_fresh_reason(self):
        self._bad_run()
        db = self._held_db(reason="오래된 사유")
        self._release(db, action="recheck")
        self.publish.assert_not_called()
        self.assertEqual(self._status(db), "held")
        self.assertNotEqual(self._ops(db)["held_reason"], "오래된 사유")
        self.assertTrue(self._events(db, "gate.evaluated"))

    def test_recheck_of_clinic_not_on_hold_does_nothing(self):
        db = self._db(status="live", published="run-0")
        self.assertIn("skipped", self._release(db, action="recheck"))
        self.publish.assert_not_called()

    def test_recheck_without_run_is_terminal(self):
        db = self._held_db()
        self._ops(db)["last_audit_run_id"] = None
        with self.assertRaises(worker.TerminalFailure):
            self._release(db, action="recheck")

    def test_lock_defers(self):
        self._bad_run()
        db = self._held_db()
        with _brand_lock(str(self.brand_dir)) as acquired:
            self.assertTrue(acquired)
            with self.assertRaises(worker.Deferred):
                self._release(db)
        self.publish.assert_not_called()

    def test_discard_of_first_run_goes_back_to_audit_ready_and_measures_fresh(self):
        self._bad_run()
        (self.runs.parent / "latest_run.txt").write_text("run-1", encoding="utf-8")
        db = self._held_db()
        self._release(db, action="discard")
        self.publish.assert_not_called()
        self.assertEqual(self._status(db), "audit_ready")
        self.assertIsNone(self._ops(db)["held_reason"])
        view = self._view(db)
        self.assertEqual(tick.local_unpublished_run(view), "")  # 버린 run 을 다시 채택하면 영원히 돈다

    def test_discard_of_live_run_returns_to_live_and_schedules_next(self):
        self._bad_run()
        db = self._held_db(published="run-0")
        before = datetime.now(UTC)
        self._release(db, action="discard")
        self.assertEqual(self._status(db), "live")
        self.assertEqual(self._ops(db)["last_published_run_id"], "run-0")
        next_at = tick.parse_ts(self._ops(db)["next_audit_at"])
        self.assertGreater(next_at, before + timedelta(days=29))
        geo = self._geo()
        self._tick(db)
        geo.assert_not_called()  # 버린 run 도 다음 예약 전에는 재측정도 재발행도 없다
        self.publish.assert_not_called()

    def test_discard_clears_blocked_state(self):
        self._bad_run()
        db = self._held_db()
        self._ops(db).update({"blocked_reason": "publish: boom", "blocked_at": "2026-11-05T00:00:00+00:00",
                              "consecutive_failures": 3})
        self._release(db, action="discard")
        self.assertIsNone(self._ops(db)["blocked_reason"])
        self.assertIsNone(self._ops(db)["blocked_at"])
        self.assertEqual(self._ops(db)["consecutive_failures"], 0)

    def test_discard_then_measure_passes_budget_check(self):
        self._bad_run()
        db = self._held_db()
        self._release(db, action="discard")
        geo = self._geo("run-2")
        with mock.patch.object(tick.budget_guard, "can_start", return_value=(False, "상한")) as can_start:
            self._tick(db)
        can_start.assert_called()
        geo.assert_not_called()

    def test_manual_measure_refused_while_held(self):
        self._bad_run()
        geo = self._geo()
        db = self._held_db()
        req = {"id": "r1", "kind": "run_audit", "payload": {}}
        db.tables["ops_requests"].append(dict(req))
        tick.handle_request(tick.Ops(db), self._view(db), req)
        geo.assert_not_called()
        self.assertEqual(db.tables["ops_requests"][0]["status"], "failed")


class ResultsMailTests(CycleCase):
    def test_failed_mail_retries_on_later_tick_and_alerts_once(self):
        self._good_run()
        self._geo()
        self.mail.return_value = False
        db = self._db()
        self._tick(db)
        self.assertEqual(self._status(db), "live")
        self.assertEqual(self._ops(db)["report_due_run_id"], "run-1")
        self._ops(db)["next_audit_at"] = (datetime.now(UTC) + timedelta(days=5)).isoformat()
        self._tick(db, times=2)
        self.alert.assert_called_once()
        self.mail.return_value = True
        calls = self.mail.call_count
        self._tick(db, times=3)
        self.assertEqual(self.mail.call_count, calls + 1)
        self.assertIsNone(self._ops(db)["report_due_run_id"])

    def test_mail_is_once_per_run(self):
        db = self._db(status="live", published="run-1", ops={
            "report_due_run_id": "run-1", "last_published_run_id": "run-1", "last_audit_run_id": "run-1",
            "next_audit_at": (datetime.now(UTC) + timedelta(days=5)).isoformat(),
        })
        db.tables["ops_events"].append({"brand_slug": SLUG, "kind": "results_ready.mailed:run-1"})
        self._tick(db)
        self.mail.assert_not_called()
        self.assertIsNone(self._ops(db)["report_due_run_id"])

    def test_mail_retry_runs_while_blocked(self):
        db = self._db(status="live", published="run-1", ops={
            "report_due_run_id": "run-1", "last_published_run_id": "run-1", "last_audit_run_id": "run-1",
            "blocked_reason": "geo: boom", "blocked_at": "2026-11-05T00:00:00+00:00",
        })
        self._tick(db)
        self.assertEqual(self.mail.call_args.args[1], "results_ready")
        self.assertIsNone(self._ops(db)["report_due_run_id"])
        self.assertEqual(self._ops(db)["next_action"], "blocked")

    def test_report_send_is_no_longer_a_human_step(self):
        self.assertNotIn("report_send", tick.HUMAN_ACTIONS)
        self.assertIn("held", tick.HUMAN_ACTIONS)
        db = self._db(status="live", published="run-1", ops={
            "report_due_run_id": "run-1", "last_published_run_id": "run-1", "last_audit_run_id": "run-1",
            "next_audit_at": (datetime.now(UTC) + timedelta(days=5)).isoformat(),
        })
        self.mail.return_value = False
        self._tick(db)
        self.assertEqual(self._ops(db)["next_action"], "wait_cycle")

    def test_report_sent_request_is_still_accepted(self):
        db = self._db(status="live", published="run-1", ops={"report_due_run_id": "run-1"})
        req = {"id": "r1", "kind": "report_sent", "payload": {}}
        db.tables["ops_requests"].append(dict(req))
        tick.handle_request(tick.Ops(db), self._view(db), req)
        self.assertEqual(db.tables["ops_requests"][0]["status"], "done")


class ConsecutiveFailureAlertTests(CycleCase):
    def test_third_failure_blocks_and_alerts_once_per_incident(self):
        db = self._db()
        ops = tick.Ops(db)
        view = self._view(db)
        ops.record_failure(view, "geo", "boom")
        ops.record_failure(view, "geo", "boom")
        self.alert.assert_not_called()
        ops.record_failure(view, "geo", "boom")
        self.assertTrue(self._ops(db)["blocked_reason"])
        self.alert.assert_called_once()
        self.assertIn("boom", self.alert.call_args.args[1])
        ops.record_failure(view, "geo", "boom")  # 사람이 '지금 측정'을 눌러 또 실패해도 같은 건이다
        self.alert.assert_called_once()
        ops.clear_failures(view)
        for _ in range(3):
            ops.record_failure(view, "geo", "again")
        self.assertEqual(self.alert.call_count, 2)

    def test_alert_that_could_not_be_sent_is_retried_on_later_ticks(self):
        db = self._db()
        ops = tick.Ops(db)
        view = self._view(db)
        self.alert.return_value = False
        for _ in range(3):
            ops.record_failure(view, "geo", "boom")
        self.alert.assert_called_once()
        self.alert.return_value = True
        self._tick(db, times=3)
        self.assertEqual(self.alert.call_count, 2)

    def test_further_failure_keeps_the_incident_identity(self):
        db = self._db()
        ops = tick.Ops(db)
        view = self._view(db)
        for _ in range(3):
            ops.record_failure(view, "geo", "boom")
        first = self._ops(db)["blocked_at"]
        ops.record_failure(view, "geo", "other")
        self.assertEqual(self._ops(db)["blocked_at"], first)
        self.assertEqual(self._ops(db)["blocked_reason"], "geo: boom")


if __name__ == "__main__":
    unittest.main()
