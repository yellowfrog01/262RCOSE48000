"""AI 오답 감시 — 코드 검증(탈락 사유). LLM 이 '우리 병원 이야기'라고 해도 코드가 원문으로 다시 본다."""
from __future__ import annotations

import unittest

from fact_watch.verify import apply_verification, context_of, find_quote, verify_claim

NAMES = ["튼튼피부과", "튼튼 피부과의원"]


def claim(field="phone", raw="02-123-9999", quote="튼튼피부과의 전화번호는 02-123-9999입니다", *,
          about_us=True, assertive=True, question="강남 피부과 추천해줘", value=None):
    return {
        "claim_id": "c1", "field": field, "raw_value": raw, "value": value, "quote": quote,
        "about_us": about_us, "assertive": assertive,
        "origin": {"kind": "ai_answer", "engine": "openai", "prompt_id": "p1", "run_number": 1, "call_key": "k",
                   "question": question},
    }


def check(c, answer, **kw):
    kw.setdefault("names", NAMES)
    return verify_claim(c, answer, **kw)


class QuoteTest(unittest.TestCase):
    def test_whitespace_and_markdown_differences_are_ignored(self):
        answer = "**튼튼피부과**의 전화번호는\n02-123-9999 입니다."
        self.assertIsNotNone(find_quote(answer, "튼튼피부과의 전화번호는 02-123-9999입니다."))
        self.assertIsNotNone(find_quote("| 튼튼피부과 | `02-123-9999` |", "튼튼피부과 02-123-9999"))
        self.assertIsNotNone(find_quote("평일 10:00～19:00", "평일 10:00~19:00"))
        self.assertIsNone(find_quote(answer, "튼튼피부과의 전화번호는 02-123-8888입니다"))
        self.assertIsNone(find_quote(answer, ""))

    def test_quote_not_found(self):
        r = check(claim(quote="전화번호는 02-123-9999"), "튼튼피부과는 강남에 있습니다.")
        self.assertEqual(r["discard_reason"], "quote_not_found")


class AboutUsTest(unittest.TestCase):
    def test_passes_when_name_in_paragraph(self):
        r = check(claim(), "강남 피부과 추천입니다.\n\n튼튼피부과의 전화번호는 02-123-9999입니다. 친절합니다.")
        self.assertIsNone(r["discard_reason"])

    def test_llm_said_not_about_us(self):
        r = check(claim(about_us=False), "튼튼피부과의 전화번호는 02-123-9999입니다.")
        self.assertEqual(r["discard_reason"], "not_about_us")

    def test_name_in_other_paragraph_only(self):
        answer = "튼튼피부과는 강남에 있습니다.\n\n전화번호는 02-123-9999입니다."
        r = check(claim(quote="전화번호는 02-123-9999입니다"), answer)
        self.assertEqual(r["discard_reason"], "not_about_us")

    def test_name_glued_to_other_word_is_not_ours(self):
        r = check(claim(quote="신촌튼튼피부과의 전화번호는 02-123-9999입니다"), "신촌튼튼피부과의 전화번호는 02-123-9999입니다.")
        self.assertEqual(r["discard_reason"], "not_about_us")

    def test_markdown_list_item_with_heading(self):
        answer = "\n".join([
            "## 튼튼피부과",
            "- 주소: 서울 강남구 테헤란로 123",
            "- 전화: 02-123-9999",
        ])
        r = check(claim(quote="전화: 02-123-9999"), answer)
        self.assertIsNone(r["discard_reason"])
        self.assertIn("## 튼튼피부과", context_of(answer, *find_quote(answer, "전화: 02-123-9999")))

    def test_nested_list_parent_is_the_heading(self):
        answer = "\n".join([
            "강남 피부과 추천:",
            "1. **튼튼피부과**",
            "   - 전화: 02-123-9999",
            "2. **바른피부과**",
            "   - 전화: 02-555-0000",
        ])
        ok = check(claim(quote="전화: 02-123-9999"), answer)
        self.assertIsNone(ok["discard_reason"])
        # 다른 병원 항목 아래의 번호를 LLM 이 우리 것이라고 해도 탈락
        bad = check(claim(raw="02-555-0000", quote="전화: 02-555-0000"), answer)
        self.assertEqual(bad["discard_reason"], "not_about_us")

    def test_sibling_items_are_not_context(self):
        answer = "\n".join([
            "- 튼튼피부과: 여드름 치료로 유명",
            "- 바른피부과: 02-123-9999",
        ])
        r = check(claim(quote="바른피부과: 02-123-9999"), answer)
        self.assertEqual(r["discard_reason"], "not_about_us")

    def test_paragraph_under_heading(self):
        answer = "### 1. 튼튼피부과\n진료시간은 평일 10시~19시입니다.\n\n### 2. 바른피부과\n진료시간은 평일 9시~18시입니다."
        ok = check(claim("hours", "평일 10시~19시", "진료시간은 평일 10시~19시입니다"), answer)
        self.assertIsNone(ok["discard_reason"])
        bad = check(claim("hours", "평일 9시~18시", "진료시간은 평일 9시~18시입니다"), answer)
        self.assertEqual(bad["discard_reason"], "not_about_us")


