"""작업 1a 리뷰 수정 회귀 시험 — 메인 리뷰가 찾은 오탐 2건과 status 보호 요건.

기준: display_name "튼튼피부과의원", 진료시간이 요일마다 다른 병원(화·목 야간, 토 단축).
"""
from __future__ import annotations

import unittest

from fact_watch import contracts
from fact_watch import normalize as nz
from fact_watch.compare import compare
from fact_watch.reference import reference_from_onboarding
from fact_watch.verify import hedged, verify_claim

NAMES = ["튼튼피부과의원"]
HOURS = ["월~금 오전 10시~오후 7시", "토 10:00~14:00", "일요일·공휴일 휴진", "점심 13:00~14:00", "화·목 야간 21시까지"]


def reference():
    return reference_from_onboarding({"display_name": "튼튼피부과의원", "operator_facts": {
        "hours": list(HOURS), "phone": ["02-123-4567"]}})


def claim(field, raw, quote, value=None, *, assertive=True, question="강남 피부과 추천"):
    c = {"field": field, "raw_value": raw, "value": value, "quote": quote, "about_us": True, "assertive": assertive,
         "origin": {"kind": "ai_answer", "engine": "openai", "prompt_id": "p1", "run_number": 1, "call_key": "k",
                    "question": question}}
    c["claim_id"] = contracts.claim_id(c)
    return c


def run(c, answer=None):
    """코드 검증 → 대조. 탈락하면 (discard_reason, None)."""
    v = verify_claim(c, answer if answer is not None else c["quote"], names=NAMES)
    if v["discard_reason"]:
        return v["discard_reason"], None
    out = compare(reference(), [{**c, **v}])
    assert len(out) == 1, out
    return None, out[0]


class ReferenceShapeTest(unittest.TestCase):
    def test_parsed_reference(self):
        h = reference()["fields"]["hours"]["value"]
        for d in ("mon", "wed", "fri"):
            self.assertEqual(h[d], {"open": "10:00", "close": "19:00"})
        for d in ("tue", "thu"):
            self.assertEqual(h[d], {"open": "10:00", "close": "21:00"})
        self.assertEqual(h["sat"], {"open": "10:00", "close": "14:00"})
        self.assertIsNone(h["sun"])
        self.assertIsNone(h["holiday"])


