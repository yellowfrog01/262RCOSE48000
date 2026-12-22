"""전 구간 리뷰 지적 수정(F1·F2·F5) 회귀 시험.

F1 대조에 쓰는 값(raw_value)이 인용문에 실제로 있어야 한다(value_not_in_quote).
F2 운영 상태는 '지금, 병원 전체가' 닫았다는 단정일 때만 1단계다.
F5 지도 상호: 법정 접미어·포함 관계는 같은 병원이다.
"""
from __future__ import annotations

import copy
import unittest

from fact_watch import contracts
from fact_watch import normalize as nz
from fact_watch.compare import compare
from fact_watch.reference import build_reference
from fact_watch.verify import verify_claim

NAMES = ["튼튼피부과"]
FACTS = {
    "phone": {"source": "operator", "raw": ["02-123-4567"]},
    "address": {"source": "customer", "raw": ["서울특별시 강남구 테헤란로 123, 5층 501호 (역삼동)"]},
    "hours": {"source": "customer", "raw": [
        "평일 10:00~19:00", "토요일 10:00~15:00", "일요일·공휴일 휴진", "점심시간 13:00~14:00"]},
    "staff": {"source": "research", "raw": ["홍길동 대표원장(피부과 전문의)", "김영희 원장"]},
    "prices": {"source": "operator", "raw": ["보톡스 100유닛 5만원"]},
}


def ref(branch=None, names=None):
    return build_reference({"names": list(names or NAMES), "branch": branch, "facts": copy.deepcopy(FACTS)})


def claim(field, raw, quote, value=None, *, assertive=True, question="강남 피부과 추천"):
    c = {"field": field, "raw_value": raw, "value": value, "quote": quote, "about_us": True, "assertive": assertive,
         "origin": {"kind": "ai_answer", "engine": "openai", "prompt_id": "p1", "run_number": 1, "call_key": "k",
                    "question": question}}
    c["claim_id"] = contracts.claim_id(c)
    return c


def run(c, answer=None, *, branch=None, names=None):
    """코드 검증 → 대조. 탈락하면 (discard_reason, None)."""
    v = verify_claim(c, answer if answer is not None else c["quote"], names=list(names or NAMES), branch=branch)
    if v["discard_reason"]:
        return v["discard_reason"], None
    out = compare(ref(branch, names), [{**c, **v}])
    assert len(out) == 1, out
    return None, out[0]


# ── F1 ──────────────────────────────────────────────────────────────

