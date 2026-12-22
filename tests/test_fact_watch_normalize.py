"""AI 오답 감시 — 정규화·파서 회귀 시험(순수 함수, 네트워크 없음).

오탐을 내지 않는 것이 핵심이다. 해석이 애매한 표기는 추측하지 않고 None/unparsed 로 떨어져야 한다.
"""
from __future__ import annotations

import unittest

from fact_watch import normalize as n


class PhoneTest(unittest.TestCase):
    SAME = [
        "02-123-4567", "+82 2 123 4567", "02.123.4567", "02 123 4567", "(02) 123-4567", "021234567",
        "+82-2-123-4567", "+82 (0)2 123 4567", "☎ 02-123-4567", "Tel. 02)123-4567", "02-123-4567번",
    ]

    def test_same_number_in_many_spellings(self):
        for text in self.SAME:
            with self.subTest(text=text):
                self.assertEqual(n.normalize_phone(text), "021234567")

    def test_other_formats(self):
        cases = {
            "031-123-4567": "0311234567",
            "031-1234-5678": "03112345678",
            "010-1234-5678": "01012345678",
            "+82 10 1234 5678": "01012345678",
            "1588-1234": "15881234",
            "1644 1234": "16441234",
            "1899-0000": "18990000",
            "070-1234-5678": "07012345678",
            "0505-123-4567": "05051234567",
            "080-123-4567": "0801234567",
            "대표번호 1588-1234": "15881234",
            "0507-1234-5678": "050712345678",
            "전화: 02)123-4567": "021234567",
            "T. 02-1234-5678": "0212345678",
            "☎031.123.4567": "0311234567",
        }
        for text, want in cases.items():
            with self.subTest(text=text):
                self.assertEqual(n.normalize_phone(text), want)

    def test_not_phones(self):
        for text in ["123-4567", "2024-10-01", "10:00~19:00", "사업자 123-45-67890", "", "전화 없음", "02-12-34"]:
            with self.subTest(text=text):
                self.assertIsNone(n.normalize_phone(text))

    def test_two_numbers_is_ambiguous_for_a_claim(self):
        self.assertIsNone(n.normalize_phone("02-123-4567 / 1588-1234"))
        self.assertEqual(n.extract_phones("대표 1588-1234, 예약 02-123-4567"), ["15881234", "021234567"])


