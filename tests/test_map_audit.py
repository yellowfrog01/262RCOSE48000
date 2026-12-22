"""작업 3 지도 정보 일치 점검 — 플랫폼 응답 파싱·매칭·주장·대조·산출물. HTTP 는 전부 대역(실제 호출 없음)."""
from __future__ import annotations

import io
import json
from datetime import datetime, timezone
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

from fact_watch import contracts
from fact_watch.reference import reference_from_onboarding
from map_audit import collect, match, platforms

NAME = "튼튼피부과의원"
KEYS = {
    "NAVER_CLIENT_ID": "nv-id-SECRET-111",
    "NAVER_CLIENT_SECRET": "nv-secret-SECRET-222",
    "KAKAO_REST_API_KEY": "kk-key-SECRET-333",
    "GOOGLE_PLACES_API_KEY": "gg-key-SECRET-444",
}
SECRETS = list(KEYS.values())


def reference(**facts):
    base = {"phone": ["02-123-4567"], "address": ["서울 강남구 테헤란로 123 5층"]}
    base.update(facts)
    return reference_from_onboarding({"display_name": NAME, "operator_facts": {k: v for k, v in base.items() if v}})


# ── 공식 문서 예시 모양의 고정 응답 ────────────────────────────────────

def naver_body(items):
    return {"lastBuildDate": "Mon, 16 Nov 2026 10:00:00 +0900", "total": len(items), "start": 1,
            "display": len(items), "items": items}


def naver_item(title, road, jibun="서울특별시 강남구 역삼동 123-4", phone=""):
    return {"title": title, "link": "https://clinic.example/", "category": "병원,의원>피부과",
            "description": "", "telephone": phone, "address": jibun, "roadAddress": road,
            "mapx": "1270000000", "mapy": "375000000"}


def kakao_body(docs):
    return {"meta": {"total_count": len(docs), "pageable_count": len(docs), "is_end": True,
                     "same_name": {"region": [], "keyword": NAME, "selected_region": ""}},
            "documents": docs}


def kakao_doc(name, road, phone="02-123-4567", jibun="서울 강남구 역삼동 123-4", pid="26338954"):
    return {"id": pid, "place_name": name, "category_name": "의료,건강 > 병원 > 피부과",
            "category_group_code": "HP8", "category_group_name": "병원", "phone": phone,
            "address_name": jibun, "road_address_name": road, "x": "127.0", "y": "37.5",
            "place_url": f"http://place.map.kakao.com/{pid}", "distance": ""}


def google_body(places):
    return {"places": places}


def google_place(name, address, phone="02-123-4567"):
    out = {"id": "ChIJexample", "displayName": {"text": name, "languageCode": "ko"},
           "formattedAddress": address, "googleMapsUri": "https://maps.google.com/?cid=1"}
    if phone:
        out["nationalPhoneNumber"] = phone
    return out


class FakeHttp:
    """(method, url, headers, params, body, timeout) 기록. responses: platform → [(status, data) | Exception, ...]"""

    def __init__(self, **responses):
        self.responses = {k: list(v) for k, v in responses.items()}
        self.calls = []

    def __call__(self, method, url, *, headers, params=None, body=None, timeout):
        self.calls.append({"method": method, "url": url, "headers": dict(headers), "params": params, "body": body,
                           "timeout": timeout})
        platform = ("naver" if "naver" in url else "kakao" if "kakao" in url else "google")
        queue = self.responses.get(platform) or []
        if not queue:
            raise AssertionError(f"unexpected call {platform}")
        item = queue.pop(0)
        if isinstance(item, BaseException):
            raise item
        return item

    def platforms_called(self):
        return [("naver" if "naver" in c["url"] else "kakao" if "kakao" in c["url"] else "google") for c in self.calls]


def good_http():
    return FakeHttp(
        naver=[(200, naver_body([naver_item("<b>튼튼피부과의원</b>", "서울특별시 강남구 테헤란로 123 5층",
                                            phone="02-123-4567")]))],
        kakao=[(200, kakao_body([kakao_doc("튼튼피부과의원", "서울 강남구 테헤란로 123")]))],
        google=[(200, google_body([google_place("튼튼피부과의원", "대한민국 서울특별시 강남구 테헤란로 123 5층")]))],
    )


class Gate:
    def __init__(self, allowed=True, reason=""):
        self.allowed, self.reason = allowed, reason
        self.asked = 0
        self.spent = []

    def gate(self):
        self.asked += 1
        return self.allowed, self.reason

    def spend(self, cost):
        self.spent.append(cost)


# ── 플랫폼 ──────────────────────────────────────────────────────────────