class ValueInQuoteTest(unittest.TestCase):
    def test_reason_is_in_contract(self):
        self.assertIn("value_not_in_quote", contracts.DISCARD_REASONS)

    def test_review_cases(self):
        # 리뷰 I1 재현 사례: 맞는 문장을 인용하고 값을 잘못 옮겨 적었다.
        reason, _ = run(claim("phone", "02-123-4568", "튼튼피부과의 전화번호는 02-123-4567입니다."))
        self.assertEqual(reason, "value_not_in_quote")
        quote = "튼튼피부과는 토요일 오전 10시부터 오후 3시까지 진료합니다."
        reason, _ = run(claim("hours", "토요일 10:00~13:00", quote))
        self.assertEqual(reason, "value_not_in_quote")
        # 표기만 다른 같은 값(오후 3시 ↔ 15:00)은 통과하고 그대로 대조된다.
        reason, f = run(claim("hours", "토요일 10:00~15:00", quote))
        self.assertIsNone(reason)
        self.assertEqual(f["verdict"], "match")

    DISCARD = [
        ("phone", "02-123-9999", "튼튼피부과 전화는 02-123-4567입니다."),
        ("phone", "02-123-4576", "튼튼피부과 전화는 02-123-4567입니다."),  # 숫자 순서를 바꿔 옮김
        ("hours", "일요일 10:00~15:00", "튼튼피부과는 토요일 10시~15시 진료합니다."),  # 요일을 바꿔 옮김
        ("hours", "토요일 10:00~19:00", "튼튼피부과는 토요일 10시~15시 진료합니다."),
        ("closed_days", "목요일 휴진", "튼튼피부과는 일요일 휴진입니다."),
        ("address", "서울 강남구 테헤란로 132", "튼튼피부과는 서울 강남구 테헤란로 123에 있습니다."),
        ("address", "서울 강남구 논현로 123", "튼튼피부과는 서울 강남구 테헤란로 123에 있습니다."),
        ("address", "서울 서초구 테헤란로 123", "튼튼피부과는 서울 강남구 테헤란로 123에 있습니다."),
        ("staff", "홍길순 대표원장", "튼튼피부과 대표원장은 홍길동입니다."),
        ("price", "보톡스 100유닛 6만원", "튼튼피부과 보톡스 100유닛은 5만원입니다."),
    ]

    def test_value_not_in_quote_is_discarded(self):
        for field, raw, quote in self.DISCARD:
            with self.subTest(raw=raw, quote=quote):
                reason, f = run(claim(field, raw, quote))
                self.assertEqual(reason, "value_not_in_quote", f)

    KEEP = [
        # (field, raw, quote, 기대 verdict) — 표기 차이(공백·마크다운·전각·+82·오전/오후)는 같은 값이다
        ("phone", "02-123-4567", "튼튼피부과 전화: **02) 123 4567**", "match"),
        ("phone", "02-123-4567", "튼튼피부과 전화는 +82-2-123-4567입니다.", "match"),
        ("phone", "０２-１２３-４５６７", "튼튼피부과 전화는 02-123-4567입니다.", "match"),
        ("phone", "02-123-9999", "튼튼피부과 전화는 02-123-9999입니다.", "wrong"),  # 진짜 틀림은 계속 잡는다
        ("hours", "평일 10:00~19:00", "튼튼피부과는 평일 오전 10시~오후 7시 진료합니다.", "match"),
        ("hours", "평일 10:00~19:00", "튼튼피부과는 월~금 10시~19시 진료합니다.", "match"),
        ("hours", "토요일 10:30~15:00", "튼튼피부과는 토요일 10시 반부터 오후 3시까지 진료합니다.", "match"),
        ("hours", "평일 11:00~19:00", "튼튼피부과는 평일 오전 11시~오후 7시 진료합니다.", "wrong"),
        ("hours", "일요일 10:00~15:00", "튼튼피부과는 일요일에도 10시~15시 진료합니다.", "wrong"),  # 쉬는 날 진료
        ("closed_days", "일요일·공휴일 휴진", "튼튼피부과는 일요일과 공휴일에 쉽니다.", "match"),
        ("address", "서울특별시 강남구 테헤란로 123", "튼튼피부과는 서울 강남구 테헤란로 123에 있습니다.", "match"),
        ("address", "서울 강남구 테헤란로 456", "튼튼피부과는 서울 강남구 테헤란로 456에 있습니다.", "wrong"),
        ("staff", "홍길동 대표원장", "튼튼피부과 대표원장은 홍길동 원장입니다.", "match"),
        ("price", "보톡스 100유닛 50,000원", "튼튼피부과 보톡스 100유닛은 5만원입니다.", "match"),
        ("price", "보톡스 100유닛 7만원", "튼튼피부과 보톡스 100유닛은 7만 원입니다.", "needs_check"),
    ]

    def test_same_value_in_other_notation_passes(self):
        for field, raw, quote, verdict in self.KEEP:
            with self.subTest(raw=raw, quote=quote):
                reason, f = run(claim(field, raw, quote))
                self.assertIsNone(reason)
                self.assertEqual(f["verdict"], verdict, f)

    def test_map_claims_are_not_checked(self):
        c = claim("phone", "02-123-9999", "02-123-4567")
        c["origin"] = {"kind": "map", "platform": "naver", "url": "https://map.example/1", "place_name": "튼튼피부과"}
        self.assertIsNone(verify_claim(c, "", names=NAMES)["discard_reason"])


# ── F2 ──────────────────────────────────────────────────────────────

