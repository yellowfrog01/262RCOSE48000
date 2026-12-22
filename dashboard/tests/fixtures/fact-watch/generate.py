"""운영자 화면 시험용 고정 JSON 을 파이썬 fact_watch 의 실제 출력으로 만든다(네트워크·키·DB 없음).

레포 루트에서:  .venv/bin/python dashboard/tests/fixtures/fact-watch/generate.py
추출기 응답만 대역(tests/test_fact_watch_run.py 의 ScriptedClient·고정 답변)이고, 검증·대조·행 조립은 진짜 코드다.
시각만 고정한다. 대조 규칙이 바뀌면 다시 돌려 fixture 를 새로 만든다.
"""
from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT))

from fact_watch import contracts  # noqa: E402
from fact_watch.reference import reference_from_onboarding  # noqa: E402
from tests.test_fact_watch_run import (  # noqa: E402
    FIXTURE, NAME, RUN_ID, SLUG, ScriptedClient, do_run, item, make_brand, record, reference, reply,
)

OUT = Path(__file__).resolve().parent
FIXED_AT = "2026-11-16T05:10:00.000000+00:00"

A_UNKNOWN = "튼튼피부과의원에는 김철수 원장도 진료합니다."
A_PRICE = "튼튼피부과의원 보톡스 100유닛은 5만원입니다."
A_SAT_EARLY = "튼튼피부과의원은 토요일 09:00~15:00 진료합니다."
A_SAT_SHORT = "튼튼피부과의원은 토요일 10:00~13:00 진료합니다."
EXTRA = [
    ("김철수 원장", record("p10", "openai", A_UNKNOWN), reply(
        item("staff", A_UNKNOWN, "김철수 원장", "김철수", title="원장"))),
    ("보톡스 100유닛", record("p11", "perplexity", A_PRICE), reply(
        item("price", A_PRICE, "보톡스 100유닛 5만원"))),
    ("토요일 09:00", record("p12", "openai", A_SAT_EARLY), reply(
        item("hours", A_SAT_EARLY, "토요일 09:00~15:00"))),
    ("토요일 10:00~13:00", record("p13", "gemini", A_SAT_SHORT), reply(
        item("hours", A_SAT_SHORT, "토요일 10:00~13:00"))),
]
ALL = FIXTURE + EXTRA


def fix_times(row):
    for key in ("last_attempt_at", "checked_at"):
        if row.get(key):
            row[key] = FIXED_AT
    return row


def run_rows():
    rows = {}
    with tempfile.TemporaryDirectory() as tmp:
        _, run_dir = make_brand(tmp, [r for _, r, _ in ALL])
        client = ScriptedClient({m: out for m, _, out in ALL})
        rows["done"] = do_run(run_dir, client)
        client = ScriptedClient({m: out for m, _, out in ALL})
        rows["partial"] = do_run(run_dir, client, max_calls=3, max_workers=1)
        script = {m: out for m, _, out in ALL}
        script["예약 후 방문"] = RuntimeError("api down")
        rows["failed"] = do_run(run_dir, ScriptedClient(script), max_workers=1)
        empty = reference_from_onboarding({"display_name": NAME})
        rows["skipped"] = do_run(run_dir, ScriptedClient({}), ref=empty)
    return {k: fix_times(v) for k, v in rows.items()}


def main():
    rows = run_rows()
    for name, row in rows.items():
        assert not [e for c in row["claims"] for e in contracts.validate_claim(c)], name
        assert not [e for f in row["findings"] for e in contracts.validate_finding(f)], name
        (OUT / f"check-{name}.json").write_text(json.dumps(row, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    # 해석하지 못한 원자료가 섞인 기준(운영자 화면의 '고치는 법' 안내용)
    unparsed = reference_from_onboarding({
        "display_name": NAME,
        "operator_facts": {"phone": ["02-123-4567"], "hours": ["격주 토요일 진료, 평일은 전화 문의"],
                           "address": ["서울 강남구 테헤란로 123 5층", "서울 서초구 강남대로 77"], "branch": ["강남점"]},
    })
    (OUT / "reference-unparsed.json").write_text(json.dumps(unparsed, ensure_ascii=False, indent=2) + "\n",
                                                encoding="utf-8")
    meta = {name: {"status": r["status"], "error": r["error"], "answers": [r["answers_checked"], r["answers_total"]],
                   "findings": [(f["field"], f["verdict"], f.get("kind"), f.get("severity"), f.get("note"))
                                for f in r["findings"]],
                   "discards": sorted({c["discard_reason"] for c in r["claims"] if c["discard_reason"]})}
            for name, r in rows.items()}
    print(json.dumps(meta, ensure_ascii=False, indent=1))
    print({k: v["state"] for k, v in unparsed["fields"].items()})


if __name__ == "__main__":
    main()