class AddressTest(unittest.TestCase):
    def test_full_road_address(self):
        a = n.parse_address("서울특별시 강남구 테헤란로 123, 5층 501호 (역삼동, 강남빌딩)")
        self.assertEqual(a["sido"], "서울")
        self.assertEqual(a["sigungu"], "강남구")
        self.assertEqual(a["road"], "테헤란로")
        self.assertEqual(a["building_no"], "123")
        self.assertEqual(a["floor"], "5")
        self.assertEqual(a["unit"], "501")
        self.assertEqual(a["dong"], "역삼동")
        self.assertIsNone(a["jibun"])

    def test_sido_spellings(self):
        for text in ["서울 강남구 테헤란로 123", "서울시 강남구 테헤란로 123", "서울특별시강남구 테헤란로123"]:
            with self.subTest(text=text):
                a = n.parse_address(text)
                self.assertEqual((a["sido"], a["sigungu"], a["road"], a["building_no"]), ("서울", "강남구", "테헤란로", "123"))
        self.assertEqual(n.parse_address("경기도 성남시 분당구 판교역로 235")["sigungu"], "성남시 분당구")
        self.assertEqual(n.parse_address("경기 성남시 분당구 판교역로 235")["sido"], "경기")
        self.assertEqual(n.parse_address("강원특별자치도 춘천시 중앙로 1")["sido"], "강원")
        self.assertEqual(n.parse_address("전북특별자치도 전주시 완산구 팔달로 10")["sido"], "전북")

    def test_numbered_roads(self):
        a = n.parse_address("서울 강남구 강남대로94길 15 3층")
        self.assertEqual((a["road"], a["building_no"], a["floor"]), ("강남대로94길", "15", "3"))
        b = n.parse_address("서울 강남구 강남대로 94길 15")
        self.assertEqual((b["road"], b["building_no"]), ("강남대로94길", "15"))
        c = n.parse_address("부산 해운대구 해운대로123번길 5-1")
        self.assertEqual((c["road"], c["building_no"]), ("해운대로123번길", "5-1"))
        d = n.parse_address("서울 마포구 양화로45 2층")
        self.assertEqual((d["road"], d["building_no"]), ("양화로", "45"))

    def test_floor_variants(self):
        self.assertEqual(n.parse_address("서울 강남구 테헤란로 123 지하1층")["floor"], "B1")
        self.assertEqual(n.parse_address("서울 강남구 테헤란로 123 B1")["floor"], "B1")
        self.assertEqual(n.parse_address("서울 강남구 테헤란로 123 5F")["floor"], "5")
        self.assertIsNone(n.parse_address("서울 마포구 양화로 45 (2호선 홍대입구역)")["unit"])

    def test_jibun_only(self):
        a = n.parse_address("서울 강남구 역삼동 123-45")
        self.assertIsNone(a["road"])
        self.assertEqual((a["dong"], a["jibun"]), ("역삼동", "123-45"))
        b = n.parse_address("서울 강남구 역삼1동 123-45번지")
        self.assertEqual((b["dong"], b["jibun"]), ("역삼동", "123-45"))

    def test_region_only_and_garbage(self):
        a = n.parse_address("서울 강남구")
        self.assertEqual((a["sido"], a["sigungu"], a["road"]), ("서울", "강남구", None))
        self.assertIsNone(n.parse_address("주차 가능"))
        self.assertIsNone(n.parse_address(""))
        self.assertIsNone(n.parse_address("강남역 3번 출구 도보 5분"))

    def test_more_real_world_addresses(self):
        cases = {
            "세종특별자치시 한누리대로 2130 3층": ("세종", None, "한누리대로", "2130", "3"),
            "경기도 용인시 수지구 포은대로 435, 2층": ("경기", "용인시 수지구", "포은대로", "435", "2"),
            "주소: 서울 강남구 테헤란로 123": ("서울", "강남구", "테헤란로", "123", None),
            "제주특별자치도 제주시 중앙로 100": ("제주", "제주시", "중앙로", "100", None),
            "인천 연수구 송도과학로 32 송도테크노파크 IT센터 B동 1층 101호": ("인천", "연수구", "송도과학로", "32", "1"),
            "대구 수성구 달구벌대로 2450 수성빌딩 7층": ("대구", "수성구", "달구벌대로", "2450", "7"),
            "서울특별시 강남구 압구정로 340, 3층(신사동)": ("서울", "강남구", "압구정로", "340", "3"),
            "서울 강남구 도산대로 45길 12, 1층": ("서울", "강남구", "도산대로45길", "12", "1"),
        }
        for text, want in cases.items():
            with self.subTest(text=text):
                a = n.parse_address(text)
                self.assertEqual((a["sido"], a["sigungu"], a["road"], a["building_no"], a["floor"]), want)
        a = n.parse_address("서울 중구 을지로3가 123-4")
        self.assertEqual((a["road"], a["dong"], a["jibun"]), (None, "을지로3가", "123-4"))
        self.assertEqual(n.parse_address("서울특별시 강남구 압구정로 340, 3층(신사동)")["dong"], "신사동")

    def test_phone_in_address_line_is_ignored(self):
        a = n.parse_address("서울 강남구 테헤란로 123, 5층 / 02-123-4567")
        self.assertEqual((a["road"], a["building_no"], a["floor"]), ("테헤란로", "123", "5"))