class StatusScopeTest(unittest.TestCase):
    # 리뷰 I2 의 네 문장 + 변형 — 1단계 '폐업/이전 단정'이 아니다.
    NOT_WRONG = [
        ("이전", "튼튼피부과는 2023년 신논현역 근처로 이전했습니다.", "moved"),
        ("휴업", "튼튼피부과는 추석 연휴(9/16~9/18)에는 휴업합니다.", "suspended"),
        ("휴진", "튼튼피부과는 현재 리모델링으로 임시 휴진 중입니다.", "suspended"),
        ("폐업", "튼튼피부과는 강남역점을 폐업하고 신사점만 운영합니다.", "closed"),
        # 과거에 끝난 이전
        ("이전", "튼튼피부과는 서초동으로 이전했습니다.", "moved"),
        ("이전", "튼튼피부과는 작년에 지금 자리로 이전해 운영 중입니다.", "moved"),
        ("이전", "튼튼피부과는 신논현역 근처로 확장 이전했습니다.", "moved"),
        ("이전", "튼튼피부과는 신논현역 근처로 확장 이전 개원했습니다.", "moved"),
        ("옮겼", "튼튼피부과는 자리를 옮겼습니다.", "moved"),
        # 일시적 휴업·휴진
        ("휴업", "튼튼피부과는 설 명절 기간에 휴업합니다.", "suspended"),
        ("휴업", "튼튼피부과는 12월 31일까지 휴업합니다.", "suspended"),
        ("휴진", "튼튼피부과는 원장님 휴가로 당분간 휴진 중입니다.", "suspended"),
        ("휴업", "튼튼피부과는 1/2~1/5 휴업합니다.", "suspended"),
        ("휴진", "튼튼피부과는 내부 공사로 이번 주 휴진 중입니다.", "suspended"),
        ("문을 닫았", "튼튼피부과는 연휴 동안 문을 닫았습니다.", "closed"),
        ("휴업", "튼튼피부과는 일요일에는 휴업합니다.", "suspended"),
        # 한 지점의 폐업·이전(기준에 지점 없음)
        ("폐업", "튼튼피부과 신사점은 폐업했습니다.", "closed"),
        ("폐업", "튼튼피부과의 한 지점이 폐업했습니다.", "closed"),
        ("폐업", "튼튼피부과 강남 분점은 문을 닫았습니다.", "closed"),
    ]
    WRONG = [
        ("폐업", "튼튼피부과는 현재 폐업한 상태입니다.", "closed"),
        ("문을 닫았", "튼튼피부과는 문을 닫았습니다.", "closed"),
        ("운영 안 함", "튼튼피부과는 더 이상 운영하지 않습니다.", "closed"),
        ("폐업", "튼튼피부과는 2025년에 폐업했습니다.", "closed"),
        ("휴업", "튼튼피부과는 현재 휴업 중입니다.", "suspended"),
        # '현재 주소에 없다'가 분명한 이전
        ("이전", "튼튼피부과는 이전하여 현재 위치에서는 진료하지 않습니다.", "moved"),
        ("이전", "튼튼피부과는 다른 곳으로 옮겨 지금은 그 자리에 없습니다.", "moved"),
    ]

    def test_review_cases_are_not_level_one(self):
        for raw, quote, value in self.NOT_WRONG:
            with self.subTest(quote=quote):
                reason, f = run(claim("status", raw, quote, value))
                if reason is None:
                    self.assertNotEqual(f["verdict"], "wrong", f)
                else:
                    self.assertEqual(reason, "not_assertive")

    def test_real_assertions_stay_level_one(self):
        for raw, quote, value in self.WRONG:
            with self.subTest(quote=quote):
                reason, f = run(claim("status", raw, quote, value))
                self.assertIsNone(reason)
                self.assertEqual((f["verdict"], f["kind"], f["severity"]), ("wrong", "closed_or_moved", 1))

    def test_branch_rule_kept_when_reference_has_branch(self):
        # 기준에 지점이 있으면 기존 규칙: 다른 지점 낱말이 있으면 3단계로 내린다.
        quote = "튼튼피부과는 강남역점을 폐업하고 신사점만 운영합니다."
        reason, f = run(claim("status", "폐업", quote, "closed"), branch="신사점")
        self.assertIsNone(reason)
        self.assertEqual((f["verdict"], f["severity"], f["branch_mismatch"]), ("needs_check", 3, True))
        reason, f = run(claim("status", "폐업", "튼튼피부과 강남점은 폐업했습니다.", "closed"), branch="강남점")
        self.assertIsNone(reason)
        self.assertEqual((f["verdict"], f["severity"]), ("wrong", 1))

    def test_detect_status_new_expressions(self):
        self.assertEqual(nz.detect_status("더 이상 운영하지 않습니다"), "closed")
        self.assertEqual(nz.detect_status("이전하여 현재 위치에서는 진료하지 않습니다"), "moved")
        self.assertEqual(nz.detect_status("지금은 그 자리에 없습니다"), "moved")
        self.assertEqual(nz.detect_status("폐업하지 않았습니다"), "open")


# ── F5 ──────────────────────────────────────────────────────────────