class PlatformParseTest(unittest.TestCase):
    def test_naver_request_and_parse_strips_tags_and_entities(self):
        http = FakeHttp(naver=[(200, naver_body([naver_item("<b>튼튼</b>피부과&amp;의원", "서울특별시 강남구 테헤란로 123",
                                                            phone="02-123-4567")]))])
        places = platforms.search("naver", NAME, "서울 강남구", env=KEYS, http=http)
        call = http.calls[0]
        self.assertEqual(call["method"], "GET")
        self.assertEqual(call["url"], platforms.NAVER_URL)
        self.assertEqual(call["headers"]["X-Naver-Client-Id"], KEYS["NAVER_CLIENT_ID"])
        self.assertEqual(call["headers"]["X-Naver-Client-Secret"], KEYS["NAVER_CLIENT_SECRET"])
        self.assertEqual(call["params"]["query"], f"서울 강남구 {NAME}")
        self.assertNotIn(KEYS["NAVER_CLIENT_ID"], json.dumps(call["params"], ensure_ascii=False))
        self.assertEqual(places, [{"platform": "naver", "place_name": "튼튼피부과&의원",
                                   "address": "서울특별시 강남구 역삼동 123-4",
                                   "road_address": "서울특별시 강남구 테헤란로 123", "phone": "02-123-4567",
                                   "url": None}])

    def test_kakao_request_and_parse(self):
        http = FakeHttp(kakao=[(200, kakao_body([kakao_doc("튼튼피부과의원 강남점", "서울 강남구 테헤란로 123")]))])
        places = platforms.search("kakao", NAME, "서울 강남구", env=KEYS, http=http)
        call = http.calls[0]
        self.assertEqual(call["url"], platforms.KAKAO_URL)
        self.assertEqual(call["headers"]["Authorization"], f"KakaoAK {KEYS['KAKAO_REST_API_KEY']}")
        self.assertEqual(call["params"]["query"], f"서울 강남구 {NAME}")
        self.assertEqual(places[0], {"platform": "kakao", "place_name": "튼튼피부과의원 강남점",
                                     "address": "서울 강남구 역삼동 123-4", "road_address": "서울 강남구 테헤란로 123",
                                     "phone": "02-123-4567", "url": "http://place.map.kakao.com/26338954"})

    def test_google_request_and_parse(self):
        http = FakeHttp(google=[(200, google_body([google_place("튼튼피부과의원", "대한민국 서울특별시 강남구 테헤란로 123")]))])
        places = platforms.search("google", NAME, "서울 강남구", env=KEYS, http=http)
        call = http.calls[0]
        self.assertEqual(call["method"], "POST")
        self.assertEqual(call["url"], platforms.GOOGLE_URL)
        self.assertEqual(call["headers"]["X-Goog-Api-Key"], KEYS["GOOGLE_PLACES_API_KEY"])
        self.assertEqual(call["headers"]["X-Goog-FieldMask"], platforms.GOOGLE_FIELD_MASK)
        self.assertEqual(call["body"]["textQuery"], f"서울 강남구 {NAME}")
        self.assertEqual(call["body"]["languageCode"], "ko")
        self.assertEqual(call["body"]["regionCode"], "KR")
        self.assertIsNone(call["params"])  # 키를 쿼리에 넣지 않는다
        self.assertEqual(places[0]["place_name"], NAME)
        self.assertEqual(places[0]["address"], "서울특별시 강남구 테헤란로 123")  # '대한민국' 머리말 제거
        self.assertEqual(places[0]["phone"], "02-123-4567")
        self.assertEqual(places[0]["url"], "https://maps.google.com/?cid=1")

    def test_empty_or_missing_fields_are_none(self):
        http = FakeHttp(google=[(200, {})], kakao=[(200, kakao_body([kakao_doc("가", "", phone="")]))])
        self.assertEqual(platforms.search("google", NAME, "서울 강남구", env=KEYS, http=http), [])
        p = platforms.search("kakao", NAME, "서울 강남구", env=KEYS, http=http)[0]
        self.assertIsNone(p["phone"])
        self.assertIsNone(p["road_address"])

    def test_no_key_raises_without_calling(self):
        http = FakeHttp()
        for platform in platforms.PLATFORMS:
            with self.subTest(platform=platform):
                with self.assertRaises(platforms.NoKey):
                    platforms.search(platform, NAME, "서울 강남구", env={}, http=http)
        only_id = {"NAVER_CLIENT_ID": "x"}  # 둘 다 있어야 한다
        with self.assertRaises(platforms.NoKey):
            platforms.search("naver", NAME, "서울 강남구", env=only_id, http=http)
        self.assertEqual(http.calls, [])
        self.assertEqual(platforms.available_platforms({}), [])
        self.assertEqual(platforms.available_platforms({"KAKAO_REST_API_KEY": "k", "GOOGLE_PLACES_API_KEY": " "}),
                         ["kakao"])

    def test_retry_once_then_error_codes_without_secrets(self):
        cases = [
            ([(500, {}), (200, kakao_body([]))], None),
            ([TimeoutError("boom " + KEYS["KAKAO_REST_API_KEY"]), (200, kakao_body([]))], None),
            ([(500, {}), (503, {})], "http_503"),
            ([(401, {"msg": KEYS["KAKAO_REST_API_KEY"]})], "http_401"),
            ([ConnectionError(KEYS["KAKAO_REST_API_KEY"]), ConnectionError("again")], "network"),
            ([(200, {"documents": "x"})], "bad_response"),
            ([(200, None)], "bad_response"),
        ]
        for responses, code in cases:
            with self.subTest(code=code):
                http = FakeHttp(kakao=responses)
                if code is None:
                    self.assertEqual(platforms.search("kakao", NAME, "서울 강남구", env=KEYS, http=http), [])
                    self.assertEqual(len(http.calls), 2)
                    continue
                with self.assertRaises(platforms.PlatformError) as ctx:
                    platforms.search("kakao", NAME, "서울 강남구", env=KEYS, http=http)
                self.assertEqual(ctx.exception.code, code)
                for secret in SECRETS:
                    self.assertNotIn(secret, str(ctx.exception))
                    self.assertNotIn(secret, repr(ctx.exception))
                self.assertLessEqual(len(http.calls), 2)

    def test_default_http_uses_timeout_and_never_puts_key_in_url(self):
        captured = {}

        class Resp:
            status_code = 200

            def json(self):
                return {"places": []}

        def fake_request(method, url, **kw):
            captured.update(method=method, url=url, **kw)
            return Resp()

        with mock.patch.object(platforms.requests, "request", side_effect=fake_request):
            status, data = platforms.default_http("POST", platforms.GOOGLE_URL, headers={"X-Goog-Api-Key": "k"},
                                                  body={"textQuery": "q"}, timeout=7)
        self.assertEqual((status, data), (200, {"places": []}))
        self.assertEqual(captured["timeout"], 7)
        self.assertNotIn("key", captured["url"].lower())


