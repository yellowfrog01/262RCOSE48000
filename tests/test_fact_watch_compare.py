"""AI 오답 감시 — 대조기 회귀 시험. 표 형태 사례로 일치·틀림·확인 필요·기준 없음을 고정한다.

오탐(맞는 말을 틀렸다고 하는 것)을 내지 않는 것이 이 기능의 핵심이다.
"""
from __future__ import annotations

import copy
import unittest

from fact_watch import contracts
from fact_watch.compare import claim_value, compare, normalized_claim_key
from fact_watch.reference import build_reference

FACTS = {
    "phone": {"source": "operator", "raw": ["02-123-4567", "대표번호 1588-1234"]},
    "address": {"source": "customer", "raw": ["서울특별시 강남구 테헤란로 123, 5층 501호 (역삼동)"]},
    "hours": {"source": "customer", "raw": [
        "평일 10:00~19:00", "토요일 10:00~15:00", "목요일 휴진", "일요일·공휴일 휴진", "점심시간 13:00~14:00"]},
    "staff": {"source": "research", "raw": ["홍길동 대표원장(피부과 전문의)", "김영희 원장", "이철수 부원장"]},
    "products": {"source": "research", "raw": ["여드름 치료", "보톡스·필러", "레이저 토닝"]},
    "prices": {"source": "operator", "raw": ["보톡스 100유닛 5만원", "리쥬란 1cc 25~30만원"]},
}


def ref(branch=None, facts=None):
    return build_reference({"names": ["튼튼피부과"], "branch": branch, "facts": copy.deepcopy(facts or FACTS)})


_N = [0]


def claim(field, raw, value=None, *, engine="openai", prompt="p1", branch_mismatch=False, discard=None, quote=None):
    _N[0] += 1
    c = {
        "claim_id": f"c{_N[0]}", "field": field, "raw_value": raw, "value": value,
        "quote": quote or f"튼튼피부과 {raw}", "about_us": True, "assertive": True,
        "origin": {"kind": "ai_answer", "engine": engine, "prompt_id": prompt, "run_number": 1, "call_key": "k",
                   "question": "강남 피부과 추천"},
        "branch_mismatch": branch_mismatch,
    }
    if discard:
        c["discard_reason"] = discard
    return c


def one(reference, c):
    out = compare(reference, [c])
    assert len(out) == 1, out
    for f in out:
        assert contracts.validate_finding(f) == [], (f, contracts.validate_finding(f))
    return out[0]


class MatchTest(unittest.TestCase):
    """일치여야 하는 것."""

    CASES = [
        ("phone", "02-123-4567"), ("phone", "+82 2 123 4567"), ("phone", "02.123.4567"), ("phone", "(02) 123-4567"),
        ("phone", "1588-1234"), ("phone", "+82-2-123-4567"),
        ("address", "서울특별시 강남구 테헤란로 123"), ("address", "서울 강남구 테헤란로 123"),
        ("address", "서울시 강남구 테헤란로 123 5층"), ("address", "강남구 테헤란로 123, 501호"),
        ("address", "테헤란로 123"), ("address", "서울 강남구 테헤란로123 (역삼동)"), ("address", "서울 강남구"),
        ("hours", "평일 10:20~19:00"), ("hours", "평일 10:00~18:40"), ("hours", "평일 09:30~19:30"),
        ("hours", "월~금 오전 10시~오후 7시"), ("hours", "월요일 10:00~19:00"), ("hours", "토요일 10시~15시"),
        ("hours", "토 10:00~14:40"), ("hours", "일요일 휴진"), ("hours", "공휴일 휴진"), ("hours", "목요일 휴진"),
        ("hours", "월·화·수·금 10:00-19:00"), ("hours", "토요일 진료"), ("hours", "평일 10시 반~7시"),
        # 묶어 말한 규칙의 예외(목·일 휴진, 토 15시 마감)는 과반이 맞으면 비교하지 않는다 — 쉬는 날·시각 모두
        ("hours", "매일 10:00~19:00"), ("hours", "월~토 10:00~19:00 진료"),
        ("closed_days", "일요일, 공휴일 휴진"), ("closed_days", "목요일 휴진"), ("closed_days", "일요일"),
        ("staff", "홍길동 원장"), ("staff", "홍길동 대표원장"), ("staff", "홍길동 병원장"), ("staff", "대표원장 홍길동"),
        ("staff", "김영희 전문의"), ("staff", "이철수 부원장"), ("staff", "홍길동 원장님"),
        ("price", "보톡스 100유닛 5만원"), ("price", "보톡스 100unit 50,000원"), ("price", "리쥬란 1cc 27만원"),
    ]

    def test_matches(self):
        reference = ref()
        for field, raw in self.CASES:
            with self.subTest(field=field, raw=raw):
                f = one(reference, claim(field, raw))
                self.assertEqual(f["verdict"], "match", f)
                self.assertIsNone(f["severity"])
                self.assertIsNone(f["kind"])

    def test_structured_values_from_extractor(self):
        reference = ref()
        for field, raw, value in [
            ("staff", "홍 원장", {"name": "홍길동", "title": "원장"}),
            ("services", "보톡스 가능", {"service": "보톡스", "offered": True}),
            ("status", "운영 중", "open"),
            ("hours", "토요일엔 열어요", {"sat": {"open": "10:00", "close": "15:00"}}),
            ("closed_days", "그 날은 쉼", ["sun"]),
        ]:
            with self.subTest(field=field):
                self.assertEqual(one(reference, claim(field, raw, value))["verdict"], "match")