class MapNameTest(unittest.TestCase):
    def map_claim(self, raw):
        c = claim("name", raw, raw)
        c["origin"] = {"kind": "map", "platform": "kakao", "url": "https://map.example/1", "place_name": raw}
        return c

    def verdict(self, raw, *, names=NAMES, branch=None):
        out = compare(ref(branch, names), [self.map_claim(raw)])
        return out[0]["verdict"], out[0]["kind"]

    def test_review_cases(self):
        self.assertEqual(self.verdict("튼튼피부과의원"), ("match", None))
        self.assertEqual(self.verdict("TT 튼튼피부과"), ("match", None))
        self.assertEqual(self.verdict("튼튼피부과 서초점", names=["튼튼피부과 강남점"]), ("needs_check", "partial"))
        self.assertEqual(self.verdict("튼튼피부과 서초점", branch="강남점"), ("needs_check", "partial"))

    def test_suffix_table(self):
        for raw in ("튼튼피부과 의원", "튼튼피부과(TT Dermatology)", "튼튼피부과클리닉", "튼튼 피부과"):
            with self.subTest(raw=raw):
                self.assertEqual(self.verdict(raw), ("match", None))
        # 접미어만 다른 이름(포함 관계가 아니어도)
        self.assertEqual(self.verdict("튼튼피부과클리닉", names=["튼튼피부과의원"]), ("match", None))
        self.assertEqual(self.verdict("튼튼치과의원", names=["튼튼치과"]), ("match", None))
        # 진료과 낱말은 지우지 않는다 — 다른 병원
        self.assertEqual(self.verdict("튼튼치과"), ("needs_check", "partial"))
        self.assertEqual(self.verdict("튼튼한의원"), ("needs_check", "partial"))
        self.assertEqual(self.verdict("바른피부과의원"), ("needs_check", "partial"))

    def test_strip_legal_suffix(self):
        self.assertEqual(nz.strip_place_suffix("튼튼피부과의원"), "튼튼피부과")
        self.assertEqual(nz.strip_place_suffix("튼튼치과의원"), "튼튼치과")
        self.assertEqual(nz.strip_place_suffix("튼튼한의원"), "튼튼한의원")
        self.assertEqual(nz.strip_place_suffix("의원"), "의원")

    def test_comparator_version_bumped(self):
        self.assertNotEqual(contracts.COMPARATOR_VERSION, "1")


if __name__ == "__main__":
    unittest.main()


# ── 재검증 수정: 방향을 모르는 홑 시각·진료시간이 아닌 시각 ─────────────────

from fact_watch.reference import reference_from_onboarding  # noqa: E402

R_NAMES = ["튼튼피부과의원"]
R_HOURS = ["월~금 오전 10시~오후 7시", "토 10:00~14:00", "일요일·공휴일 휴진"]


def r_ref():
    return reference_from_onboarding({"display_name": "튼튼피부과의원", "operator_facts": {"hours": list(R_HOURS)}})


def r_run(raw, quote, field="hours"):
    c = claim(field, raw, quote)
    v = verify_claim(c, quote, names=R_NAMES)
    if v["discard_reason"]:
        return v["discard_reason"], None
    out = compare(r_ref(), [{**c, **v}])
    assert len(out) == 1, out
    return None, out[0]


class SingleTimeDirectionTest(unittest.TestCase):
    """시각 하나만 말한 주장은 인용문의 방향 낱말로 여는·닫는 시각을 정한다. 모르면 추측하지 않는다."""

    CASES = [
        # (raw, quote, 기대 (verdict, kind, note))
        ("월요일 오전 10시", "튼튼피부과의원은 월요일 오전 10시에 문을 엽니다.", ("match", None, None)),
        ("월요일 오전 11시", "튼튼피부과의원은 월요일 오전 11시에 문을 엽니다.", ("wrong", "opens_later", None)),
        # 회귀 금지
        ("평일 오전 10시부터", "튼튼피부과의원은 평일 오전 10시부터 진료를 시작합니다.", ("match", None, None)),
        ("평일 오후 7시까지", "튼튼피부과의원은 평일 오후 7시까지 진료합니다.", ("match", None, None)),
        ("토요일은 오후 2시", "튼튼피부과의원은 토요일은 오후 2시에 진료를 마칩니다.", ("match", None, None)),
        ("평일 오후 5시까지", "튼튼피부과의원은 평일 오후 5시까지 진료합니다.", ("wrong", "closes_earlier", None)),
        ("일요일 10시부터 15시까지", "튼튼피부과의원은 일요일에도 10시부터 15시까지 진료합니다.",
         ("wrong", "open_on_closed_day", None)),
        # 변형: 방향 낱말이 뒤·앞, 24시간제, 오픈/클로즈, 마감·종료·끝나·개원
        ("화요일 11시", "튼튼피부과의원은 화요일 11시 오픈입니다.", ("wrong", "opens_later", None)),
        ("화요일 10시", "튼튼피부과의원 화요일 오픈 10시.", ("match", None, None)),
        ("수요일 19:00", "튼튼피부과의원은 수요일 19:00에 문을 닫습니다.", ("match", None, None)),
        ("수요일 17:00", "튼튼피부과의원은 수요일 17:00에 진료가 끝납니다.", ("wrong", "closes_earlier", None)),
        ("목요일 오후 5시", "튼튼피부과의원 목요일 진료 종료는 오후 5시입니다.", ("wrong", "closes_earlier", None)),
        ("금요일 오후 7시", "튼튼피부과의원은 금요일 오후 7시에 마감합니다.", ("match", None, None)),
        ("토 14:00", "튼튼피부과의원 토요일 마감 14:00", ("match", None, None)),
        ("토 13:00", "튼튼피부과의원 토요일 마감 13:00", ("wrong", "closes_earlier", None)),
        ("평일 10시", "튼튼피부과의원: 평일 10시 오픈 / 19시 클로즈", ("match", None, None)),
        ("평일 19시", "튼튼피부과의원: 평일 10시 오픈 / 19시 클로즈", ("match", None, None)),
        ("월 11:00", "튼튼피부과의원 월요일은 11:00 진료 시작", ("wrong", "opens_later", None)),
        # 방향을 가릴 수 없으면 추측하지 않는다
        ("월요일 10시", "튼튼피부과의원 월요일 10시", ("no_reference", None, "claim_unparsed")),
        ("월 10:00", "| 튼튼피부과의원 | 월 | 10:00 | 19:00 |", ("no_reference", None, "claim_unparsed")),
        ("월요일 오전 10시", "튼튼피부과의원은 월요일 오전 10시에 문을 열고 닫습니다.", ("no_reference", None, "claim_unparsed")),
        ("월요일 오후 3시", "튼튼피부과의원은 월요일 오후 3시에 진료합니다.", ("no_reference", None, "claim_unparsed")),
    ]

    def test_cases(self):
        for raw, quote, want in self.CASES:
            with self.subTest(raw=raw, quote=quote):
                reason, f = r_run(raw, quote)
                self.assertIsNone(reason)
                self.assertEqual((f["verdict"], f["kind"], f.get("note")), want, f)