class HoursTest(unittest.TestCase):
    WEEK = ["mon", "tue", "wed", "thu", "fri"]

    def parse(self, *lines, default_days=n.WEEKDAYS):
        state, value = n.parse_hours(list(lines), default_days=default_days)
        return state, value

    def day(self, open_, close):
        return {"open": open_, "close": close}

    def test_brief_examples(self):
        state, v = self.parse("평일 10:00~19:00")
        self.assertEqual(state, "ok")
        for d in self.WEEK:
            self.assertEqual(v[d], self.day("10:00", "19:00"))
        self.assertNotIn("sat", v)  # 언급 없는 요일은 모름(키 없음). None 은 '쉰다'.

        state, v = self.parse("월-금 오전 10시~오후 7시")
        self.assertEqual(state, "ok")
        self.assertEqual(v["wed"], self.day("10:00", "19:00"))

        state, v = self.parse("월·수·금 10:00-20:00(야간진료)")
        self.assertEqual(state, "ok")
        self.assertEqual({k for k in v if k != "lunch"}, {"mon", "wed", "fri"})
        self.assertEqual(v["fri"], self.day("10:00", "20:00"))

        state, v = self.parse("토 10시~15시")
        self.assertEqual(v["sat"], self.day("10:00", "15:00"))

        state, v = self.parse("일요일, 공휴일 휴진")
        self.assertEqual(state, "ok")
        self.assertIsNone(v["sun"])
        self.assertIsNone(v["holiday"])

        state, v = self.parse("평일 10:00~19:00", "점심시간 13:00~14:00")
        self.assertEqual(v["lunch"], {"start": "13:00", "end": "14:00"})

        state, v = self.parse("평일 10:00~19:00", "매주 목요일 휴진")
        self.assertIsNone(v["thu"])
        self.assertEqual(v["wed"], self.day("10:00", "19:00"))

        state, v = self.parse("평일 10:00~19:00", "화/목 야간 21시까지")
        self.assertEqual(v["tue"], self.day("10:00", "21:00"))
        self.assertEqual(v["thu"], self.day("10:00", "21:00"))
        self.assertEqual(v["mon"], self.day("10:00", "19:00"))

        state, v = self.parse("연중무휴")
        self.assertEqual(state, "ok")
        for d in self.WEEK + ["sat", "sun", "holiday"]:
            self.assertEqual(v[d], self.day(None, None))

        state, v = self.parse("09:30 ~ 18:30 (토 14:00)")
        self.assertEqual(state, "ok")
        self.assertEqual(v["mon"], self.day("09:30", "18:30"))
        # 재검증 수정: 방향 낱말 없는 홑 시각('토 14:00')은 여는지 닫는지 정하지 않는다 → 토요일은 '모름'.
        # 예전에는 '요일 바로 뒤 홑 시각 = 마치는 시각'으로 읽어 close 14:00 을 기대했다.
        self.assertNotIn("sat", v)

    def test_more_real_world_spellings(self):
        cases = [
            ("월~금 09:00 ~ 18:00", "thu", ("09:00", "18:00")),
            ("월요일~금요일 : 오전 9시 ~ 오후 6시", "mon", ("09:00", "18:00")),
            ("월요일부터 금요일까지 9시 30분~18시 30분", "tue", ("09:30", "18:30")),
            ("평일 AM 10:00 ~ PM 7:00", "fri", ("10:00", "19:00")),
            ("평일 10:00 AM - 7:00 PM", "fri", ("10:00", "19:00")),
            ("주중 10시-19시", "mon", ("10:00", "19:00")),
            ("월,화,수,금 09:00-18:00", "tue", ("09:00", "18:00")),
            ("월수금 10:00~20:00", "wed", ("10:00", "20:00")),
            ("화목 10:00~21:00", "thu", ("10:00", "21:00")),
            ("토요일 09:00~13:00 (점심시간 없음)", "sat", ("09:00", "13:00")),
            ("토요일은 10시부터 15시까지", "sat", ("10:00", "15:00")),
            ("토 10시~3시", "sat", ("10:00", "15:00")),
            ("평일 10시 반 ~ 7시", "mon", ("10:30", "19:00")),
            ("매일 10:00~22:00", "sun", ("10:00", "22:00")),
            ("월~토 09:00~18:00", "sat", ("09:00", "18:00")),
            ("평일 10:00~19:00 / 토요일 10:00~15:00", "sat", ("10:00", "15:00")),
            ("진료시간 : 평일 10:00 ~ 19:00", "wed", ("10:00", "19:00")),
            ("평일 오전 9시 30분 ~ 오후 6시 30분", "wed", ("09:30", "18:30")),
            ("평일 10:00～19:00", "wed", ("10:00", "19:00")),
            ("월 ~ 금 10:00 – 19:00", "wed", ("10:00", "19:00")),
            ("공휴일 10:00~14:00", "holiday", ("10:00", "14:00")),
            ("수요일 야간진료 ~20:30", "wed", (None, "20:30")),
            ("일요일 진료", "sun", (None, None)),
            ("평일 10:00~19:00 (접수마감 18:30)", "mon", ("10:00", "19:00")),
            ("평일 10:00~19:00, 18:30 접수마감", "mon", ("10:00", "19:00")),
            ("평일 오전 10시 - 오후 7시 / 점심 1시~2시", "mon", ("10:00", "19:00")),
            ("월~금 10:00~19:00 (수 10:00~21:00)", "wed", ("10:00", "21:00")),
            ("토,일 10:00~16:00", "sun", ("10:00", "16:00")),
            ("주말 10:00~16:00", "sat", ("10:00", "16:00")),
            ("월/화/목/금 09:00~18:00", "fri", ("09:00", "18:00")),
            ("토요일 오전 진료", "sat", (None, None)),
            ("평일 12시~21시", "mon", ("12:00", "21:00")),
            ("평일 정오~21시", "mon", ("12:00", "21:00")),
        ]
        for text, day, (open_, close) in cases:
            with self.subTest(text=text):
                state, v = self.parse(text)
                self.assertEqual(state, "ok", v)
                self.assertEqual(v.get(day), self.day(open_, close))

    def test_lunch_variants(self):
        for text in ["점심시간 13:00~14:00", "점심 13시~14시", "점심시간 1시~2시", "휴게시간 13:00-14:00", "Lunch 13:00~14:00"]:
            with self.subTest(text=text):
                state, v = self.parse("평일 10:00~19:00", text)
                self.assertEqual(state, "ok")
                self.assertEqual(v["lunch"], {"start": "13:00", "end": "14:00"})
                self.assertEqual(v["mon"], self.day("10:00", "19:00"))

    def test_closed_variants(self):
        cases = [
            ("일요일·공휴일 휴진", {"sun", "holiday"}),
            ("일/공휴일 휴무", {"sun", "holiday"}),
            ("휴진: 일요일, 공휴일", {"sun", "holiday"}),
            ("휴진일 : 일요일", {"sun"}),
            ("일요일 및 공휴일은 휴진입니다", {"sun", "holiday"}),
            ("토,일휴진", {"sat", "sun"}),
            ("매주 일요일 휴무", {"sun"}),
            ("일요일 정기휴무", {"sun"}),
            ("주말 및 공휴일 휴진", {"sat", "sun", "holiday"}),
            ("일요일 쉼", {"sun"}),
        ]
        for text, closed in cases:
            with self.subTest(text=text):
                state, v = self.parse(text)
                self.assertEqual(state, "ok", v)
                self.assertEqual({d for d, x in v.items() if d != "lunch" and x is None}, closed)

    def test_specific_day_overrides_group(self):
        state, v = self.parse("평일 10:00~19:00", "토요일 10:00~15:00", "일요일·공휴일 휴진", "목요일 휴진")
        self.assertEqual(state, "ok")
        self.assertIsNone(v["thu"])
        self.assertEqual(v["sat"], self.day("10:00", "15:00"))
        self.assertEqual(n.closed_days_from_hours(v), ["thu", "sun", "holiday"])

    def test_uncertain_days_are_dropped_not_guessed(self):
        # 격주·매월 n째 주는 그 요일을 모름으로 둔다(쉰다고도 연다고도 하지 않는다).
        state, v = self.parse("평일 10:00~19:00", "토요일 10:00~15:00", "격주 토요일 휴진")
        self.assertEqual(state, "ok")
        self.assertNotIn("sat", v)
        self.assertEqual(v["mon"], self.day("10:00", "19:00"))
        state, v = self.parse("평일 10:00~19:00", "매월 둘째 주 일요일 휴진")
        self.assertNotIn("sun", v)
        # 반나절 휴진은 시각을 알 수 없다.
        state, v = self.parse("평일 10:00~19:00", "목요일 오후 휴진")
        self.assertNotIn("thu", v)
        self.assertEqual(v["wed"], self.day("10:00", "19:00"))
        # 같은 요일에 서로 다른 말 → 모름
        state, v = self.parse("평일 10:00~19:00", "토요일 10:00~15:00", "토요일 휴진")
        self.assertNotIn("sat", v)
        self.assertEqual(v["mon"], self.day("10:00", "19:00"))
        self.assertEqual(self.parse("토요일 10:00~15:00", "토요일 휴진"), ("unparsed", None))

    def test_unparsed(self):
        for lines in (["진료시간은 전화로 문의"], ["예약제로 운영합니다"], ["평일 2시~6시"], ["10시간 진료"],
                      ["매월 첫째 주 휴진"], ["상황에 따라 변동"], ["", " "], []):
            with self.subTest(lines=lines):
                state, v = self.parse(*lines)
                self.assertIn(state, ("unparsed", "missing"))
                self.assertIsNone(v)
        self.assertEqual(self.parse()[0], "missing")
        self.assertEqual(self.parse("진료시간은 전화로 문의")[0], "unparsed")

    def test_leftover_time_makes_it_unparsed(self):
        # 어느 요일에 붙는지 모르는 시각이 남으면 통째로 해석 안 함.
        state, _ = self.parse("평일 10:00~19:00", "19:00 이후 응급 연락", default_days=None)
        self.assertEqual(state, "unparsed")

    def test_claim_without_day_is_unparsed(self):
        state, _ = self.parse("오전 10시에 문을 엽니다", default_days=None)
        self.assertEqual(state, "unparsed")

    def test_not_fooled_by_words_containing_day_chars(self):
        state, v = self.parse("진료 받을 수 있습니다 평일 10:00~19:00")
        self.assertEqual(state, "ok")
        self.assertEqual({k for k in v}, set(self.WEEK))
        state, v = self.parse("목동점 평일 10:00~19:00")
        self.assertEqual({k for k in v}, set(self.WEEK))
        state, v = self.parse("2024년 10월 1일부터 평일 10:00~19:00")
        self.assertEqual({k for k in v}, set(self.WEEK))