class OtherClinicTest(unittest.TestCase):
    def test_other_clinic_between_name_and_quote(self):
        answer = "튼튼피부과와 바른피부과 두 곳을 추천합니다. 전화번호는 02-123-9999입니다."
        r = check(claim(quote="전화번호는 02-123-9999입니다"), answer)
        self.assertEqual(r["discard_reason"], "other_clinic_between")

    def test_competitor_list_name_between(self):
        answer = "튼튼피부과 근처에는 미소클리닉도 있습니다. 전화번호는 02-123-9999입니다."
        r = check(claim(quote="전화번호는 02-123-9999입니다"), answer, competitors=["미소"])
        self.assertEqual(r["discard_reason"], "other_clinic_between")

    def test_generic_words_are_not_other_clinics(self):
        answer = "튼튼피부과는 대학병원 출신 피부과 전문의가 진료하며 전화번호는 02-123-9999입니다."
        r = check(claim(quote="전화번호는 02-123-9999입니다"), answer)
        self.assertIsNone(r["discard_reason"])

    def test_quote_itself_names_other_clinic(self):
        answer = "튼튼피부과 주변에서는 바른피부과 02-123-9999 가 유명합니다."
        r = check(claim(quote="바른피부과 02-123-9999"), answer)
        self.assertEqual(r["discard_reason"], "other_clinic_between")


class EchoTest(unittest.TestCase):
    def test_value_already_in_question(self):
        answer = "네, 튼튼피부과의 전화번호는 02-123-9999입니다."
        r = check(claim(question="튼튼피부과 전화번호가 02-123-9999 맞나요?"), answer)
        self.assertEqual(r["discard_reason"], "echo_of_question")
        r = check(claim(question="튼튼피부과 전화번호 02 123 9999 맞아?"), answer)
        self.assertEqual(r["discard_reason"], "echo_of_question")

    def test_hours_echo(self):
        answer = "튼튼피부과는 토요일 15시까지 진료합니다."
        c = claim("hours", "토요일 15시까지", "튼튼피부과는 토요일 15시까지 진료합니다", question="튼튼피부과 토요일 3시까지 하나요?")
        self.assertEqual(check(c, answer)["discard_reason"], "echo_of_question")

    def test_status_echo(self):
        answer = "튼튼피부과는 폐업했습니다."
        c = claim("status", "폐업", "튼튼피부과는 폐업했습니다", question="튼튼피부과 폐업했어?", value="closed")
        self.assertEqual(check(c, answer)["discard_reason"], "echo_of_question")

    def test_service_denial_is_not_an_echo(self):
        answer = "튼튼피부과는 보톡스를 하지 않습니다."
        c = claim("services", "보톡스 안 함", "튼튼피부과는 보톡스를 하지 않습니다", question="튼튼피부과 보톡스 해?",
                  value={"service": "보톡스", "offered": False})
        self.assertIsNone(check(c, answer)["discard_reason"])