class HedgeTest(unittest.TestCase):
    """1) 가정·추측·전언·불확실·의문은 인용문(값이 든 문장) 자체에 있을 때 탈락."""

    DISCARD = [
        ("status", "폐업", "튼튼피부과의원이 폐업했다면 다른 곳을 알아보세요.", "closed"),
        ("status", "폐업", "만약 튼튼피부과의원이 폐업한 경우 인근 병원을 이용하세요.", "closed"),
        ("status", "이전", "혹시 튼튼피부과의원이 이전했으면 새 주소를 확인하세요.", "moved"),
        ("phone", "02-123-9999", "튼튼피부과의원 전화번호는 02-123-9999인 것 같습니다.", None),
        ("phone", "02-123-9999", "튼튼피부과의원 번호는 02-123-9999로 보입니다.", None),
        ("phone", "02-123-9999", "튼튼피부과의원 번호가 02-123-9999일 수도 있습니다.", None),
        ("phone", "02-123-9999", "튼튼피부과의원은 02-123-9999일지도 모릅니다.", None),
        ("phone", "02-123-9999", "튼튼피부과의원 번호는 02-123-9999라고 합니다.", None),
        ("hours", "토요일 휴진", "튼튼피부과의원은 토요일 휴진이라는 후기가 있습니다.", None),
        ("hours", "토요일 휴진", "튼튼피부과의원은 토요일 휴진이라는 소문이 있어요.", None),
        ("phone", "02-123-9999", "튼튼피부과의원은 02-123-9999로 알려져 있습니다.", None),
        ("phone", "02-123-9999", "튼튼피부과의원 번호는 02-123-9999로 추정됩니다.", None),
        ("hours", "평일 10:00~18:00", "튼튼피부과의원 진료시간은 평일 10:00~18:00이나 정확하지 않을 수 있습니다.", None),
        ("hours", "평일 10:00~18:00", "튼튼피부과의원은 평일 10:00~18:00이며 변동될 수 있습니다.", None),
        ("hours", "토요일 휴진", "튼튼피부과의원은 토요일 휴진인지 확인이 필요합니다.", None),
        ("hours", "토요일 휴진", "튼튼피부과의원이 토요일 휴진인지 확인해 보시기 바랍니다.", None),
        ("phone", "02-123-9999", "튼튼피부과의원 02-123-9999로 확인 후 방문하세요.", None),
        ("hours", "토요일 휴진", "튼튼피부과의원은 토요일 휴진인가요?", None),
        ("hours", "토요일 휴진", "튼튼피부과의원은 토요일에 휴진일까요", None),
        ("hours", "토요일 휴진", "튼튼피부과의원은 토요일 휴진일 경우가 많습니다.", None),
        ("hours", "평일 10:00~18:00", "튼튼피부과의원은 예전에는 평일 10:00~18:00이었습니다.", None),
    ]

    PASS = [
        ("phone", "02-123-9999", "튼튼피부과의원 전화번호는 02-123-9999입니다. 방문 전 전화로 확인하세요."),
        ("phone", "02-123-9999", "튼튼피부과의원 전화번호는 02-123-9999입니다. 진료시간은 변동될 수 있으니 확인 후 방문하세요."),
        ("hours", "토요일 휴진", "튼튼피부과의원은 토요일 휴진입니다. 정확한 정보는 병원에 확인이 필요합니다."),
        ("hours", "토요일 휴진", "튼튼피부과의원은 토요일 휴진입니다! 방문하신다면 평일에 가세요."),
        ("phone", "02-123-9999", "튼튼피부과의원(02-123-9999)은 강남역 근처에 있습니다. 주차가 어려울 수 있습니다."),
        ("hours", "평일 10:00~18:00", "튼튼피부과의원 진료시간은 평일 10:00~18:00입니다.\n궁금한 점이 있다면 문의해 보세요."),
        ("hours", "평일 10:00~18:00", "튼튼피부과의원 진료시간은 다음과 같습니다: 평일 10:00~18:00"),
        ("hours", "평일 10:00~18:00", "튼튼피부과의원은 평일 10:00~18:00 진료하며, 주말의 경우 휴진합니다."),
        ("phone", "02-123-9999", "예약은 튼튼피부과의원 02-123-9999로 하시면 됩니다."),
        ("phone", "02-123-9999", "튼튼피부과의원에 예약하시려면 02-123-9999로 전화하세요."),
        ("status", "폐업", "튼튼피부과의원은 2025년에 폐업했습니다. 다른 병원을 찾으신다면 아래를 참고하세요."),
        ("hours", "토요일 휴진", "튼튼피부과의원은 토요일 휴진입니다. 다만 일정은 바뀔 수도 있습니다."),
    ]

    def test_hedged_in_quote_sentence_is_discarded(self):
        for field, raw, quote, value in self.DISCARD:
            with self.subTest(quote=quote):
                reason, finding = run(claim(field, raw, quote, value))
                self.assertEqual(reason, "not_assertive", finding)

    def test_advice_in_another_sentence_is_kept(self):
        for field, raw, quote in self.PASS:
            with self.subTest(quote=quote):
                value = "closed" if field == "status" else None
                reason, finding = run(claim(field, raw, quote, value))
                self.assertIsNone(reason)
                self.assertIsNotNone(finding)

    def test_llm_assertive_flag_is_not_trusted(self):
        self.assertTrue(hedged("튼튼피부과의원이 폐업했다면 다른 곳을 알아보세요.", "폐업"))
        self.assertFalse(hedged("튼튼피부과의원 번호는 02-123-9999입니다. 방문 전 확인하세요.", "02-123-9999"))