class NonHoursTimeTest(unittest.TestCase):
    """예약·접수·상담·전화·점심·주차 시각은 진료 여는·닫는 시각이 아니다 → claim_unparsed."""

    CASES = [
        ("평일 오전 9시부터", "튼튼피부과의원은 평일 오전 9시부터 전화 예약을 받습니다."),
        ("평일 오후 6시까지", "튼튼피부과의원은 평일 오후 6시까지 접수합니다."),
        ("평일 9시부터", "튼튼피부과의원 전화 상담은 평일 9시부터 가능합니다."),
        ("평일 오후 1시~2시", "튼튼피부과의원 점심시간은 평일 오후 1시~2시입니다."),
        ("평일 8시부터", "튼튼피부과의원 주차장은 평일 8시부터 이용할 수 있습니다."),
        ("토요일 9시부터", "튼튼피부과의원은 토요일 9시부터 온라인 예약이 가능합니다."),
    ]

    def test_non_hours_times_are_not_compared(self):
        for raw, quote in self.CASES:
            with self.subTest(quote=quote):
                reason, f = r_run(raw, quote)
                if reason is None:
                    self.assertEqual((f["verdict"], f.get("note")), ("no_reference", "claim_unparsed"), f)

    def test_hours_with_booking_note_in_other_clause_still_compared(self):
        reason, f = r_run("평일 10시~17시", "튼튼피부과의원은 평일 10시~17시 진료하며, 예약은 전화로 받습니다.")
        self.assertIsNone(reason)
        self.assertEqual((f["verdict"], f["kind"]), ("wrong", "closes_earlier"))


class ReferenceSingleTimeTest(unittest.TestCase):
    """기준 파서: 방향을 모르는 홑 시각의 요일은 '모름'. 방향 낱말이 있으면 읽는다."""

    def parse(self, *lines):
        from fact_watch import normalize

        return normalize.parse_hours(list(lines))

    def test_reference_lines(self):
        state, v = self.parse("평일 10:00~19:00", "토요일 2시 마감")
        self.assertEqual(v["sat"], {"open": None, "close": "14:00"})
        state, v = self.parse("평일 10시 오픈")
        self.assertEqual(v["mon"], {"open": "10:00", "close": None})
        state, v = self.parse("평일 10:00~19:00", "토요일 10시")
        self.assertEqual(state, "ok")
        self.assertNotIn("sat", v)  # 방향을 모른다 — 모름
        self.assertEqual(v["mon"], {"open": "10:00", "close": "19:00"})
        state, v = self.parse("평일 10시")
        self.assertEqual(state, "unparsed")
        state, v = self.parse("평일 10:00~19:00", "토요일 접수 마감 13시")
        self.assertNotIn("sat", v or {})  # 접수 마감은 진료 마감이 아니다