class StaffTest(unittest.TestCase):
    def test_parse_staff_lines(self):
        self.assertEqual(n.parse_staff(["홍길동 대표원장(피부과 전문의)"]), [{"name": "홍길동", "title": "대표원장"}])
        self.assertEqual(n.parse_staff(["대표원장 홍길동 (피부과 전문의)"]), [{"name": "홍길동", "title": "대표원장"}])
        self.assertEqual(
            n.parse_staff(["의료진: 홍길동(대표원장), 김영희(원장)"]),
            [{"name": "홍길동", "title": "대표원장"}, {"name": "김영희", "title": "원장"}],
        )
        self.assertEqual(
            n.parse_staff(["홍길동 원장 / 김철수 부원장"]),
            [{"name": "홍길동", "title": "원장"}, {"name": "김철수", "title": "부원장"}],
        )
        self.assertEqual(n.parse_staff(["원장: 홍길동"]), [{"name": "홍길동", "title": "원장"}])
        self.assertEqual(n.parse_staff(["홍길동대표원장"]), [{"name": "홍길동", "title": "대표원장"}])
        self.assertEqual(n.parse_staff(["피부과 전문의 3명"]), [])

    def test_title_compat(self):
        self.assertTrue(n.titles_compatible("원장", "대표원장"))
        self.assertTrue(n.titles_compatible("병원장", "대표원장"))
        self.assertTrue(n.titles_compatible("대표의", "원장"))
        self.assertTrue(n.titles_compatible("전문의", "부원장"))
        self.assertTrue(n.titles_compatible(None, "부원장"))
        self.assertTrue(n.titles_compatible("원장님", "대표원장"))
        self.assertFalse(n.titles_compatible("부원장", "대표원장"))
        self.assertFalse(n.titles_compatible("대표원장", "부원장"))