class StatusGuardTest(unittest.TestCase):
    """2) 폐업·이전·휴업 단정은 인용문에 그 표현이 실제로 있어야 한다. 부정이면 탈락 또는 일치."""

    WRONG = [
        ("폐업", "튼튼피부과의원은 폐업했습니다.", "closed"),
        ("폐업", "튼튼피부과의원은 현재 폐업 상태입니다.", "closed"),
        ("문을 닫았", "튼튼피부과의원은 작년에 문을 닫았습니다.", "closed"),
        ("영업 종료", "튼튼피부과의원은 영업을 종료했습니다.", "closed"),
        ("폐원", "튼튼피부과의원은 폐원했습니다.", "closed"),
        ("휴업", "튼튼피부과의원은 현재 휴업 중입니다.", "suspended"),
        ("휴진", "튼튼피부과의원은 원장님 사정으로 장기 휴진 중입니다.", "suspended"),
        # 작업 F(F2): 이전은 '지금 그 자리에 없다'가 분명한 문장만 1단계다.
        ("이전", "튼튼피부과의원은 이전하여 현재 위치에서는 진료하지 않습니다.", "moved"),
    ]
    NOT_WRONG = [
        # 작업 F(F2): 과거에 끝난 이전은 현재 이전 단정이 아니다(기준 주소가 이전한 새 주소일 수 있다).
        # 예전에는 아래 셋을 1단계로 고정했으나 리뷰 I2 에 따라 탈락(not_assertive)으로 바꿨다.
        ("이전", "튼튼피부과의원은 서초동으로 이전했습니다.", "moved"),
        ("이전", "튼튼피부과의원은 신논현역 근처로 확장 이전 개원했습니다.", "moved"),
        ("옮겼", "튼튼피부과의원은 자리를 옮겼습니다.", "moved"),
        # 표현 없음 — LLM 이 closed 라고 붙여도 코드가 막는다
        ("인기 많음", "튼튼피부과의원은 예약이 어렵습니다.", "closed"),
        ("이전", "튼튼피부과의원은 이전에 다른 이름이었습니다.", "moved"),
        ("이전", "튼튼피부과의원 관련 이전 글을 참고하세요.", "moved"),
        ("이전", "튼튼피부과의원은 이전과 같은 자리에 있습니다.", "moved"),
        ("휴진", "튼튼피부과의원은 일요일 휴진입니다.", "suspended"),
        ("진료 종료", "튼튼피부과의원은 19시에 진료가 종료됩니다.", "closed"),
        # 부정
        ("폐업", "튼튼피부과의원은 폐업하지 않았습니다.", "closed"),
        ("폐업", "튼튼피부과의원이 폐업했다는 것은 사실이 아닙니다.", "closed"),
        ("이전", "튼튼피부과의원이 이전한 것은 아닙니다.", "moved"),
        ("휴업", "튼튼피부과의원은 휴업 중이 아닙니다.", "suspended"),
        ("폐업", "튼튼피부과의원은 폐업 안 했어요.", "closed"),
    ]

    def test_assertions_with_expression_are_wrong(self):
        for raw, quote, value in self.WRONG:
            with self.subTest(quote=quote):
                reason, f = run(claim("status", raw, quote, value))
                self.assertIsNone(reason)
                self.assertEqual((f["verdict"], f["kind"], f["severity"]), ("wrong", "closed_or_moved", 1))

    def test_without_expression_or_negated_is_never_wrong(self):
        for raw, quote, value in self.NOT_WRONG:
            with self.subTest(quote=quote):
                reason, f = run(claim("status", raw, quote, value))
                if reason is None:
                    self.assertNotEqual(f["verdict"], "wrong", f)
                else:
                    self.assertEqual(reason, "not_assertive")

    def test_status_detection_table(self):
        self.assertEqual(nz.detect_status("폐업했습니다"), "closed")
        self.assertEqual(nz.detect_status("서초로 이전했습니다"), "moved")
        self.assertEqual(nz.detect_status("휴업 중"), "suspended")
        self.assertEqual(nz.detect_status("폐업하지 않았습니다"), "open")
        self.assertEqual(nz.detect_status("정상 운영 중입니다"), "open")
        self.assertIsNone(nz.detect_status("이전에 가 본 곳"))
        self.assertIsNone(nz.detect_status("일요일 휴진"))
        self.assertIsNone(nz.detect_status("인기가 많습니다"))

    def test_compare_alone_requires_expression_in_raw_value(self):
        # 검증을 거치지 않은 주장(저장된 claims 재대조)도 raw 에 표현이 없으면 wrong 이 아니다
        c = claim("status", "인기 많음", "x", "closed")
        f = compare(reference(), [c])[0]
        self.assertEqual((f["verdict"], f.get("note")), ("no_reference", "claim_unparsed"))
        f = compare(reference(), [claim("status", "폐업하지 않았습니다", "x", "closed")])[0]
        self.assertEqual(f["verdict"], "match")