# ── 매칭 ────────────────────────────────────────────────────────────────

def place(name, road, platform="kakao", phone="02-123-4567", address=None):
    return {"platform": platform, "place_name": name, "address": address, "road_address": road, "phone": phone,
            "url": "https://map.example/1"}


class MatchTest(unittest.TestCase):
    def setUp(self):
        self.ref = reference()

    def pick(self, candidates, ref=None):
        return match.pick(candidates, ref or self.ref)

    def test_exact_name_same_gu(self):
        state, chosen, _ = self.pick([place(NAME, "서울 강남구 테헤란로 123")])
        self.assertEqual(state, "ok")
        self.assertEqual(chosen["place_name"], NAME)

    def test_contains_relation_and_spacing(self):
        for name in ("튼튼 피부과의원", "튼튼피부과의원 강남점", "튼튼피부과의원(강남)"):
            with self.subTest(name=name):
                state, chosen, _ = self.pick([place(name, "서울 강남구 테헤란로 123")])
                self.assertEqual(state, "ok")
        ref = reference_from_onboarding({"display_name": "튼튼피부과", "operator_facts": {
            "address": ["서울 강남구 테헤란로 123"]}})
        self.assertEqual(self.pick([place("튼튼피부과의원", "서울 강남구 테헤란로 9")], ref)[0], "ok")

    def test_same_name_other_gu_is_not_ours(self):
        state, chosen, _ = self.pick([place(NAME, "서울 서초구 강남대로 1")])
        self.assertEqual((state, chosen), ("not_found", None))

    def test_jibun_only_address_uses_gu(self):
        state, _, _ = self.pick([place(NAME, None, address="서울 강남구 역삼동 123-4")])
        self.assertEqual(state, "ok")

    def test_other_clinic_not_matched(self):
        self.assertEqual(self.pick([place("바른피부과의원", "서울 강남구 테헤란로 123")])[0], "not_found")
        self.assertEqual(self.pick([])[0], "not_found")

    def test_exact_name_wins_over_contains(self):
        state, chosen, _ = self.pick([place("튼튼피부과의원 주차장", "서울 강남구 테헤란로 123"),
                                      place(NAME, "서울 강남구 테헤란로 123")])
        self.assertEqual(state, "ok")
        self.assertEqual(chosen["place_name"], NAME)

    def test_two_exact_same_gu_is_ambiguous(self):
        state, chosen, cands = self.pick([place(NAME, "서울 강남구 테헤란로 123"), place(NAME, "서울 강남구 논현로 5")])
        self.assertEqual((state, chosen), ("ambiguous", None))
        self.assertEqual(len(cands), 2)

    def test_two_contains_without_exact_is_ambiguous(self):
        state, _, _ = self.pick([place("튼튼피부과의원 강남점", "서울 강남구 테헤란로 123"),
                                 place("튼튼피부과의원 역삼점", "서울 강남구 논현로 5")])
        self.assertEqual(state, "ambiguous")

    def test_same_name_branches_resolved_by_our_branch(self):
        ref = reference_from_onboarding({"display_name": NAME, "operator_facts": {
            "address": ["서울 강남구 테헤란로 123"], "branch": ["강남점"]}})
        state, chosen, _ = self.pick([place("튼튼피부과의원 강남점", "서울 강남구 테헤란로 123"),
                                      place("튼튼피부과의원 역삼점", "서울 강남구 논현로 5")], ref)
        self.assertEqual(state, "ok")
        self.assertEqual(chosen["place_name"], "튼튼피부과의원 강남점")

    def test_does_not_choose_by_phone_or_detail_address(self):
        # 전화·상세 주소가 다른 후보도 상호·시군구로 고른다(그래야 틀린 정보를 잡는다)
        state, chosen, _ = self.pick([place(NAME, "서울 강남구 논현로 999", phone="02-999-9999")])
        self.assertEqual(state, "ok")