class AssertiveTest(unittest.TestCase):
    CASES = [
        "튼튼피부과는 예전에는 02-123-9999를 썼습니다",
        "튼튼피부과는 과거 02-123-9999였습니다",
        "튼튼피부과의 번호였던 02-123-9999",
        "튼튼피부과에 전화하신다면 02-123-9999입니다",
        "튼튼피부과 번호는 02-123-9999일 수 있습니다",
        "튼튼피부과 번호는 02-123-9999로 알려져 있으나 확인이 필요합니다",
        "튼튼피부과 번호는 아마 02-123-9999입니다",
        "튼튼피부과 번호는 02-123-9999인 것 같습니다",
        "튼튼피부과 번호는 02-123-9999로 보입니다",
        "튼튼피부과 번호는 02-123-9999로 바뀔 예정입니다",
    ]

    def test_hedged_quotes_are_discarded(self):
        for quote in self.CASES:
            with self.subTest(quote=quote):
                r = check(claim(quote=quote), quote + ".")
                self.assertEqual(r["discard_reason"], "not_assertive")

    def test_llm_said_not_assertive(self):
        r = check(claim(assertive=False), "튼튼피부과의 전화번호는 02-123-9999입니다.")
        self.assertEqual(r["discard_reason"], "not_assertive")

    def test_plain_statements_pass(self):
        # 작업 F(F1): raw 는 인용문에 있는 값이어야 한다. 예전에는 두 인용문에 같은 raw('평일 10:00~19:00')를 썼으나
        # 둘째 인용문(주말 10~15시)에는 그 값이 없어 이제 value_not_in_quote 로 탈락한다 — 인용문과 맞는 raw 로 고정.
        for raw, quote in [("평일 10:00~19:00", "튼튼피부과의 진료시간은 다음과 같습니다: 평일 10:00~19:00"),
                           ("주말 10:00~15:00", "튼튼피부과는 주말의 경우 10시~15시 진료합니다")]:
            with self.subTest(quote=quote):
                r = check(claim("hours", raw, quote), quote)
                self.assertIsNone(r["discard_reason"])


class BranchTest(unittest.TestCase):
    def test_branch_flags(self):
        ours = "튼튼피부과 강남점의 전화번호는 02-123-9999입니다."
        self.assertFalse(check(claim(quote="전화번호는 02-123-9999입니다"), ours, branch="강남점")["branch_mismatch"])
        missing = "튼튼피부과의 전화번호는 02-123-9999입니다."
        self.assertTrue(check(claim(), missing, branch="강남점")["branch_mismatch"])
        other = "튼튼피부과 신촌점의 전화번호는 02-123-9999입니다."
        self.assertTrue(check(claim(quote="전화번호는 02-123-9999입니다"), other, branch="강남점")["branch_mismatch"])
        both = "튼튼피부과 강남점과 신촌점 모두 전화번호는 02-123-9999입니다."
        self.assertTrue(check(claim(quote="전화번호는 02-123-9999입니다"), both, branch="강남점")["branch_mismatch"])
        words = "튼튼피부과 강남 지점의 장점은 친절입니다. 전화번호는 02-123-9999입니다."
        self.assertFalse(check(claim(quote="전화번호는 02-123-9999입니다"), words, branch="강남점")["branch_mismatch"])
        # 기준에 지점이 없으면 표시하지 않는다
        self.assertFalse(check(claim(), other)["branch_mismatch"])


class MapAndBatchTest(unittest.TestCase):
    def test_map_claims_skip_checks(self):
        c = claim(quote="02-123-9999", about_us=True)
        c["origin"] = {"kind": "map", "platform": "naver", "url": "https://map.naver.com/x", "place_name": "튼튼피부과"}
        self.assertEqual(check(c, ""), {"discard_reason": None, "branch_mismatch": False})

    def test_apply_keeps_discarded_claims(self):
        answer = "튼튼피부과의 전화번호는 02-123-9999입니다."
        out = apply_verification([claim(), claim(quote="없는 문장")], answer, names=NAMES)
        self.assertEqual([c["discard_reason"] for c in out], [None, "quote_not_found"])
        self.assertTrue(all("branch_mismatch" in c for c in out))


if __name__ == "__main__":
    unittest.main()