class PriceTest(unittest.TestCase):
    def test_parse(self):
        p = n.parse_price("보톡스 100유닛 5만원")
        self.assertEqual(p, [{"item": "보톡스", "qty": "100유닛", "min": 50000, "max": 50000}])
        self.assertEqual(n.parse_price("보톡스(100unit) 50,000원")[0]["qty"], "100유닛")
        self.assertEqual(n.parse_price("울쎄라 300샷 99만 원")[0]["min"], 990000)
        self.assertEqual(n.parse_price("리쥬란 1cc 25~30만원")[0], {"item": "리쥬란", "qty": "1cc", "min": 250000, "max": 300000})
        self.assertEqual(n.parse_price("여드름 압출 1회 3만5천원")[0]["min"], 35000)
        self.assertEqual(n.parse_price("슈링크 300샷 : 15만원 (VAT 별도)")[0]["item"], "슈링크")
        self.assertEqual(n.parse_price("가격 문의"), [])


class NameTest(unittest.TestCase):
    def test_place_name(self):
        self.assertEqual(n.split_place_name("○○피부과 강남점"), ("○○피부과", "강남점"))
        self.assertEqual(n.split_place_name("○○피부과(강남점)"), ("○○피부과", "강남점"))
        self.assertEqual(n.split_place_name("○○ 피부과의원"), ("○○피부과의원", None))
        self.assertEqual(n.split_place_name("○○피부과 [강남본점]"), ("○○피부과", "강남본점"))


if __name__ == "__main__":
    unittest.main()