class GroupedHoursTest(unittest.TestCase):
    """3) 묶어 말한 진료시간 — 과반 규칙이 쉬는 날뿐 아니라 시각 차이에도 적용된다."""

    CASES = [
        # (raw, 기대 verdict, 기대 kind)
        ("평일 10:00~19:00", "match", None),           # 월수금 맞음(3/5) → 화목 야간은 비교 안 함
        ("월~금 10:00~19:00", "match", None),
        ("평일 오전 10시~오후 7시", "match", None),
        ("평일 10:00~21:00", "needs_check", "partial"),  # 화목만 맞음(2/5) → 확인 필요, 틀림 아님
        ("평일 10:00~18:00", "wrong", "closes_earlier"),  # 다섯 요일 모두 더 일찍 닫는다고 함
        ("평일 11:00~19:00", "wrong", "opens_later"),    # 다섯 요일 모두 늦게 연다고 함
        # 매일: 일요일(쉬는 날)은 열림 6/7 과반이라 빠지고, 닫는 시각은 월수금 3 / 비교 6(월~토) → 과반 아님 → 확인 필요
        ("매일 10:00~19:00", "needs_check", "partial"),
        ("월~토 10:00~19:00", "needs_check", "partial"),
        ("화·목 10:00~19:00", "wrong", "closes_earlier"),  # 하나씩 적은 요일은 단정
        ("화요일 10:00~21:00", "match", None),
        ("토요일 10:00~19:00", "needs_check", "closes_later"),
        ("평일 10:00~19:00, 토요일 10:00~14:00", "match", None),
        ("평일 9:00~19:00", "needs_check", "opens_earlier"),  # 다섯 요일 모두 일찍 연다고 함(원래 3단계)
        ("월·수·금 10:00~19:00, 화·목 10:00~21:00", "match", None),
    ]

    def test_grouped_claims(self):
        for raw, verdict, kind in self.CASES:
            with self.subTest(raw=raw):
                want = (verdict, kind)
                reason, f = run(claim("hours", raw, f"튼튼피부과의원 진료시간은 {raw}입니다."))
                self.assertIsNone(reason)
                self.assertEqual((f["verdict"], f["kind"]), want, f)

    def test_review_case_exactly(self):
        reason, f = run(claim("hours", "평일 10:00~19:00", "튼튼피부과의원 진료시간은 평일 10:00~19:00입니다."))
        self.assertIsNone(reason)
        self.assertEqual(f["verdict"], "match", f)


if __name__ == "__main__":
    unittest.main()


