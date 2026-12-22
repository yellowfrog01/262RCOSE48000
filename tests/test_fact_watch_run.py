"""1b 실행기·CLI — 답변 읽기 → 대상 선별 → 추출(대역) → verify → compare. 네트워크·키·DB 없음."""
from __future__ import annotations

import contextlib
import io
import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from fact_watch import contracts, extract, run, store
from fact_watch.reference import reference_from_onboarding, reference_hash

SLUG = "c_tt12ab34"
RUN_ID = "20261101-101500"
NAME = "튼튼피부과의원"
FACTS = {
    "phone": ["02-123-4567"],
    "address": ["서울 강남구 테헤란로 123 5층"],
    "hours": ["평일 10:00~19:00", "토요일 10:00~15:00", "일요일·공휴일 휴진"],
    "staff": ["홍길동 대표원장"],
}


def reference(**facts):
    return reference_from_onboarding({"display_name": NAME, "operator_facts": facts or dict(FACTS)})


def item(field, quote, raw, value="", *, title="", offered=True, about_us=True, assertive=True):
    return {"field": field, "quote": quote, "raw_value": raw, "value": value, "title": title,
            "offered": offered, "about_us": about_us, "assertive": assertive}


def reply(*items):
    return json.dumps({"claims": list(items)}, ensure_ascii=False)


class ScriptedClient:
    """답변 원문에 든 표지(marker)로 응답을 고른다. 동시 호출 수와 호출된 표지를 기록한다."""

    def __init__(self, script, usage=(1000, 200), block=None):
        self.script = script          # {marker: reply text | Exception}
        self.usage = usage
        self.block = block or {}      # {marker: threading.Event} — 풀릴 때까지 기다린다
        self.called = []
        self.calls = []
        self.lock = threading.Lock()
        self.active = 0
        self.max_active = 0
        self.messages = SimpleNamespace(create=self._create)

    def _marker(self, user):
        answer = user.split("<answer>", 1)[1]
        for marker in self.script:
            if marker in answer:
                return marker
        raise AssertionError(f"대본에 없는 답변: {answer[:80]}")

    def _create(self, **kwargs):
        user = kwargs["messages"][0]["content"]
        marker = self._marker(user)
        with self.lock:
            self.calls.append(kwargs)
            self.called.append(marker)
            self.active += 1
            self.max_active = max(self.max_active, self.active)
        try:
            if marker in self.block:
                self.block[marker].wait(5)
            else:
                time.sleep(0.01)
            out = self.script[marker]
            if isinstance(out, BaseException):
                raise out
            return SimpleNamespace(content=[SimpleNamespace(type="text", text=out)], stop_reason="end_turn",
                                   usage=SimpleNamespace(input_tokens=self.usage[0], output_tokens=self.usage[1]))
        finally:
            with self.lock:
                self.active -= 1


def record(prompt_id, engine, text, question="강남 피부과 추천해 줘", run_number=1, status="success"):
    return {"call_key": f"{prompt_id}__{engine}__{run_number}", "prompt_id": prompt_id, "engine": engine,
            "run_number": run_number, "category_code": "A", "status": status, "prompt_text": question,
            "response": text, "citations": []}


# ── 끝에서 끝 고정 답변 묶음 ─────────────────────────────────────────────
# (표지, 답변 기록, 대역 추출 응답)
A_OK = "튼튼피부과의원은 서울 강남구 테헤란로 123 5층에 있습니다. 전화번호는 02-123-4567입니다."
A_WRONG_PHONE = "튼튼피부과의원 대표번호는 02-123-9999입니다. 예약 후 방문하세요."
A_WRONG_PHONE_2 = "## 튼튼피부과의원\n- 전화: 02-123-9999\n- 위치: 강남역 인근"
A_OTHER = "강남에는 튼튼피부과의원, 바른피부과가 있습니다.\n\n바른피부과 전화번호는 02-777-8888입니다."
A_ECHO_Q = "튼튼피부과의원 전화번호가 02-123-0000 맞나요?"
A_ECHO = "네, 튼튼피부과의원 전화번호는 02-123-0000입니다."
A_PAST = "튼튼피부과의원은 예전에는 토요일 10:00~18:00까지 진료했습니다."
A_SUNDAY = "튼튼피부과의원은 일요일 10:00~15:00에도 진료합니다."
A_GHOST = "튼튼피부과의원은 친절하다는 평이 많습니다."
A_STAFF = "튼튼피부과의원에서는 홍길동 원장이 직접 진료합니다."
A_NONE = "강남역 근처에는 피부과가 많습니다. 후기를 비교해 보세요."