class WrongTest(unittest.TestCase):
    """틀림이어야 하는 것 — 계약 심각도 표 1·2단계 kind 전부."""

    CASES = [
        ("status", "폐업했습니다", "closed", "closed_or_moved", 1),
        ("status", "다른 곳으로 이전했습니다", "moved", "closed_or_moved", 1),
        ("status", "현재 휴업 중", "suspended", "closed_or_moved", 1),
        ("phone", "02-123-9999", None, "phone_wrong", 1),
        ("phone", "031-123-4567", None, "phone_wrong", 1),
        ("address", "서울 서초구 테헤란로 123", None, "address_wrong", 1),
        ("address", "서울 강남구 논현로 123", None, "address_wrong", 1),
        ("address", "서울 강남구 테헤란로 125", None, "address_wrong", 1),
        ("address", "부산 강남구 테헤란로 123", None, "address_wrong", 1),
        ("hours", "일요일 10:00~15:00", None, "open_on_closed_day", 1),
        ("hours", "목요일 10:00~19:00", None, "open_on_closed_day", 1),
        ("hours", "연중무휴", None, "open_on_closed_day", 1),
        ("hours", "평일 11:00~19:00", None, "opens_later", 1),
        ("hours", "토요일 11시~15시", None, "opens_later", 1),
        ("hours", "토요일 휴진", None, "closed_on_open_day", 2),
        ("closed_days", "월요일 휴진", None, "closed_on_open_day", 2),
        ("closed_days", "토, 일요일 휴무", None, "closed_on_open_day", 2),
        ("hours", "평일 10:00~18:00", None, "closes_earlier", 2),
        ("hours", "토요일 10시~13시", None, "closes_earlier", 2),
        ("staff", "홍길동 부원장", None, "staff_mismatch", 2),
        ("staff", "이철수 대표원장", None, "staff_mismatch", 2),
        ("services", "보톡스는 하지 않습니다", {"service": "보톡스", "offered": False}, "service_denied", 2),
        ("services", "레이저 토닝 안 함", {"service": "레이저 토닝"}, "service_denied", 2),
    ]

    def test_wrong(self):
        reference = ref()
        for field, raw, value, kind, severity in self.CASES:
            with self.subTest(raw=raw):
                f = one(reference, claim(field, raw, value))
                self.assertEqual((f["verdict"], f["kind"], f["severity"]), ("wrong", kind, severity), f)
                self.assertTrue(f["summary"])

    def test_all_tier_1_2_kinds_covered(self):
        covered = {kind for *_, kind, _ in self.CASES}
        self.assertEqual(covered, {k for k, s in contracts.SEVERITY.items() if s <= 2})