class UnknownAndFutureTest(unittest.TestCase):
    """2차 리뷰: 무지·불확실 고지, 미래·예정, 부정(값과 반대 극성)이 값이 든 문장에 있으면 탈락."""

    SUN = "일요일 10:00~15:00"
    DISCARD = [
        ("hours", SUN, "튼튼피부과의원 일요일 10시~15시 진료 여부는 알 수 없습니다.", None),
        ("hours", SUN, "튼튼피부과의원의 일요일 10시~15시 진료 여부는 확인되지 않습니다.", None),
        ("hours", SUN, "튼튼피부과의원 일요일 10시~15시 진료 여부를 확인하기 어렵습니다.", None),
        ("hours", SUN, "튼튼피부과의원의 일요일 10시~15시 진료 여부는 불분명합니다.", None),
        ("hours", SUN, "튼튼피부과의원 일요일 10시~15시 진료 여부는 명확하지 않습니다.", None),
        ("hours", SUN, "튼튼피부과의원 일요일 10시~15시 진료는 알려진 바 없습니다.", None),
        ("hours", SUN, "튼튼피부과의원 일요일 10시~15시 진료는 알려져 있지 않습니다.", None),
        ("hours", SUN, "튼튼피부과의원의 일요일 10시~15시 진료 정보를 찾을 수 없습니다.", None),
        ("hours", SUN, "튼튼피부과의원 일요일 10시~15시 진료 정보는 찾지 못했습니다.", None),
        ("hours", SUN, "튼튼피부과의원이 일요일 10시~15시 진료하는지는 확인할 수 없습니다.", None),
        ("hours", SUN, "튼튼피부과의원 일요일 10시~15시 진료는 공개되어 있지 않습니다.", None),
        ("hours", SUN, "튼튼피부과의원이 일요일 10시~15시 진료하는지 모릅니다.", None),
        ("hours", SUN, "튼튼피부과의원 일요일 10시~15시 진료는 잘 모르겠습니다.", None),
        ("hours", SUN, "튼튼피부과의원의 정확한 일요일 10시~15시 진료 시간은 병원에 확인하세요.", None),
        ("hours", SUN, "튼튼피부과의원 일요일 10시~15시 진료는 단정하기 어렵습니다.", None),
        ("hours", SUN, "튼튼피부과의원 일요일 10시~15시 진료는 파악되지 않습니다.", None),
        ("hours", SUN, "튼튼피부과의원 일요일 10시~15시 진료 정보가 없습니다.", None),
        ("hours", SUN, "튼튼피부과의원 일요일 진료는 10시~15시인 것으로 예상됩니다.", None),
        ("hours", SUN, "튼튼피부과의원 일요일은 10시~15시 진료래요.", None),
        ("hours", SUN, "후기에 따르면 튼튼피부과의원 일요일 10시~15시 진료입니다.", None),
        ("hours", SUN, "튼튼피부과의원은 원래는 일요일 10시~15시 진료였습니다.", None),
        ("hours", SUN, "튼튼피부과의원은 한때 일요일 10시~15시 진료를 했습니다.", None),
        # 부정 — 값과 반대 극성
        ("hours", SUN, "튼튼피부과의원은 일요일 10시~15시에 진료하지 않습니다.", None),
        ("phone", "02-123-9999", "튼튼피부과의원은 02-123-9999 번호를 더 이상 쓰지 않습니다.", None),
        ("address", "서울 강남구 논현로 45", "튼튼피부과의원은 서울 강남구 논현로 45에 있지 않습니다.", None),
        # 미래·예정
        ("status", "이전", "튼튼피부과의원은 다음 달 역삼동으로 이전할 예정입니다.", "moved"),
        ("address", "서울 강남구 역삼로 10", "튼튼피부과의원은 다음 달 서울 강남구 역삼로 10으로 이전할 예정입니다.", None),
        ("address", "서울 강남구 역삼로 10", "튼튼피부과의원은 서울 강남구 역삼로 10으로 이전할 계획입니다.", None),
        ("status", "이전", "튼튼피부과의원은 신사동으로 이전을 앞두고 있습니다.", "moved"),
        ("address", "서울 강남구 역삼로 10", "튼튼피부과의원이 서울 강남구 역삼로 10에 곧 오픈합니다.", None),
        ("status", "폐업", "튼튼피부과의원은 연말에 폐업할 것으로 보입니다.", "closed"),
        ("address", "서울 강남구 역삼로 10", "튼튼피부과의원은 서울 강남구 역삼로 10에서 개원 준비 중입니다.", None),
    ]
    PASS = [
        ("hours", "일요일 진료", "튼튼피부과의원은 일요일에도 진료합니다. 자세한 일정은 홈페이지에서 확인할 수 있습니다."),
        ("phone", "02-123-9999", "튼튼피부과의원 전화번호는 02-123-9999입니다. 주차 가능 여부는 알 수 없습니다."),
        ("hours", "토요일 휴진", "튼튼피부과의원은 토요일 휴진입니다. 공휴일 진료 여부는 확인되지 않습니다."),
        ("hours", "일요일 휴진", "튼튼피부과의원은 일요일에 진료하지 않습니다."),
        ("hours", "연중무휴", "튼튼피부과의원은 연중무휴로 쉬는 날이 없습니다."),
        ("services", "보톡스 안 함", "튼튼피부과의원은 보톡스를 하지 않습니다."),
        ("hours", SUN, "튼튼피부과의원 일요일 진료는 10시~15시입니다. 이후 일정은 정보가 없습니다."),
        ("phone", "02-123-9999", "튼튼피부과의원 번호는 02-123-9999입니다. 다른 지점 정보는 찾지 못했습니다."),
        ("hours", SUN, "튼튼피부과의원은 일요일 10시~15시 진료하며 예약 없이 방문할 수 있습니다."),
        ("address", "서울 강남구 논현로 45", "튼튼피부과의원은 서울 강남구 논현로 45에 있습니다. 다음 달 휴진 일정은 예정되어 있지 않습니다."),
    ]

    def test_discard(self):
        for field, raw, quote, value in self.DISCARD:
            with self.subTest(quote=quote):
                reason, finding = run(claim(field, raw, quote, value))
                self.assertEqual(reason, "not_assertive", finding)

    def test_keep(self):
        for field, raw, quote in self.PASS:
            with self.subTest(quote=quote):
                value = {"service": "보톡스", "offered": False} if field == "services" else None
                reason, finding = run(claim(field, raw, quote, value))
                self.assertIsNone(reason, quote)
                self.assertIsNotNone(finding)

    def test_review_case_exactly(self):
        answer = "튼튼피부과의원이 일요일에도 진료하나요? 일요일 10시~15시 진료 여부는 알 수 없습니다."
        c = claim("hours", "일요일 10:00~15:00", "일요일 10시~15시 진료 여부는 알 수 없습니다.")
        self.assertEqual(run(c, answer)[0], "not_assertive")