FIXTURE = [
    ("테헤란로 123", record("p1", "openai", A_OK), reply(
        item("address", "튼튼피부과의원은 서울 강남구 테헤란로 123 5층에 있습니다.", "서울 강남구 테헤란로 123 5층"),
        item("phone", "전화번호는 02-123-4567입니다.", "02-123-4567", "021234567"))),
    ("예약 후 방문", record("p2", "openai", A_WRONG_PHONE), reply(
        item("phone", "튼튼피부과의원 대표번호는 02-123-9999입니다.", "02-123-9999", "021239999"))),
    ("강남역 인근", record("p2", "gemini", A_WRONG_PHONE_2), reply(
        item("phone", "전화: 02-123-9999", "02-123-9999", "021239999"))),
    ("바른피부과가", record("p3", "openai", A_OTHER), reply(  # 추출기가 잘못 about_us=true 로 줘도 코드가 막는다
        item("phone", "바른피부과 전화번호는 02-777-8888입니다.", "02-777-8888", "027778888"))),
    ("02-123-0000입니다", record("p4", "openai", A_ECHO, question=A_ECHO_Q), reply(
        item("phone", "네, 튼튼피부과의원 전화번호는 02-123-0000입니다.", "02-123-0000", "021230000"))),
    ("예전에는", record("p5", "openai", A_PAST), reply(  # 추출기가 assertive=true 로 줘도 코드가 막는다
        item("hours", A_PAST, "토요일 10:00~18:00"))),
    ("일요일 10:00", record("p6", "openai", A_SUNDAY), reply(
        item("hours", A_SUNDAY, "일요일 10:00~15:00"))),
    ("친절하다는", record("p7", "openai", A_GHOST), reply(  # 원문에 없는 인용문
        item("phone", "튼튼피부과의원 전화번호는 02-000-1111입니다.", "02-000-1111", "020001111"))),
    ("홍길동 원장", record("p8", "openai", A_STAFF), reply(
        item("staff", A_STAFF, "홍길동 원장", "홍길동", title="원장"))),
    ("후기를 비교", record("p9", "openai", A_NONE), reply()),  # 병원 이름이 없어 호출하지 않는다
]


def make_brand(tmp, records, prompts=None):
    brand_dir = Path(tmp) / SLUG
    run_dir = brand_dir / "results" / "runs" / RUN_ID
    run_dir.mkdir(parents=True)
    (brand_dir / "brand_config.json").write_text(json.dumps({
        "brand_slug": SLUG, "brand_name": NAME, "competitors": [{"name": "바른피부과"}]}, ensure_ascii=False),
        encoding="utf-8")
    with open(run_dir / "responses.jsonl", "w", encoding="utf-8") as handle:
        for rec in records:
            handle.write(json.dumps(rec, ensure_ascii=False) + "\n")
        handle.write("{깨진 줄\n")
    if prompts:
        (brand_dir / "prompts.csv").write_text(prompts, encoding="utf-8")
    return brand_dir, run_dir


def fixture_client():
    return ScriptedClient({marker: out for marker, _, out in FIXTURE})


def do_run(run_dir, client, ref=None, **kwargs):
    kwargs.setdefault("budget_usd", 1.0)
    kwargs.setdefault("max_calls", 100)
    return run.run_check(slug=SLUG, run_id=RUN_ID, run_dir=str(run_dir), reference=ref or reference(),
                         client=client, competitors=["바른피부과"], **kwargs)