# ── 실행 ────────────────────────────────────────────────────────────────

class RunTest(unittest.TestCase):
    def run_check(self, http=None, env=KEYS, ref=None, gate=None, **kw):
        gate = gate if gate is not None else Gate()
        report = collect.run_map_check(ref or reference(), name=NAME, env=env, http=http or good_http(),
                                       google_gate=gate.gate, on_google_spend=gate.spend, **kw)
        return report, gate

    def test_all_match_report_shape(self):
        report, gate = self.run_check()
        self.assertEqual(report["version"], 1)
        self.assertTrue(report["checked_at"])
        self.assertEqual(len(report["reference_hash"]), 64)
        for p in platforms.PLATFORMS:
            self.assertEqual(report["platforms"][p]["state"], "ok", p)
            self.assertEqual(sorted(report["platforms"][p]["checked_fields"]), ["address", "name", "phone"])
        self.assertTrue(all(f["verdict"] == "match" for f in report["findings"]))
        for f in report["findings"]:
            self.assertEqual(contracts.validate_finding(f), [], f)
            self.assertEqual(f["sources"][0]["kind"], "map")
            self.assertIn(f["platform"], platforms.PLATFORMS)
        self.assertEqual(gate.spent, [collect.GOOGLE_COST_USD])
        self.assertEqual(report["platforms"]["naver"]["place"]["place_name"], NAME)

    def test_wrong_phone_found_on_candidate_selected_by_name(self):
        http = good_http()
        http.responses["kakao"] = [(200, kakao_body([kakao_doc(NAME, "서울 강남구 테헤란로 123", phone="02-123-9999")]))]
        report, _ = self.run_check(http)
        wrong = [f for f in report["findings"] if f["verdict"] == "wrong"]
        self.assertEqual(len(wrong), 1)
        f = wrong[0]
        self.assertEqual((f["platform"], f["field"], f["kind"], f["severity"]), ("kakao", "phone", "phone_wrong", 1))
        self.assertEqual(f["claimed"], "02-123-9999")
        self.assertEqual(f["reference"], "02-123-4567")
        self.assertNotIn("AI", f["summary"])
        self.assertIn("카카오", f["summary"])

    def test_safe_number_and_name_diff_are_needs_check(self):
        http = good_http()
        http.responses["naver"] = [(200, naver_body([naver_item("튼튼피부과의원 역삼점", "서울특별시 강남구 테헤란로 123",
                                                                phone="0507-1234-5678")]))]
        ref = reference_from_onboarding({"display_name": NAME, "operator_facts": {
            "phone": ["02-123-4567"], "address": ["서울 강남구 테헤란로 123"], "branch": ["강남점"]}})
        report, _ = self.run_check(http, ref=ref)
        naver = {f["field"]: f for f in report["findings"] if f["platform"] == "naver"}
        self.assertEqual((naver["phone"]["verdict"], naver["phone"]["kind"]), ("needs_check", "partial"))
        self.assertEqual((naver["name"]["verdict"], naver["name"]["kind"]), ("needs_check", "partial"))

    def test_wrong_address(self):
        http = good_http()
        http.responses["google"] = [(200, google_body([google_place(NAME, "대한민국 서울특별시 강남구 논현로 5")]))]
        report, _ = self.run_check(http)
        f = next(f for f in report["findings"] if f["platform"] == "google" and f["field"] == "address")
        self.assertEqual((f["verdict"], f["kind"]), ("wrong", "address_wrong"))

    def test_missing_phone_on_map_is_not_checked(self):
        http = good_http()
        http.responses["naver"] = [(200, naver_body([naver_item(NAME, "서울특별시 강남구 테헤란로 123")]))]
        report, _ = self.run_check(http)
        self.assertNotIn("phone", report["platforms"]["naver"]["checked_fields"])
        self.assertFalse([f for f in report["findings"] if f["platform"] == "naver" and f["field"] == "phone"])

    def test_reference_without_phone_does_not_check_phone(self):
        report, _ = self.run_check(ref=reference(phone=None))
        for p in platforms.PLATFORMS:
            self.assertNotIn("phone", report["platforms"][p]["checked_fields"])
        self.assertFalse([f for f in report["findings"] if f["verdict"] in ("wrong", "needs_check")])

    def test_no_key_platforms_skipped_without_call(self):
        http = good_http()
        report, gate = self.run_check(http, env={"KAKAO_REST_API_KEY": KEYS["KAKAO_REST_API_KEY"]})
        self.assertEqual(http.platforms_called(), ["kakao"])
        self.assertEqual(report["platforms"]["naver"], {"state": "no_key"})
        self.assertEqual(report["platforms"]["google"], {"state": "no_key"})
        self.assertEqual(gate.asked, 0)
        self.assertEqual(gate.spent, [])

    def test_error_state_and_others_continue(self):
        http = good_http()
        http.responses["naver"] = [(500, {}), (500, {})]
        report, _ = self.run_check(http)
        self.assertEqual(report["platforms"]["naver"], {"state": "error", "error": "http_500"})
        self.assertEqual(report["platforms"]["kakao"]["state"], "ok")

    def test_not_found_and_ambiguous(self):
        http = good_http()
        http.responses["naver"] = [(200, naver_body([]))]
        http.responses["kakao"] = [(200, kakao_body([kakao_doc(NAME, "서울 강남구 테헤란로 123", pid="1"),
                                                     kakao_doc(NAME, "서울 강남구 논현로 5", pid="2")]))]
        report, _ = self.run_check(http)
        self.assertEqual(report["platforms"]["naver"], {"state": "not_found", "query": NAME, "queries": [NAME]})
        self.assertEqual(report["platforms"]["kakao"]["state"], "ambiguous")
        self.assertEqual(len(report["platforms"]["kakao"]["candidates"]), 2)
        self.assertFalse([f for f in report["findings"] if f["platform"] in ("naver", "kakao")])

    def test_no_reference_means_no_calls(self):
        http = FakeHttp()
        for ref in (reference(address=None),
                    reference_from_onboarding({"display_name": "", "operator_facts": {"address": ["서울 강남구 테헤란로 1"]}})):
            report, gate = self.run_check(http, ref=ref)
            self.assertEqual({p: v["state"] for p, v in report["platforms"].items()},
                             {"naver": "no_reference", "kakao": "no_reference", "google": "no_reference"})
        self.assertEqual(http.calls, [])
        self.assertEqual(gate.spent, [])

    def test_google_budget_gate(self):
        http = good_http()
        report, gate = self.run_check(http, gate=Gate(False, "이번 달 병원 상한 초과"))
        self.assertEqual(report["platforms"]["google"], {"state": "budget"})
        self.assertNotIn("google", http.platforms_called())
        self.assertEqual(gate.spent, [])
        # 게이트가 없으면(원장을 확인할 수 없으면) 구글은 부르지 않는다
        http = good_http()
        report = collect.run_map_check(reference(), name=NAME, env=KEYS, http=http)
        self.assertEqual(report["platforms"]["google"], {"state": "budget"})
        self.assertNotIn("google", http.platforms_called())

    def test_google_spend_recorded_even_on_error_response(self):
        http = good_http()
        http.responses["google"] = [(500, {}), (500, {})]
        report, gate = self.run_check(http)
        self.assertEqual(report["platforms"]["google"]["state"], "error")
        self.assertEqual(gate.asked, 1)
        self.assertEqual(gate.spent, [collect.GOOGLE_COST_USD * 2])  # 재시도까지 보수적으로
        self.assertLessEqual(len([p for p in http.platforms_called() if p == "google"]), collect.GOOGLE_MAX_CALLS)

    def test_gate_exception_is_budget(self):
        def bad_gate():
            raise RuntimeError("ledger down")
        report = collect.run_map_check(reference(), name=NAME, env=KEYS, http=good_http(), google_gate=bad_gate,
                                       on_google_spend=lambda c: None)
        self.assertEqual(report["platforms"]["google"], {"state": "budget"})

    def test_unexpected_exception_in_platform_is_error(self):
        with mock.patch.object(platforms, "search", side_effect=ValueError(KEYS["KAKAO_REST_API_KEY"])):
            report, _ = self.run_check()
        for p in platforms.PLATFORMS:
            self.assertEqual(report["platforms"][p]["state"], "error")
        self.assertNotIn(KEYS["KAKAO_REST_API_KEY"], json.dumps(report, ensure_ascii=False))

    def test_keys_never_in_report(self):
        http = good_http()
        http.responses["naver"] = [(401, {"errorMessage": KEYS["NAVER_CLIENT_ID"]})]
        report, _ = self.run_check(http)
        text = json.dumps(report, ensure_ascii=False)
        for secret in SECRETS:
            self.assertNotIn(secret, text)


