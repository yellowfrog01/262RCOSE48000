"""AI 오답 감시 — 계약 상수·형태 검증, 그리고 온보딩 조사 항목(phone·hours·staff) 추가."""
from __future__ import annotations

import unittest

from fact_watch import contracts
from intake import research


def ai_claim(**over):
    c = {
        "claim_id": "", "field": "phone", "raw_value": "02-123-4567", "value": "021234567",
        "quote": "튼튼피부과 02-123-4567", "about_us": True, "assertive": True,
        "origin": {"kind": "ai_answer", "engine": "openai", "prompt_id": "p12", "run_number": 1, "call_key": "k",
                   "question": "질문"},
    }
    c.update(over)
    c["claim_id"] = c["claim_id"] or contracts.claim_id(c)
    return c


class ContractTest(unittest.TestCase):
    def test_constants(self):
        self.assertEqual(contracts.EXTRACTOR_VERSION, "1")
        self.assertEqual(contracts.COMPARATOR_VERSION, "2")  # 작업 F: 값-인용문 검사·운영 상태 범위·지도 상호 접미어
        self.assertEqual(set(contracts.FIELDS),
                         {"address", "phone", "hours", "closed_days", "staff", "services", "price", "status", "name"})
        self.assertEqual(contracts.VERDICTS, ("match", "wrong", "needs_check", "no_reference"))
        tiers = {k: v for k, v in contracts.SEVERITY.items()}
        self.assertEqual({k for k, v in tiers.items() if v == 1},
                         {"closed_or_moved", "phone_wrong", "address_wrong", "open_on_closed_day", "opens_later"})
        self.assertEqual({k for k, v in tiers.items() if v == 2},
                         {"closed_on_open_day", "closes_earlier", "staff_mismatch", "service_denied"})
        self.assertEqual({k for k, v in tiers.items() if v == 3},
                         {"price_diff", "floor_unit_diff", "unknown_staff", "opens_earlier", "closes_later", "partial"})
        self.assertEqual(contracts.verdict_of("phone_wrong"), "wrong")
        self.assertEqual(contracts.verdict_of("partial"), "needs_check")

    def test_claim_validation(self):
        self.assertEqual(contracts.validate_claim(ai_claim()), [])
        self.assertTrue(contracts.validate_claim(ai_claim(field="email")))
        self.assertTrue(contracts.validate_claim(ai_claim(about_us="yes")))
        self.assertTrue(contracts.validate_claim(ai_claim(discard_reason="because")))
        m = ai_claim(origin={"kind": "map", "platform": "naver", "url": "https://x", "place_name": "튼튼피부과"})
        self.assertEqual(contracts.validate_claim(m), [])
        self.assertTrue(contracts.validate_claim(ai_claim(origin={"kind": "map", "platform": "daum"})))
        self.assertTrue(contracts.validate_claim("x"))

    def test_claim_id_is_stable(self):
        a = ai_claim()
        b = ai_claim()
        self.assertEqual(a["claim_id"], b["claim_id"])
        self.assertRegex(a["claim_id"], r"^[0-9a-f]{16}$")
        self.assertNotEqual(a["claim_id"], ai_claim(origin={**a["origin"], "engine": "claude"})["claim_id"])
        # 질문 원문은 키에 넣지 않는다(같은 prompt_id 면 같다)
        self.assertEqual(a["claim_id"], contracts.claim_id({**a, "origin": {**a["origin"], "question": "다른 표기"}}))

    def test_finding_key(self):
        k = contracts.finding_key("phone", "021234567")
        self.assertEqual(k, contracts.finding_key("phone", "021234567"))
        self.assertNotEqual(k, contracts.finding_key("phone", "021234568"))
        self.assertNotEqual(k, contracts.finding_key("address", "021234567"))
        self.assertEqual(contracts.finding_key("hours", {"a": 1, "b": 2}), contracts.finding_key("hours", {"b": 2, "a": 1}))

    def test_finding_validation(self):
        good = {"finding_key": "0123456789abcdef", "field": "phone", "verdict": "wrong", "severity": 1,
                "kind": "phone_wrong", "claims": ["c1"], "sources": []}
        self.assertEqual(contracts.validate_finding(good), [])
        self.assertTrue(contracts.validate_finding({**good, "severity": 2}))
        self.assertTrue(contracts.validate_finding({**good, "verdict": "match"}))
        demoted = {**good, "verdict": "needs_check", "severity": 3, "branch_mismatch": True}
        self.assertEqual(contracts.validate_finding(demoted), [])
        self.assertTrue(contracts.validate_finding({**good, "finding_key": "XYZ"}))


class OnboardingItemsTest(unittest.TestCase):
    """조사 프롬프트에 phone·hours·staff 를 더했다. 기존 항목·label·규칙은 그대로."""

    def test_hyperlocal_items_added(self):
        prompt = research.SYSTEM_PROMPT
        start = prompt.index("- hyperlocal: address(")
        line = prompt[start: prompt.index("- regional_service:", start)]
        for key in ("address(", "region(", "specialty(", "owner_credentials(", "booking(", "local_competitors(",
                    "phone(", "hours(", "staff("):
            self.assertIn(key, line)
        self.assertIn("phone·hours·staff", line)
        self.assertIn("not_found", line)
        self.assertIn("추측", line)
        # 기존 고정 label 규칙은 그대로
        self.assertIn("기본 8항목의 label 은 다음 고정값을 그대로 써라", prompt)

    def test_medical_items_only_for_clinics(self):
        """작업 F(F8): phone·hours·staff 는 병원·의원(의료기관)일 때만 더한다. 법률사무소·학원에 의료 용어 질문이 가지 않게."""
        prompt = research.SYSTEM_PROMPT
        start = prompt.index("- hyperlocal: address(")
        line = prompt[start: prompt.index("- regional_service:", start)]
        head, _, medical = line.partition("phone(")
        self.assertTrue(medical, line)
        self.assertRegex(head, r"병원·의원[^\n]*(?:일 때만|인 경우에만)")
        self.assertIn("의료기관이 아니면", line)
        self.assertIn("넣지 마라", line)

    def test_new_keys_pass_validation(self):
        items = [
            {"key": k, "label": k, "status": "not_found", "value": [], "sources": [], "note": ""}
            for k in ("url", "platform", "channels", "press", "products", "personas", "keywords", "timing",
                      "address", "region", "specialty", "owner_credentials", "booking", "local_competitors",
                      "phone", "hours", "staff")
        ]
        items[-3] = {"key": "phone", "label": "대표 전화", "status": "confirmed", "value": ["02-123-4567"],
                     "sources": ["https://a.example/x", "https://b.example/y"], "note": ""}
        payload = research._validate_payload({
            "business_type": "hyperlocal", "business_type_reason": "", "items": items,
            "differentiator_candidates": [], "notes": "",
        })
        keys = [i["key"] for i in payload["items"]]
        self.assertEqual(len(keys), 17)
        self.assertIn("hours", keys)
        self.assertEqual(payload["items"][-3]["status"], "confirmed")


if __name__ == "__main__":
    unittest.main()
