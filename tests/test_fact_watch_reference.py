"""AI 오답 감시 — 기준(병원 정보) 고르기·구조화·해시."""
from __future__ import annotations

import copy
import json
import unittest

from fact_watch import contracts
from fact_watch.reference import build_reference, reference_from_onboarding, reference_hash, resolve_raw_facts


def research_item(key, value, status="confirmed"):
    return {"key": key, "label": key, "status": status, "value": value, "sources": [], "note": ""}


def row(**over):
    base = {
        "brand_slug": "c_test",
        "display_name": "튼튼피부과",
        "research": {
            "business_type": "hyperlocal",
            "items": [
                research_item("address", ["서울특별시 강남구 테헤란로 123, 5층"]),
                research_item("phone", ["02-123-4567"]),
                research_item("hours", ["평일 10:00~19:00", "토요일 10:00~15:00", "일요일·공휴일 휴진"]),
                research_item("staff", ["홍길동 대표원장(피부과 전문의)"]),
                research_item("products", ["여드름 치료", "보톡스·필러"]),
                research_item("specialty", ["피부과"]),
            ],
        },
        "customer_answers": {"items": []},
        "operator_facts": {},
    }
    base.update(over)
    return base


class ResolveTest(unittest.TestCase):
    def test_research_confirmed_only(self):
        r = row()
        r["research"]["items"].append(research_item("prices", ["보톡스 100유닛 5만원"]))  # 조사값 가격은 쓰지 않는다
        r["research"]["items"][1] = research_item("phone", ["02-999-9999"], status="not_found")
        facts = resolve_raw_facts(r)["facts"]
        self.assertNotIn("phone", facts)
        self.assertNotIn("prices", facts)
        self.assertEqual(facts["address"], {"source": "research", "raw": ["서울특별시 강남구 테헤란로 123, 5층"]})

    def test_customer_beats_research_and_operator_beats_all(self):
        r = row(customer_answers={"items": [
            {"key": "phone", "resolution": "corrected", "value": ["02-555-5555"], "note": ""},
            {"key": "address", "resolution": "confirmed", "value": [], "note": ""},
            {"key": "staff", "resolution": "corrected", "value": [], "note": ""},  # 조사값 부정
            {"key": "hours", "resolution": "answered", "value": ["평일 09:00~18:00"], "note": ""},
        ]}, operator_facts={"hours": ["평일 11:00~20:00"], "prices": ["보톡스 100유닛 5만원"], "branch": ["강남점"]})
        raw = resolve_raw_facts(r, {"brand_name": "튼튼피부과", "brand_keywords": ["튼튼 피부과", "튼튼피부과의원"]})
        facts = raw["facts"]
        self.assertEqual(facts["phone"], {"source": "customer", "raw": ["02-555-5555"]})
        self.assertEqual(facts["address"]["source"], "customer")  # 조사값을 고객이 확인
        self.assertEqual(facts["address"]["raw"], ["서울특별시 강남구 테헤란로 123, 5층"])
        self.assertNotIn("staff", facts)
        self.assertEqual(facts["hours"], {"source": "operator", "raw": ["평일 11:00~20:00"]})
        self.assertEqual(facts["prices"]["source"], "operator")
        self.assertEqual(raw["branch"], "강남점")
        # 공백만 다른 별칭은 하나로
        self.assertEqual(raw["names"], ["튼튼피부과", "튼튼피부과의원"])

    def test_confirmed_without_research_value_is_nothing(self):
        # resolveFinalItems 와 같게: 조사값이 없는데 confirmed 면 아무것도 쓰지 않는다.
        r = row(research={"items": []}, customer_answers={"items": [
            {"key": "phone", "resolution": "confirmed", "value": ["02-111-1111"], "note": ""}]})
        self.assertNotIn("phone", resolve_raw_facts(r)["facts"])

    def test_old_onboarding_rows_without_new_keys(self):
        r = row(research={"items": [research_item("address", ["서울 강남구 테헤란로 123"])]})
        r.pop("operator_facts")
        ref = reference_from_onboarding(r)
        self.assertEqual(ref["fields"]["phone"]["state"], "missing")
        self.assertEqual(ref["fields"]["hours"]["state"], "missing")
        self.assertEqual(ref["fields"]["closed_days"]["state"], "missing")
        self.assertEqual(ref["fields"]["staff"]["state"], "missing")
        self.assertEqual(ref["fields"]["price"]["state"], "missing")
        self.assertEqual(ref["fields"]["address"]["state"], "ok")
        self.assertEqual(contracts.validate_reference(ref), [])

    def test_json_string_columns_and_empty_row(self):
        r = row()
        r["research"] = json.dumps(r["research"], ensure_ascii=False)
        self.assertEqual(reference_from_onboarding(r)["fields"]["phone"]["state"], "ok")
        empty = reference_from_onboarding({})
        self.assertEqual(empty["names"], [])
        self.assertEqual(contracts.validate_reference(empty), [])