# ── 못 찾으면 검색어를 바꿔 다시 찾기(네이버·카카오만) ──────────────────────
# 실측(2026-11-18): 카카오에 "하늘결피부과 강남본점"·"하늘결피부과" 은 0건, "하늘결피부과 의원" 은 "하늘결피부과의원".

DR_NAME = "하늘결피부과 강남본점"


def dr_reference():
    return reference_from_onboarding({"display_name": DR_NAME, "operator_facts": {
        "phone": ["02-555-1234"], "address": ["서울 강남구 강남대로 100 7층"]}})


def kakao_real(query_log):
    """실측 표를 재현하는 카카오 대역: 검색어(지역 포함)에 따라 0건 또는 '하늘결피부과의원'."""
    hit = {"서울 강남구 하늘결피부과 의원", "서울 강남구 하늘결피부과의원", "서울 강남구 강남구 하늘결피부과의원", "하늘결피부과 의원"}

    def respond(query):
        query_log.append(query)
        if query in hit:
            return 200, kakao_body([kakao_doc("하늘결피부과의원", "서울 강남구 강남대로 100", phone="02-555-1234",
                                              jibun="서울 강남구 역삼동 825")])
        return 200, kakao_body([])
    return respond


class QueryHttp(FakeHttp):
    """플랫폼별로 검색어를 보고 답하는 대역(responder: query → (status, data) 또는 예외)."""

    def __init__(self, **responders):
        super().__init__()
        self.responders = responders

    def __call__(self, method, url, *, headers, params=None, body=None, timeout):
        self.calls.append({"method": method, "url": url, "headers": dict(headers), "params": params, "body": body,
                           "timeout": timeout})
        platform = ("naver" if "naver" in url else "kakao" if "kakao" in url else "google")
        responder = self.responders.get(platform)
        if responder is None:
            raise AssertionError(f"unexpected call {platform}")
        query = (params or {}).get("query") or (body or {}).get("textQuery")
        item = responder(query)
        if isinstance(item, BaseException):
            raise item
        return item

    def queries(self, platform):
        return [(c["params"] or {}).get("query") or (c["body"] or {}).get("textQuery")
                for c in self.calls if platform in c["url"]]