class NeedsCheckTest(unittest.TestCase):
    """3단계(확인 필요)여야 하는 것."""

    CASES = [
        ("price", "보톡스 100유닛 8만원", None, "price_diff"),
        ("price", "리쥬란 1cc 35만원", None, "price_diff"),
        ("address", "서울 강남구 테헤란로 123 7층", None, "floor_unit_diff"),
        ("address", "서울 강남구 테헤란로 123 5층 502호", None, "floor_unit_diff"),
        ("staff", "박지성 원장", None, "unknown_staff"),
        ("staff", "홍길똥 원장", None, "unknown_staff"),
        ("hours", "평일 09:00~19:00", None, "opens_earlier"),
        ("hours", "평일 10:00~20:00", None, "closes_later"),
        ("hours", "토요일 10시~17시", None, "closes_later"),
        ("address", "서울 강남구 역삼동 123-45", None, "partial"),
        ("address", "서울 강남구 삼성동 123-45", None, "partial"),
        ("address", "서울 강남구 테헤란로 123-1", None, "partial"),
        ("phone", "0507-1234-5678", None, "partial"),  # 네이버 플레이스 안심번호는 틀림이 아니다
        # 묶어 말한 요일 중 기준과 다른 요일이 섞여 있으면 확인 필요(병원 정보도 '평일 10~19, 목 휴진' 처럼 쓴다)
        ("closed_days", "주말 휴진", None, "partial"),
        ("hours", "주말 10:00~15:00", None, "partial"),

    ]

    def test_needs_check(self):
        reference = ref()
        for field, raw, value, kind in self.CASES:
            with self.subTest(raw=raw):
                f = one(reference, claim(field, raw, value))
                self.assertEqual((f["verdict"], f["kind"], f["severity"]), ("needs_check", kind, 3), f)

    def test_branch_demotion(self):
        reference = ref(branch="강남점")
        f = one(reference, claim("phone", "02-123-9999", branch_mismatch=True))
        self.assertEqual((f["verdict"], f["kind"], f["severity"], f["branch_mismatch"]),
                         ("needs_check", "phone_wrong", 3, True))
        # 지점이 분명한 주장이 하나라도 있으면 내리지 않는다
        out = compare(reference, [claim("phone", "02-123-9999", branch_mismatch=True),
                                  claim("phone", "02-123-9999", engine="claude", branch_mismatch=False)])
        self.assertEqual((out[0]["verdict"], out[0]["severity"], out[0]["branch_mismatch"]), ("wrong", 1, False))
        # 기준에 지점이 없으면 표시가 있어도 내리지 않는다
        f = one(ref(), claim("phone", "02-123-9999", branch_mismatch=True))
        self.assertEqual(f["verdict"], "wrong")
        # 2단계도 내린다, 3단계·일치는 그대로
        f = one(reference, claim("hours", "토요일 휴진", branch_mismatch=True))
        self.assertEqual((f["verdict"], f["severity"]), ("needs_check", 3))
        f = one(reference, claim("phone", "02-123-4567", branch_mismatch=True))
        self.assertEqual(f["verdict"], "match")


class NoReferenceTest(unittest.TestCase):
    """기준 없음이어야 하는 것."""

    def test_missing_and_unparsed_reference(self):
        facts = {"hours": {"source": "customer", "raw": ["진료시간은 전화로 문의"]},
                 "staff": {"source": "research", "raw": ["피부과 전문의 3명"]}}
        reference = ref(facts=facts)
        for field, raw, note in [
            ("phone", "02-123-9999", "reference_missing"),
            ("address", "서울 서초구 반포대로 1", "reference_missing"),
            ("hours", "일요일 10:00~15:00", "reference_unparsed"),
            ("closed_days", "토요일 휴진", "reference_unparsed"),
            ("staff", "박지성 원장", "reference_unparsed"),
            ("price", "보톡스 100유닛 8만원", "reference_missing"),
            ("services", "보톡스 안 함", "reference_missing"),
        ]:
            with self.subTest(field=field):
                f = one(reference, claim(field, raw, {"service": "보톡스", "offered": False} if field == "services" else None))
                self.assertEqual((f["verdict"], f.get("note")), ("no_reference", note), f)
                self.assertIsNone(f["severity"])

    def test_service_not_in_list_is_not_wrong(self):
        reference = ref()
        for value in ({"service": "탈모 치료", "offered": True}, {"service": "탈모 치료", "offered": False},
                      {"service": "레이저 제모", "offered": False}):
            with self.subTest(value=value):
                f = one(reference, claim("services", "x", value))
                self.assertEqual(f["verdict"], "no_reference")

    def test_price_with_other_dose_or_item(self):
        reference = ref()
        for raw in ("보톡스 50유닛 3만원", "보톡스 3만원", "필러 1cc 30만원", "보톡스 이벤트 100유닛 3만원"):
            with self.subTest(raw=raw):
                self.assertEqual(one(reference, claim("price", raw))["verdict"], "no_reference")

    def test_unreadable_claims(self):
        reference = ref()
        for field, raw in [("phone", "전화번호는 홈페이지 참고"), ("phone", "02-123-4567 또는 02-123-4568"),
                           ("hours", "오전 10시에 엽니다"), ("hours", "평일 2시~6시"), ("address", "강남역 근처"),
                           ("staff", "원장님이 친절"), ("status", "인기가 많습니다"), ("price", "가격은 상담 후 결정")]:
            with self.subTest(raw=raw):
                f = one(reference, claim(field, raw))
                self.assertEqual((f["verdict"], f.get("note")), ("no_reference", "claim_unparsed"), f)

    def test_name_claims_from_ai_answers_are_not_compared(self):
        f = one(ref(), claim("name", "바른피부과"))
        self.assertEqual(f["verdict"], "no_reference")

    def test_unknown_day_is_not_compared(self):
        facts = {"hours": {"source": "customer", "raw": ["평일 10:00~19:00"]}}
        f = one(ref(facts=facts), claim("hours", "토요일 휴진"))
        self.assertEqual((f["verdict"], f["note"]), ("no_reference", "not_comparable"))
        f = one(ref(facts=facts), claim("hours", "격주 토요일 휴진"))
        self.assertEqual(f["verdict"], "no_reference")