class BuildTest(unittest.TestCase):
    def test_structured_reference(self):
        ref = reference_from_onboarding(row(operator_facts={"branch": ["강남점"]}))
        self.assertEqual(contracts.validate_reference(ref), [])
        f = ref["fields"]
        self.assertEqual(ref["branch"], "강남점")
        self.assertEqual(f["phone"]["value"], ["021234567"])
        self.assertEqual(f["phone"]["raw"], ["02-123-4567"])
        self.assertEqual(f["address"]["value"]["road"], "테헤란로")
        self.assertEqual(f["address"]["value"]["floor"], "5")
        self.assertEqual(f["hours"]["value"]["sat"], {"open": "10:00", "close": "15:00"})
        self.assertIsNone(f["hours"]["value"]["sun"])
        self.assertEqual(f["closed_days"]["value"], ["sun", "holiday"])
        self.assertEqual(f["staff"]["value"], [{"name": "홍길동", "title": "대표원장"}])
        self.assertEqual(f["services"]["value"], ["보톡스·필러", "여드름 치료", "피부과"])
        self.assertEqual(f["price"]["state"], "missing")
        self.assertEqual(f["status"]["value"], "open")

    def test_unparsed_states(self):
        r = row(operator_facts={"phone": ["전화 상담 불가"], "hours": ["진료시간은 전화로 문의"], "staff": ["피부과 전문의 3명"],
                                "address": ["강남역 근처"], "prices": ["가격 문의"]})
        f = reference_from_onboarding(r)["fields"]
        for name in ("phone", "hours", "closed_days", "staff", "address", "price"):
            with self.subTest(name=name):
                self.assertEqual(f[name]["state"], "unparsed")
                self.assertIsNone(f[name]["value"])
                self.assertTrue(f[name]["raw"])

    def test_two_different_addresses_are_unparsed(self):
        r = row(operator_facts={"address": ["서울 강남구 테헤란로 123", "서울 강남구 논현로 45"]})
        self.assertEqual(reference_from_onboarding(r)["fields"]["address"]["state"], "unparsed")
        same = row(operator_facts={"address": ["서울 강남구 테헤란로 123", "5층 (역삼동)"]})
        a = reference_from_onboarding(same)["fields"]["address"]
        self.assertEqual(a["state"], "ok")


class HashTest(unittest.TestCase):
    def test_same_meaning_same_hash(self):
        a = reference_from_onboarding(row())
        b_row = row(operator_facts={
            "phone": ["+82 2 123 4567"],
            "address": ["서울 강남구 테헤란로123 5층"],
            "hours": ["월~금 오전 10시~오후 7시", "토 10시~15시", "일요일, 공휴일 휴진"],
            "staff": ["대표원장 홍길동"],
        })
        b = reference_from_onboarding(b_row)
        self.assertNotEqual(a["fields"]["phone"]["raw"], b["fields"]["phone"]["raw"])
        self.assertEqual(reference_hash(a), reference_hash(b))

    def test_changed_value_changes_hash(self):
        a = reference_from_onboarding(row())
        for facts in ({"phone": ["02-123-4568"]}, {"hours": ["평일 10:00~20:00", "토요일 10:00~15:00", "일요일·공휴일 휴진"]},
                      {"branch": ["강남점"]}, {"address": ["서울 강남구 테헤란로 125, 5층"]}):
            with self.subTest(facts=facts):
                self.assertNotEqual(reference_hash(a), reference_hash(reference_from_onboarding(row(operator_facts=facts))))

    def test_hash_is_stable_and_hex(self):
        ref = reference_from_onboarding(row())
        h = reference_hash(ref)
        self.assertRegex(h, r"^[0-9a-f]{64}$")
        self.assertEqual(h, reference_hash(copy.deepcopy(ref)))
        self.assertEqual(h, reference_hash(json.loads(json.dumps(ref))))

    def test_build_reference_from_raw_facts_directly(self):
        ref = build_reference({"names": ["A의원"], "branch": None, "facts": {"phone": {"source": "operator", "raw": ["1588-0000"]}}})
        self.assertEqual(ref["fields"]["phone"]["value"], ["15880000"])
        self.assertEqual(ref["fields"]["phone"]["source"], "operator")


if __name__ == "__main__":
    unittest.main()