class RetryQueryTest(unittest.TestCase):
    def run_check(self, http, ref=None, name=DR_NAME, gate=None, only=platforms.PLATFORMS):
        gate = gate if gate is not None else Gate()
        report = collect.run_map_check(ref or dr_reference(), name=name, env=KEYS, http=http,
                                       google_gate=gate.gate, on_google_spend=gate.spend, only=only)
        return report, gate

    def test_kakao_finds_clinic_with_legal_suffix_query(self):
        log = []
        http = QueryHttp(kakao=kakao_real(log))
        report, _ = self.run_check(http, only=("kakao",))
        kakao = report["platforms"]["kakao"]
        self.assertEqual(kakao["state"], "ok")
        self.assertEqual(kakao["query"], "하늘결피부과 의원")
        self.assertEqual(kakao["place"]["place_name"], "하늘결피부과의원")
        self.assertEqual(log, ["서울 강남구 하늘결피부과 강남본점", "서울 강남구 하늘결피부과", "서울 강남구 하늘결피부과 의원"])
        # 상호·주소·전화 대조가 돈다
        self.assertEqual(sorted(kakao["checked_fields"]), ["address", "name", "phone"])
        by_field = {f["field"]: f for f in report["findings"] if f["platform"] == "kakao"}
        self.assertEqual(by_field["address"]["verdict"], "match")
        self.assertEqual(by_field["phone"]["verdict"], "match")
        self.assertEqual(by_field["name"]["verdict"], "match")

    def test_pick_accepts_name_without_branch_containing_base(self):
        state, chosen, _ = match.pick([{"place_name": "하늘결피부과의원", "road_address": "서울 강남구 강남대로 100"}],
                                      dr_reference())
        self.assertEqual((state, chosen["place_name"]), ("ok", "하늘결피부과의원"))

    def test_first_query_ok_does_not_retry(self):
        http = good_http()
        report = collect.run_map_check(reference(), name=NAME, env=KEYS, http=http, only=("naver",))
        self.assertEqual(report["platforms"]["naver"]["state"], "ok")
        self.assertEqual(report["platforms"]["naver"]["query"], NAME)
        self.assertEqual(http.platforms_called(), ["naver"])

    def test_naver_retries_too(self):
        def naver(query):
            if query == "서울 강남구 하늘결피부과":
                return 200, naver_body([naver_item("하늘결피부과의원", "서울특별시 강남구 강남대로 100",
                                                   jibun="서울특별시 강남구 역삼동 825", phone="02-555-1234")])
            return 200, naver_body([])
        http = QueryHttp(naver=naver)
        report, _ = self.run_check(http, only=("naver",))
        self.assertEqual(report["platforms"]["naver"]["state"], "ok")
        self.assertEqual(report["platforms"]["naver"]["query"], "하늘결피부과")
        self.assertEqual(len(http.queries("naver")), 2)

    def test_google_not_found_does_not_retry(self):
        http = QueryHttp(google=lambda q: (200, google_body([])))
        report, gate = self.run_check(http, only=("google",))
        self.assertEqual(report["platforms"]["google"]["state"], "not_found")
        self.assertEqual(http.queries("google"), ["서울 강남구 하늘결피부과 강남본점"])
        self.assertEqual(gate.spent, [collect.GOOGLE_COST_USD])

    def test_all_retries_empty_is_not_found_and_capped(self):
        ref = dict(dr_reference(), names=["가나 강남점", "다라 강남점", "마바 강남점"])
        http = QueryHttp(kakao=lambda q: (200, kakao_body([])))
        report, _ = self.run_check(http, ref=ref, name="가나 강남점", only=("kakao",))
        kakao = report["platforms"]["kakao"]
        self.assertEqual(kakao["state"], "not_found")
        sent = http.queries("kakao")
        self.assertEqual(len(sent), 1 + collect.MAX_RETRY_QUERIES)
        self.assertEqual(collect.MAX_RETRY_QUERIES, 4)
        self.assertEqual(len(set(sent)), len(sent))
        self.assertEqual(kakao["queries"], ["가나 강남점", "가나", "다라", "마바", "가나 의원"])
        self.assertEqual(kakao["query"], "가나 의원")
        self.assertFalse(report["findings"])

    def test_retry_error_keeps_not_found_and_stops(self):
        def kakao(query):
            if query == "서울 강남구 하늘결피부과 강남본점":
                return 200, kakao_body([])
            return 401, {}
        http = QueryHttp(kakao=kakao)
        report, _ = self.run_check(http, only=("kakao",))
        self.assertEqual(report["platforms"]["kakao"]["state"], "not_found")
        self.assertEqual(len(http.queries("kakao")), 2)  # 첫 검색 + 실패한 대체 검색 1회, 더 시도 안 함
        self.assertNotIn("error", report["platforms"]["kakao"])

    def test_retry_unexpected_exception_keeps_not_found(self):
        calls = []

        def fake_search(platform, name, region, **kw):
            calls.append(name)
            if len(calls) == 1:
                return []
            raise ValueError("boom")
        with mock.patch.object(platforms, "search", side_effect=fake_search):
            report, _ = self.run_check(FakeHttp(), only=("kakao",))
        self.assertEqual(report["platforms"]["kakao"]["state"], "not_found")
        self.assertEqual(calls, [DR_NAME, "하늘결피부과"])

    def test_name_with_legal_suffix_gets_no_extra_suffix_query(self):
        self.assertEqual(collect.retry_queries(reference(), NAME), [])
        ref = dict(reference(), names=["튼튼피부과의원 역삼점"])
        self.assertEqual(collect.retry_queries(ref, "튼튼피부과의원 역삼점"), ["튼튼피부과의원"])
        self.assertEqual(collect.retry_queries(dr_reference(), DR_NAME), ["하늘결피부과", "하늘결피부과 의원"])