class GroupingTest(unittest.TestCase):
    def test_three_engines_one_finding(self):
        reference = ref()
        claims = [claim("phone", raw, engine=engine) for raw, engine in
                  (("02-123-9999", "openai"), ("02.123.9999", "claude"), ("+82 2 123 9999", "gemini"))]
        out = compare(reference, claims)
        self.assertEqual(len(out), 1)
        self.assertEqual(len(out[0]["sources"]), 3)
        self.assertEqual(out[0]["claims"], [c["claim_id"] for c in claims])
        self.assertEqual({s["engine"] for s in out[0]["sources"]}, {"openai", "claude", "gemini"})
        # 실행마다 같은 키
        again = compare(reference, [claim("phone", "02-123-9999", engine="perplexity")])
        self.assertEqual(again[0]["finding_key"], out[0]["finding_key"])
        self.assertEqual(out[0]["finding_key"], normalized_claim_key(claims[0]))
        self.assertRegex(out[0]["finding_key"], r"^[0-9a-f]{16}$")

    def test_different_values_are_separate_and_sorted(self):
        reference = ref()
        out = compare(reference, [
            claim("phone", "02-123-4567"), claim("hours", "토요일 10시~17시"), claim("phone", "02-123-9999"),
            claim("status", "폐업", "closed"), claim("price", "보톡스 50유닛 3만원"),
        ])
        self.assertEqual([f["verdict"] for f in out], ["wrong", "wrong", "needs_check", "no_reference", "match"])
        self.assertEqual(out[0]["field"], "phone")  # 같은 1단계면 항목 순서(address·phone·…·status)
        self.assertEqual(out[1]["field"], "status")

    def test_discarded_claims_are_skipped(self):
        out = compare(ref(), [claim("phone", "02-123-9999", discard="not_about_us")])
        self.assertEqual(out, [])

    def test_versions_recorded(self):
        f = one(ref(), claim("phone", "02-123-9999"))
        self.assertEqual(f["comparator_version"], contracts.COMPARATOR_VERSION)

    def test_wrong_count_ignores_dismissed(self):
        out = compare(ref(), [claim("phone", "02-123-9999"), claim("hours", "토요일 휴진"), claim("price", "보톡스 100유닛 8만원")])
        self.assertEqual(contracts.wrong_count(out), 2)
        self.assertEqual(contracts.wrong_count(out, {out[0]["finding_key"]}), 1)


class MapClaimTest(unittest.TestCase):
    def map_claim(self, field, raw, platform="naver"):
        c = claim(field, raw)
        c["origin"] = {"kind": "map", "platform": platform, "url": "https://map.example/1", "place_name": "튼튼피부과"}
        c["quote"] = raw
        return c

    def test_map_claims_use_the_same_comparator(self):
        reference = ref(branch="강남점")
        self.assertEqual(one(reference, self.map_claim("phone", "02-123-9999"))["verdict"], "wrong")
        self.assertEqual(one(reference, self.map_claim("hours", "월요일 10:00~19:00"))["verdict"], "match")
        f = one(reference, self.map_claim("phone", "02-123-9999"))
        self.assertEqual(f["sources"][0]["kind"], "map")
        self.assertFalse(f["branch_mismatch"])

    def test_name(self):
        reference = ref(branch="강남점")
        for raw, verdict in [("튼튼피부과", "match"), ("튼튼 피부과 강남점", "match"), ("튼튼피부과(강남점)", "match"),
                             ("튼튼피부과 신촌점", "needs_check"), ("바른피부과", "needs_check")]:
            with self.subTest(raw=raw):
                self.assertEqual(one(reference, self.map_claim("name", raw))["verdict"], verdict)


class ClaimValueTest(unittest.TestCase):
    def test_code_reads_raw_value_first(self):
        # 추출기가 준 value 가 원문과 다르면 원문을 믿는다.
        self.assertEqual(claim_value("phone", "02-123-4567", "02-999-9999"), "021234567")
        self.assertEqual(claim_value("hours", "토요일 10시~15시", {"sat": None}), {"sat": {"open": "10:00", "close": "15:00"}})


if __name__ == "__main__":
    unittest.main()