class EndToEndTest(unittest.TestCase):
    def test_fixed_answer_bundle(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, run_dir = make_brand(tmp, [r for _, r, _ in FIXTURE])
            client = fixture_client()
            row = do_run(run_dir, client)
        self.assertNotIn("후기를 비교", client.called)          # 이름 없는 답변은 부르지 않는다
        self.assertEqual(len(client.called), 9)
        self.assertEqual(row["status"], "done")
        self.assertIsNone(row["error"])
        self.assertEqual((row["answers_total"], row["answers_checked"]), (9, 9))
        self.assertEqual(row["model"], "claude-haiku-5-5")
        self.assertEqual(row["extractor_version"], contracts.EXTRACTOR_VERSION)
        self.assertEqual(row["reference_hash"], reference_hash(reference()))
        self.assertAlmostEqual(row["cost_usd"], round(9 * 0.0002, 4))
        discards = {c["origin"]["prompt_id"]: c["discard_reason"] for c in row["claims"]}
        self.assertEqual(discards["p3"], "not_about_us")
        self.assertEqual(discards["p4"], "echo_of_question")
        self.assertEqual(discards["p5"], "not_assertive")
        self.assertEqual(discards["p7"], "quote_not_found")
        for pid in ("p1", "p2", "p6", "p8"):
            self.assertIsNone(discards[pid], pid)
        for c in row["claims"]:
            self.assertEqual(contracts.validate_claim(c), [], c)
        got = [(f["field"], f["verdict"], f["kind"], f["severity"], len(f["sources"])) for f in row["findings"]]
        self.assertEqual(got, [
            ("phone", "wrong", "phone_wrong", 1, 2),             # 두 엔진이 같은 틀린 번호 → 한 건
            ("hours", "wrong", "open_on_closed_day", 1, 1),
            ("address", "match", None, None, 1),
            ("phone", "match", None, None, 1),
            ("staff", "match", None, None, 1),
        ])
        for f in row["findings"]:
            self.assertEqual(contracts.validate_finding(f), [], f)
        self.assertEqual(contracts.wrong_count(row["findings"]), 2)
        json.dumps(row, ensure_ascii=False)  # DB(jsonb)로 그대로 갈 수 있다

    def test_question_falls_back_to_prompts_csv(self):
        rec = record("p4", "openai", A_ECHO)
        rec.pop("prompt_text")
        with tempfile.TemporaryDirectory() as tmp:
            brand_dir, run_dir = make_brand(tmp, [rec], prompts=f"prompt_id,prompt_text\np4,{A_ECHO_Q}\n")
            client = ScriptedClient({"02-123-0000입니다": FIXTURE[4][2]})
            row = do_run(run_dir, client, prompts_csv=str(brand_dir / "prompts.csv"))
        self.assertEqual(row["claims"][0]["origin"]["question"], A_ECHO_Q)
        self.assertEqual(row["claims"][0]["discard_reason"], "echo_of_question")

    def test_latest_record_per_call_key_and_only_success(self):
        records = [record("p1", "openai", "옛 답변 튼튼피부과의원 테헤란로 123"),
                   record("p1", "openai", A_OK),
                   record("p2", "openai", A_WRONG_PHONE, status="error")]
        with tempfile.TemporaryDirectory() as tmp:
            _, run_dir = make_brand(tmp, records)
            answers = run.load_answers(str(run_dir))
        self.assertEqual([a["call_key"] for a in answers], ["p1__openai__1"])
        self.assertEqual(answers[0]["text"], A_OK)


class BudgetTest(unittest.TestCase):
    def _bound(self, run_dir):
        answers = run.select_targets(run.load_answers(str(run_dir)), reference()["names"])
        return [extract.call_upper_bound_usd(a["text"], a["question"], [NAME], None, "claude-haiku-5-5")
                for a in answers]

    def test_budget_reservation_stops_before_the_call_that_would_exceed(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, run_dir = make_brand(tmp, [r for _, r, _ in FIXTURE])
            bounds = self._bound(run_dir)
            # 실제 비용(0.0002)은 예약액보다 훨씬 작다. 첫 호출 뒤 남은 몫에 둘째 예약이 겨우 들어가고 셋째는 못 들어간다
            budget = 0.0002 + bounds[1] + 0.00005
            self.assertLess(bounds[0], budget)
            self.assertGreater(0.0004 + bounds[2], budget)
            client = fixture_client()
            row = do_run(run_dir, client, budget_usd=budget, max_workers=1)
        self.assertEqual(len(client.called), 2)
        self.assertEqual(row["status"], "done")
        self.assertEqual(row["error"], "partial_budget")
        self.assertEqual((row["answers_total"], row["answers_checked"]), (9, 2))
        self.assertLessEqual(row["cost_usd"], budget)

    def test_budget_too_small_for_any_call(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, run_dir = make_brand(tmp, [r for _, r, _ in FIXTURE])
            client = fixture_client()
            row = do_run(run_dir, client, budget_usd=0.0001)
        self.assertEqual(client.called, [])
        self.assertEqual((row["answers_checked"], row["error"]), (0, "partial_budget"))

    def test_max_calls(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, run_dir = make_brand(tmp, [r for _, r, _ in FIXTURE])
            client = fixture_client()
            row = do_run(run_dir, client, max_calls=3)
        self.assertEqual(len(client.called), 3)
        self.assertEqual((row["answers_checked"], row["error"]), (3, "partial_max_calls"))

    def test_concurrency_is_at_most_four(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, run_dir = make_brand(tmp, [r for _, r, _ in FIXTURE])
            client = fixture_client()
            do_run(run_dir, client, max_workers=10)
        self.assertLessEqual(client.max_active, 4)
        self.assertGreater(client.max_active, 1)

    def test_meter_gets_this_attempt_cost_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, run_dir = make_brand(tmp, [r for _, r, _ in FIXTURE])
            meter = {}
            row = do_run(run_dir, fixture_client(), meter=meter, prior={"cost_usd": 0.5, "attempts": 1})
        self.assertAlmostEqual(meter["cost_usd"], 9 * 0.0002)
        self.assertAlmostEqual(row["cost_usd"], round(0.5 + 9 * 0.0002, 4))
        self.assertEqual(row["attempts"], 2)


class FailedCallCostTest(unittest.TestCase):
    """작업 F(F4): api_error 로 끝난 호출은 사전 예약액(그 호출의 상한 추정치)을 쓴 것으로 센다.
    응답 usage 가 있는 실패(refused·truncated·bad_output)는 실제 비용 그대로."""

    def _bound_of(self, run_dir, marker):
        answer = next(a for a in run.load_answers(str(run_dir)) if marker in a["text"])
        return run._bound(answer, reference(), extract.extract_model())

    def test_api_error_spends_the_reservation(self):
        for exc in (RuntimeError("boom"), TimeoutError("slow")):
            with self.subTest(exc=type(exc).__name__), tempfile.TemporaryDirectory() as tmp:
                script = {marker: out for marker, _, out in FIXTURE}
                script["홍길동 원장"] = exc
                _, run_dir = make_brand(tmp, [r for _, r, _ in FIXTURE])
                meter = {}
                row = do_run(run_dir, ScriptedClient(script), meter=meter, prior={"cost_usd": 0.1, "attempts": 1})
                bound = self._bound_of(run_dir, "홍길동 원장")
                self.assertGreater(bound, 0.0002)
                self.assertAlmostEqual(meter["cost_usd"], 8 * 0.0002 + bound)
                self.assertAlmostEqual(row["cost_usd"], round(0.1 + 8 * 0.0002 + bound, 4))
                self.assertIn("api_error=1", row["error"])

    def test_unexpected_exception_from_extractor_also_spends_the_reservation(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, run_dir = make_brand(tmp, [r for _, r, _ in FIXTURE])
            real = extract.extract_items

            def flaky(client, text, **kw):
                if "홍길동 원장" in text:
                    raise ValueError("unexpected")
                return real(client, text, **kw)

            meter = {}
            with mock.patch.object(extract, "extract_items", side_effect=flaky):
                row = do_run(run_dir, fixture_client(), meter=meter)
            self.assertAlmostEqual(meter["cost_usd"], 8 * 0.0002 + self._bound_of(run_dir, "홍길동 원장"))
            self.assertIn("api_error=1", row["error"])

    def test_failures_with_usage_keep_the_real_cost(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = {marker: out for marker, _, out in FIXTURE}
            script["홍길동 원장"] = "망가진 출력"
            _, run_dir = make_brand(tmp, [r for _, r, _ in FIXTURE])
            meter = {}
            do_run(run_dir, ScriptedClient(script), meter=meter)
        self.assertAlmostEqual(meter["cost_usd"], 9 * 0.0002)


class RetryTest(unittest.TestCase):
    def test_failed_answers_only_are_retried(self):
        script = {marker: out for marker, _, out in FIXTURE}
        script["일요일 10:00"] = "망가진 출력"
        script["홍길동 원장"] = RuntimeError("boom")
        with tempfile.TemporaryDirectory() as tmp:
            brand_dir, run_dir = make_brand(tmp, [r for _, r, _ in FIXTURE])
            cache = brand_dir / "results" / "fact_checks" / f"{RUN_ID}.extract.jsonl"
            first = do_run(run_dir, ScriptedClient(script), cache_path=str(cache))
            self.assertEqual(first["status"], "failed")
            self.assertIn("bad_output", first["error"])
            self.assertIn("api_error", first["error"])
            self.assertEqual((first["answers_total"], first["answers_checked"]), (9, 7))
            self.assertIsNone(first["checked_at"])
            self.assertEqual(contracts.wrong_count(first["findings"]), 1)  # 확인한 답변까지의 결과는 남긴다

            client = fixture_client()
            second = do_run(run_dir, client, prior=first, cache_path=str(cache))
            self.assertEqual(sorted(client.called), ["일요일 10:00", "홍길동 원장"])
            self.assertEqual(second["status"], "done")
            self.assertEqual(second["attempts"], 2)
            self.assertEqual(contracts.wrong_count(second["findings"]), 2)

            # 캐시 파일이 없어도 DB 에 저장된 claims 로 같은 답변을 다시 부르지 않는다(주장이 있는 답변)
            cache.unlink()
            third_client = fixture_client()
            third = do_run(run_dir, third_client, prior=second)
            self.assertNotIn("테헤란로 123", third_client.called)
            self.assertNotIn("예약 후 방문", third_client.called)
            self.assertEqual([f["finding_key"] for f in third["findings"]],
                             [f["finding_key"] for f in second["findings"]])

    def test_zero_claim_answers_are_not_recalled_from_cache(self):
        records = [record("p1", "openai", "튼튼피부과의원은 친절합니다. 마커1")]
        with tempfile.TemporaryDirectory() as tmp:
            brand_dir, run_dir = make_brand(tmp, records)
            cache = brand_dir / "fact.extract.jsonl"
            do_run(run_dir, ScriptedClient({"마커1": reply()}), cache_path=str(cache))
            client = ScriptedClient({"마커1": reply()})
            row = do_run(run_dir, client, cache_path=str(cache), prior={"attempts": 1, "status": "failed"})
        self.assertEqual(client.called, [])
        self.assertEqual((row["answers_checked"], row["status"]), (1, "done"))

    def test_prior_claims_of_other_extractor_version_are_not_reused(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, run_dir = make_brand(tmp, [FIXTURE[0][1]])
            first = do_run(run_dir, fixture_client())
            first["extractor_version"] = "0"
            client = fixture_client()
            do_run(run_dir, client, prior=first)
        self.assertEqual(client.called, ["테헤란로 123"])


class TimeoutTest(unittest.TestCase):
    def test_overall_timeout_keeps_results_so_far_as_failed_attempt(self):
        gate = threading.Event()
        script = {marker: out for marker, _, out in FIXTURE}
        client = ScriptedClient(script, block={"홍길동 원장": gate})
        try:
            with tempfile.TemporaryDirectory() as tmp:
                _, run_dir = make_brand(tmp, [r for _, r, _ in FIXTURE])
                started = time.monotonic()
                row = do_run(run_dir, client, timeout_s=0.5)
                elapsed = time.monotonic() - started
        finally:
            gate.set()
        self.assertLess(elapsed, 3)
        self.assertEqual(row["status"], "failed")
        self.assertEqual(row["error"], "timeout")
        self.assertEqual(row["answers_checked"], 8)
        # 끝나지 않은 호출은 예약액만큼 썼다고 본다(보수적)
        self.assertGreater(row["cost_usd"], 8 * 0.0002)


class SkipTest(unittest.TestCase):
    def test_no_reference_means_no_call(self):
        ref = reference_from_onboarding({"display_name": NAME})
        self.assertFalse(run.has_reference(ref))
        with tempfile.TemporaryDirectory() as tmp:
            _, run_dir = make_brand(tmp, [r for _, r, _ in FIXTURE])
            client = fixture_client()
            row = do_run(run_dir, client, ref=ref)
        self.assertEqual(client.called, [])
        self.assertEqual((row["status"], row["error"], row["cost_usd"]), ("skipped", "no_reference", 0.0))

    def test_unreadable_answers_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            row = do_run(Path(tmp) / "nope", fixture_client())
        self.assertEqual((row["status"], row["error"]), ("failed", "responses_unreadable"))

    def test_unknown_model_price_refuses(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, run_dir = make_brand(tmp, [FIXTURE[0][1]])
            client = fixture_client()
            row = do_run(run_dir, client, model="claude-made-up-9")
        self.assertEqual(client.called, [])
        self.assertEqual((row["status"], row["error"]), ("failed", "unknown_pricing"))


class RecompareTest(unittest.TestCase):
    def test_reference_change_rebuilds_findings_without_llm(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, run_dir = make_brand(tmp, [r for _, r, _ in FIXTURE])
            row = do_run(run_dir, fixture_client())
            new_ref = reference(**{**FACTS, "phone": ["02-123-4567", "02-123-9999"]})
            answers = {a["call_key"]: a for a in run.load_answers(str(run_dir))}
            claims, findings = run.recompare(new_ref, row["claims"], answers=answers, competitors=["바른피부과"])
            claims2, findings2 = run.recompare(new_ref, row["claims"])  # 원문 없이도(저장된 판정 그대로)
        self.assertEqual(contracts.wrong_count(findings), 1)  # 02-123-9999 가 이제 맞는 번호
        self.assertEqual(findings, findings2)
        self.assertEqual(len(claims), len(row["claims"]))


class CliTest(unittest.TestCase):
    def _main(self, argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            try:
                code = run.main(argv)
            except SystemExit as exc:
                code = exc.code
        return code, out.getvalue()

    def _brand(self, tmp):
        brand_dir, run_dir = make_brand(tmp, [r for _, r, _ in FIXTURE])
        ref_file = Path(tmp) / "ref.json"
        ref_file.write_text(json.dumps({"display_name": NAME, "operator_facts": FACTS}, ensure_ascii=False),
                            encoding="utf-8")
        return brand_dir, ref_file

    def test_budget_and_max_calls_are_required(self):
        with tempfile.TemporaryDirectory() as tmp:
            brand_dir, ref_file = self._brand(tmp)
            base = ["--brand", str(brand_dir / "brand_config.json"), "--run-id", RUN_ID, "--reference", str(ref_file)]
            with mock.patch.object(extract, "make_client", side_effect=AssertionError("호출 금지")):
                self.assertNotEqual(self._main(base + ["--max-calls", "5"])[0], 0)
                self.assertNotEqual(self._main(base + ["--budget-usd", "0.1"])[0], 0)

    def test_help_says_manual_runs_are_not_in_ledger(self):
        code, out = self._main(["--help"])
        self.assertEqual(code, 0)
        self.assertIn("비용 원장(spend_ledger)에 기록하지 않는다", " ".join(out.split()))

    def test_dry_run_calls_nothing_and_writes_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            brand_dir, ref_file = self._brand(tmp)
            with mock.patch.object(extract, "make_client", side_effect=AssertionError("호출 금지")), \
                    mock.patch.object(store, "save_check", side_effect=AssertionError("DB 금지")):
                code, out = self._main(["--brand", str(brand_dir / "brand_config.json"), "--run-id", RUN_ID,
                                        "--budget-usd", "0.5", "--max-calls", "120", "--reference", str(ref_file),
                                        "--dry-run"])
            self.assertEqual(code, 0)
            self.assertIn("대상 답변 9", out)
            self.assertFalse((brand_dir / "results" / "fact_checks").exists())

    def test_default_writes_file_only_and_save_writes_db(self):
        with tempfile.TemporaryDirectory() as tmp:
            brand_dir, ref_file = self._brand(tmp)
            argv = ["--brand", str(brand_dir / "brand_config.json"), "--run-id", RUN_ID,
                    "--budget-usd", "0.5", "--max-calls", "120", "--reference", str(ref_file)]
            with mock.patch.object(extract, "make_client", return_value=fixture_client()), \
                    mock.patch.object(store, "save_check", side_effect=AssertionError("DB 금지")), \
                    mock.patch.object(run, "_ops_db", side_effect=AssertionError("DB 금지")):
                code, out = self._main(argv)
            self.assertEqual(code, 0, out)
            saved = json.loads((brand_dir / "results" / "fact_checks" / f"{RUN_ID}.json").read_text(encoding="utf-8"))
            self.assertEqual(saved["status"], "done")
            self.assertEqual(contracts.wrong_count(saved["findings"]), 2)

            db = object()
            with mock.patch.object(extract, "make_client", return_value=fixture_client()), \
                    mock.patch.object(run, "_ops_db", return_value=db), \
                    mock.patch.object(store, "load_check", return_value=None), \
                    mock.patch.object(store, "save_check") as save:
                code, _ = self._main(argv + ["--save", "--out", str(Path(tmp) / "x.json")])
            self.assertEqual(code, 0)
            self.assertEqual(save.call_args.args[0], db)
            self.assertEqual(save.call_args.args[1]["run_id"], RUN_ID)
            self.assertEqual(save.call_args.args[1]["brand_slug"], SLUG)


if __name__ == "__main__":
    unittest.main()