class CarryForwardTest(unittest.TestCase):
    """작업 F(F3): 이번에 확인하지 못한 플랫폼은 직전 보고서의 마지막 확인 결과를 이어받는다."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.brand_dir = str(Path(self.tmp.name) / "c_tt12ab34")
        os.makedirs(self.brand_dir)

    def check(self, http, when, **kw):
        report = collect.run_map_check(reference(), name=NAME, env=KEYS, http=http, google_gate=Gate().gate,
                                       on_google_spend=lambda c: None, now=when, **kw)
        path = collect.finalize_report(self.brand_dir, report, now=when)
        return report, path

    def files(self):
        d = Path(self.brand_dir) / "map_audit"
        return sorted(d.glob("map_audit_*.json")) if d.exists() else []

    NOV = datetime(2026, 11, 2, 1, 0, tzinfo=timezone.utc)
    DEC = datetime(2026, 12, 2, 1, 0, tzinfo=timezone.utc)
    JAN = datetime(2027, 1, 2, 1, 0, tzinfo=timezone.utc)

    def wrong_kakao_http(self):
        http = good_http()
        http.responses["kakao"] = [(200, kakao_body([kakao_doc(NAME, "서울 강남구 테헤란로 123", phone="02-123-9999")]))]
        return http

    def test_all_failed_month_keeps_last_checked_results(self):
        nov, _ = self.check(self.wrong_kakao_http(), self.NOV)
        down = [(500, {}), (500, {})]
        report, path = self.check(FakeHttp(naver=list(down), kakao=list(down), google=list(down)), self.DEC)
        self.assertIsNotNone(path)
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        self.assertEqual(data, report)
        for p in platforms.PLATFORMS:
            block = data["platforms"][p]
            self.assertEqual(block["state"], "ok", p)
            self.assertTrue(block["carried"])
            self.assertEqual(block["carried_checked_at"], nov["checked_at"])
            self.assertEqual(block["last_attempt_state"], "error")
        kakao = [f for f in data["findings"] if f["platform"] == "kakao" and f["field"] == "phone"]
        self.assertEqual([(f["verdict"], f["kind"]) for f in kakao], [("wrong", "phone_wrong")])
        self.assertTrue(collect.checked_any(data))
        self.assertFalse(collect.checked_now(data))

        # 연쇄: 다음 달도 실패하면 원래 확인 시각을 유지한 채 다시 이어받는다
        report, path = self.check(FakeHttp(naver=list(down), kakao=list(down), google=list(down)), self.JAN)
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        self.assertEqual(data["platforms"]["kakao"]["carried_checked_at"], nov["checked_at"])
        self.assertEqual(len([f for f in data["findings"] if f["platform"] == "kakao"]),
                         len([f for f in nov["findings"] if f["platform"] == "kakao"]))

    def test_partial_failure_carries_only_failed_platform(self):
        nov, _ = self.check(self.wrong_kakao_http(), self.NOV)
        http = good_http()
        http.responses["kakao"] = [(500, {}), (500, {})]
        report, path = self.check(http, self.DEC)
        self.assertNotIn("carried", report["platforms"]["naver"])
        self.assertNotIn("carried", report["platforms"]["google"])
        self.assertTrue(report["platforms"]["kakao"]["carried"])
        self.assertTrue(collect.checked_now(report))
        # 이번에 확인한 플랫폼의 findings 는 이번 것, 이어받은 플랫폼은 지난 것 — 중복 없음
        for p in platforms.PLATFORMS:
            mine = [f["finding_key"] for f in report["findings"] if f["platform"] == p]
            self.assertEqual(len(mine), len(set(mine)), p)
        self.assertEqual([f["finding_key"] for f in report["findings"] if f["platform"] == "kakao"],
                         [f["finding_key"] for f in nov["findings"] if f["platform"] == "kakao"])

    def test_states_other_than_ok_are_carried_too_and_failed_states_are_not(self):
        http = good_http()
        http.responses["kakao"] = [(200, kakao_body([]))]  # not_found
        http.responses["google"] = [(500, {}), (500, {})]  # error — 지난 확인 결과 없음
        self.check(http, self.NOV)
        down = [(500, {}), (500, {})]
        report, _ = self.check(FakeHttp(naver=list(down), kakao=list(down), google=list(down)), self.DEC)
        self.assertEqual(report["platforms"]["kakao"]["state"], "not_found")
        self.assertTrue(report["platforms"]["kakao"]["carried"])
        self.assertEqual(report["platforms"]["google"]["state"], "error")  # 확인된 적이 없으면 실패 그대로
        self.assertNotIn("carried", report["platforms"]["google"])

    def test_never_checked_writes_nothing(self):
        down = [(500, {}), (500, {})]
        report, path = self.check(FakeHttp(naver=list(down), kakao=list(down), google=list(down)), self.NOV)
        self.assertIsNone(path)
        self.assertEqual(self.files(), [])
        self.assertFalse(collect.checked_any(report))

    def test_old_report_without_new_fields_is_read(self):
        old = collect.run_map_check(reference(), name=NAME, env=KEYS, http=self.wrong_kakao_http(),
                                    google_gate=Gate().gate, on_google_spend=lambda c: None, now=self.NOV)
        collect.write_report(self.brand_dir, old, now=self.NOV)
        (Path(self.brand_dir) / "map_audit" / "map_audit_garbage.json").write_text("{", encoding="utf-8")
        down = [(500, {}), (500, {})]
        report, _ = self.check(FakeHttp(naver=list(down), kakao=list(down), google=list(down)), self.DEC)
        self.assertTrue(report["platforms"]["kakao"]["carried"])
        self.assertEqual(report["platforms"]["kakao"]["carried_checked_at"], old["checked_at"])


class ArtifactAndCliTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.brand_dir = Path(self.tmp.name) / "c_tt12ab34"
        self.brand_dir.mkdir()
        self.cfg = self.brand_dir / "brand_config.json"
        self.cfg.write_text(json.dumps({"brand_slug": "c_tt12ab34", "brand_name": NAME}, ensure_ascii=False),
                            encoding="utf-8")
        self.ref_path = Path(self.tmp.name) / "ref.json"
        self.ref_path.write_text(json.dumps({"display_name": NAME, "operator_facts": {
            "phone": ["02-123-4567"], "address": ["서울 강남구 테헤란로 123"]}}, ensure_ascii=False), encoding="utf-8")

    def test_write_report_name_and_atomic(self):
        report = collect.run_map_check(reference(), name=NAME, env={}, http=FakeHttp())
        path = collect.write_report(str(self.brand_dir), report)
        self.assertRegex(os.path.basename(path), r"^map_audit_\d{8}T\d{6}\.\d{6}Z\.json$")
        self.assertEqual(os.path.dirname(path), str(self.brand_dir / "map_audit"))
        self.assertEqual(json.loads(Path(path).read_text(encoding="utf-8")), report)
        self.assertEqual([n for n in os.listdir(self.brand_dir / "map_audit") if n.startswith(".")], [])

    def cli(self, *args, env=None):
        out = io.StringIO()
        with mock.patch.dict(os.environ, env or {}, clear=True), redirect_stdout(out), \
                mock.patch.object(collect, "_ops_db", side_effect=AssertionError("no db")):
            code = collect.main(["--brand", str(self.cfg), *args])
        return code, out.getvalue()

    def test_cli_dry_run_calls_nothing_writes_nothing(self):
        http = FakeHttp()
        with mock.patch.object(platforms, "default_http", http):
            code, out = self.cli("--reference", str(self.ref_path), "--dry-run", env=KEYS)
        self.assertEqual(code, 0)
        self.assertEqual(http.calls, [])
        self.assertFalse((self.brand_dir / "map_audit").exists())
        self.assertIn("naver", out)
        for secret in SECRETS:
            self.assertNotIn(secret, out)

    def test_cli_with_reference_file_skips_google_and_writes_report(self):
        http = good_http()
        with mock.patch.object(platforms, "default_http", http):
            code, out = self.cli("--reference", str(self.ref_path), env=KEYS)
        self.assertEqual(code, 0)
        self.assertNotIn("google", http.platforms_called())
        files = list((self.brand_dir / "map_audit").glob("map_audit_*.json"))
        self.assertEqual(len(files), 1)
        data = json.loads(files[0].read_text(encoding="utf-8"))
        self.assertEqual(data["platforms"]["google"]["state"], "budget")
        self.assertEqual(data["platforms"]["naver"]["state"], "ok")
        text = files[0].read_text(encoding="utf-8") + out
        for secret in SECRETS:
            self.assertNotIn(secret, text)

    def test_cli_bad_config(self):
        self.cfg.write_text("{", encoding="utf-8")
        code, _ = self.cli("--reference", str(self.ref_path))
        self.assertEqual(code, 2)


if __name__ == "__main__":
    unittest.main()
