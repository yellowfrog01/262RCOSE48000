"""리팩토링 안전망 — 손댄 결정적 로직의 스모크/회귀 테스트.

신규 의존성 없이 표준 라이브러리 unittest 로 작성. 레포 루트에서 실행:

    python3 -m unittest discover -s tests

LLM 호출이 필요한 경로는 다루지 않는다(결정적 로직만).
"""
from common import config_fallback  # noqa: E402  (config.py 없을 때 sample 대체)

config_fallback.install()

import json
import os
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
# pipeline/ 의 헬퍼(_brandcfg)는 스크립트-디렉터리 임포트 방식이라 경로를 끼워준다.
# tools는 package import(pipeline.tools.*)로만 검증해 top-level sys.path 의존을 막는다.
sys.path.insert(0, str(REPO_ROOT / "pipeline"))


class TestSameHostWwwBug(unittest.TestCase):
    """tech_audit/fetch.py same_host — lstrip('www.') → removeprefix('www.') 회귀."""

    def setUp(self):
        from tech_audit.fetch import same_host
        self.same_host = same_host

    def test_www_insensitive(self):
        self.assertTrue(self.same_host("http://www.example.com/a", "http://example.com/b"))

    def test_identical_host(self):
        self.assertTrue(self.same_host("http://web.example.com/a", "http://web.example.com/b"))

    def test_leading_w_not_eaten(self):
        # 버그 재현 케이스: 'wexample.com'.lstrip('www.') == 'example.com' (앞 w 삭제) →
        # 과거엔 example.com 과 같다고 잘못 True. removeprefix 는 정확히 False.
        self.assertFalse(self.same_host("http://wexample.com", "http://example.com"))

    def test_different_host(self):
        self.assertFalse(self.same_host("http://a.com", "http://b.com"))


class TestBrandCfgLoader(unittest.TestCase):
    """pipeline/_brandcfg.py — 5중 복붙 통합된 brand_config 로더."""

    def test_round_trip(self):
        import _brandcfg
        from unittest import mock
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as f:
            json.dump({"brand_name": "테스트", "competitors": [{"name": "경쟁"}]}, f, ensure_ascii=False)
            path = f.name
        try:
            # 로컬 Supabase env가 있어도 파일 폴백 경로만 검증한다(테스트 격리).
            with mock.patch.object(_brandcfg, "_supabase_settings", return_value=(None, None)):
                data = _brandcfg.load_brand_config(path)
            self.assertEqual(data["brand_name"], "테스트")
            self.assertEqual(data["competitors"][0]["name"], "경쟁")
        finally:
            os.unlink(path)


class TestCommonProc(unittest.TestCase):
    """common/proc.py — intake/process.py · audit_pipeline/run.py 공통 헬퍼."""

    def test_which_claude_returns_str(self):
        from common.proc import which_claude
        self.assertIsInstance(which_claude(), str)
        self.assertTrue(which_claude())

    def test_log_does_not_raise(self):
        from common.proc import log
        log("smoke test log line")  # 예외만 안 나면 OK


class TestMinedIntents(unittest.TestCase):
    """02_generate_prompts.load_mined_intents — 실검색 수요(mined_intents.json) 연결.

    파일 없으면 폴백([]) → 현 동작 불변. 있으면 신호 intent 형태로 로드하되
    브랜드·경쟁사명은 스트립(중립 불변식), member_count 로 수요 정렬.
    """

    def setUp(self):
        import importlib.util
        os.environ.setdefault("ANTHROPIC_API_KEY", "test-smoke")  # config import 안전
        path = REPO_ROOT / "pipeline" / "02_generate_prompts.py"
        spec = importlib.util.spec_from_file_location("gen02_smoke", path)
        self.m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.m)
        self.brand = {"brand_name": "예시병원",
                      "competitors": [{"name": "닥터케이", "keywords": ["닥터케이"]}]}

    def _brand_dir(self, tmp, mined=None):
        bd = Path(tmp)
        (bd / "brand_config.json").write_text(json.dumps(self.brand, ensure_ascii=False), encoding="utf-8")
        if mined is not None:
            (bd / "mined_intents.json").write_text(json.dumps(mined, ensure_ascii=False), encoding="utf-8")
        return bd

    def test_absent_file_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            bd = self._brand_dir(tmp)
            self.assertEqual(self.m.load_mined_intents(bd, self.brand, 16), [])
            # source_prompt_count 도 빈 목록이면 0 → 예약 0(비파괴)
            self.assertEqual(self.m.source_prompt_count({}, "neutral_mined_prompts", [], 94, 0.20), 0)

    def test_loads_demand_ordered_and_strips_brand(self):
        mined = {"category": "케겔 운동기기", "intents": [
            {"canonical": "예시병원 초보 사용법", "example": "예시병원 케겔 기계 초보도 쉽게 써?", "member_count": 40},
            {"canonical": "골반저근 홈트 기기 추천", "example": "집에서 하는 골반저근 운동기 뭐가 좋아?", "member_count": 25},
        ]}
        with tempfile.TemporaryDirectory() as tmp:
            bd = self._brand_dir(tmp, mined)
            got = self.m.load_mined_intents(bd, self.brand, 16)
            self.assertEqual(len(got), 2)
            # 수요 내림차순
            self.assertEqual([g["source_volume"] for g in got], [40, 25])
            # 신호 intent 형태
            for g in got:
                self.assertLessEqual({"intent_key", "label", "snippets", "source_volume",
                                      "subcategory", "intent_source"}, set(g))
                self.assertEqual(g["intent_source"], "MINED")
                self.assertTrue(g["snippets"])
            # 브랜드명 스트립(중립 불변식)
            self.assertNotIn("예시병원", " ".join(got[0]["snippets"]))
            # 배분됨(>0)
            self.assertGreater(self.m.source_prompt_count({}, "neutral_mined_prompts", got, 94, 0.20), 0)


class TestComplaintHint(unittest.TestCase):
    """02_generate_prompts.complaint_hint_block — TRUST/SYM 를 실불만·반론 문장에 접지(#3).

    데이터 없으면 "" → 현 동작 불변. TRUST/SYM 외 코드도 "". 있으면 실제 스니펫을
    가이드로 주입하되 복붙 아님, 스니펫은 로더 단계에서 이미 브랜드 스트립됨.
    """

    def setUp(self):
        import importlib.util
        os.environ.setdefault("ANTHROPIC_API_KEY", "test-smoke")
        path = REPO_ROOT / "pipeline" / "02_generate_prompts.py"
        spec = importlib.util.spec_from_file_location("gen02_complaint", path)
        self.m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.m)
        self.reviews = [
            {"subcategory": "TRUST", "snippets": ["기대하고 샀는데 금방 고장나서 후회했어요"]},
            {"subcategory": "SYM", "snippets": ["앉아있으면 허리가 계속 결려서 불편했어요"]},
        ]
        self.inquiries = [
            {"subcategory": "TRUST", "snippets": ["정품 맞나요? 실패하기 싫어서 걱정돼요"]},
        ]

    def test_non_trust_sym_returns_empty(self):
        for code in ("CAT", "ATTR", "PRC", "USE", "DEC", "TREND"):
            self.assertEqual(self.m.complaint_hint_block(code, self.reviews, self.inquiries), "")

    def test_empty_data_fallback(self):
        self.assertEqual(self.m.complaint_hint_block("TRUST", [], []), "")
        self.assertEqual(self.m.complaint_hint_block("SYM", [], []), "")

    def test_trust_grounds_in_real_objections(self):
        out = self.m.complaint_hint_block("TRUST", self.reviews, self.inquiries)
        self.assertTrue(out)
        self.assertIn("정품 맞나요", out)   # 문의(우려)
        self.assertIn("후회했", out)         # 리뷰(불만)
        self.assertIn("브랜드명 금지", out)

    def test_sym_prefers_sym_tagged_then_falls_back(self):
        out = self.m.complaint_hint_block("SYM", self.reviews, self.inquiries)
        self.assertIn("허리가 계속 결려", out)  # SYM 태깅 우선
        # SYM 태깅이 전혀 없으면 리뷰 실경험으로 폴백(빈문자 아님)
        only_trust = [{"subcategory": "TRUST", "snippets": ["환불이 안 돼서 곤란했어요"]}]
        self.assertIn("환불이 안 돼서", self.m.complaint_hint_block("SYM", only_trust, []))


class TestKeywordDemand(unittest.TestCase):
    """02_generate_prompts.attach_keyword_demand — 키워드 군집에 실검색 수요 접지(#2).

    mined 없거나 매칭 0이면 source_volume 불변(None) → 가중배분이 균등으로 degrade.
    매칭되면 수요값 부여 → 수요 랭킹 배분.
    """

    def setUp(self):
        import importlib.util
        os.environ.setdefault("ANTHROPIC_API_KEY", "test-smoke")
        path = REPO_ROOT / "pipeline" / "02_generate_prompts.py"
        spec = importlib.util.spec_from_file_location("gen02_kwdemand", path)
        self.m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.m)

    def _pool(self):
        return [
            {"intent_key": "추천", "keywords": ["케겔 운동기구 추천", "케겔머신 추천"], "source_volume": None},
            {"intent_key": "가격", "keywords": ["케겔 운동기구 가격", "가성비"], "source_volume": None},
            {"intent_key": "무매칭", "keywords": ["전혀다른카테고리단어"], "source_volume": None},
        ]

    def test_no_mined_keeps_none(self):
        out = self.m.attach_keyword_demand(self._pool(), [])
        self.assertTrue(all(c["source_volume"] is None for c in out))

    def test_no_match_keeps_uniform(self):
        mined = [{"intent_key": "x", "label": "완전 무관한 주제", "snippets": ["완전 무관한 주제"], "source_volume": 9}]
        out = self.m.attach_keyword_demand(self._pool(), mined)
        self.assertTrue(all(c["source_volume"] is None for c in out))

    def test_matches_attach_demand_and_rank(self):
        mined = [
            {"intent_key": "m1", "label": "케겔 운동기구 추천", "snippets": ["케겔 운동기구 추천"], "source_volume": 9},
            {"intent_key": "m2", "label": "케겔 운동기구 가격", "snippets": ["케겔 운동기구 가격"], "source_volume": 4},
        ]
        out = self.m.attach_keyword_demand(self._pool(), mined)
        by = {c["intent_key"]: c["source_volume"] for c in out}
        self.assertEqual(by["추천"], 9)
        self.assertEqual(by["가격"], 4)
        self.assertIsNone(by["무매칭"])  # 미매칭 → None(_coerce_int floor=1)
        # 수요 가중: 추천(9) > 가격(4) > 무매칭(None→1)
        alloc = self.m.allocate_targets_weighted(14, out)
        self.assertGreater(alloc["추천"], alloc["가격"])
        self.assertGreater(alloc["가격"], alloc["무매칭"])

    def test_demand_weight_tempering(self):
        w = self.m.keyword_demand_weight
        self.assertEqual(w(None), 1)   # 미접지 → 균등 폴백
        self.assertEqual(w(0), 1)
        self.assertEqual(w(1), 2)
        self.assertEqual(w(9), 4)      # 1 + isqrt(9)
        self.assertEqual(w(52), 8)     # 1 + isqrt(52)=1+7 (17배→8배로 완화)
        # 랭킹은 보존
        self.assertGreater(w(52), w(9))
        self.assertGreater(w(9), w(1))


class TestPurchaseProximity(unittest.TestCase):
    """02_generate_prompts 구매근접(#4) — value_score→funnel_stage→subcategory 순, 미상 1.0.
    make_row 는 funnel_stage/value_score 를 subcategory 에서 파생해 발행(미사용→사용)."""

    def setUp(self):
        import importlib.util
        os.environ.setdefault("ANTHROPIC_API_KEY", "test-smoke")
        path = REPO_ROOT / "pipeline" / "02_generate_prompts.py"
        spec = importlib.util.spec_from_file_location("gen02_prox", path)
        self.m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.m)

    def test_explicit_value_score_wins(self):
        self.assertAlmostEqual(self.m.purchase_proximity({"value_score": 5}), 1.3)
        self.assertAlmostEqual(self.m.purchase_proximity({"value_score": 1}), 0.7)
        # value_score 가 subcategory 보다 우선
        self.assertAlmostEqual(self.m.purchase_proximity({"value_score": 1, "subcategory": "DEC"}), 0.7)

    def test_funnel_stage_next(self):
        self.assertEqual(self.m.purchase_proximity({"funnel_stage": "PURCHASE"}), 1.4)
        self.assertEqual(self.m.purchase_proximity({"purchase_stage": "EXPLORE"}), 0.8)

    def test_subcategory_derive_and_default(self):
        m = self.m
        self.assertGreater(m.purchase_proximity({"subcategory": "DEC"}),
                           m.purchase_proximity({"subcategory": "CAT"}))
        self.assertEqual(m.purchase_proximity({"subcategory": "UNKNOWN"}), 1.0)  # 미상 → 중립
        self.assertEqual(m.purchase_proximity({}), 1.0)
        # 키워드 군집코드(intent_key)로도 동작
        self.assertGreater(m.purchase_proximity({"intent_key": "BUY"}),
                           m.purchase_proximity({"intent_key": "GEN"}))

    def test_infer_funnel_meta(self):
        self.assertEqual(self.m.infer_funnel_meta("DEC"), ("PURCHASE", "5"))
        self.assertEqual(self.m.infer_funnel_meta("CAT"), ("EXPLORE", "2"))
        self.assertEqual(self.m.infer_funnel_meta("ZZZ"), ("", ""))  # 미상 → 빈칸(비파괴)

    def test_make_row_emits_funnel_meta(self):
        row = self.m.make_row(prompt_id="X", category_code="NEUTRAL", subcategory="DEC",
                              prompt_text="딱 하나만 추천", target_competitor="",
                              intent_id="i", intent_source="TEMPLATE")
        self.assertEqual(row["funnel_stage"], "PURCHASE")
        self.assertEqual(row["value_score"], "5")

    def test_demand_proximity_combines_demand_and_stage(self):
        # 동일 demand 라도 구매근접(DEC)이 EXPLORE(CAT)보다 무겁다
        items = self.m.demand_proximity_items([
            {"intent_key": "a", "subcategory": "DEC", "source_volume": 4},
            {"intent_key": "b", "subcategory": "CAT", "source_volume": 4},
        ])
        w = {i["intent_key"]: i["weight"] for i in items}
        self.assertGreater(w["a"], w["b"])


class TestSwitchLanguage(unittest.TestCase):
    """02 경쟁 전환 언어(#5) — switch_language.json → COMP_ONLY/H2H 접지.
    없으면 [](정적 few-shot 유지). 브랜드·경쟁사명 스트립, 수요순."""

    def setUp(self):
        import importlib.util
        os.environ.setdefault("ANTHROPIC_API_KEY", "test-smoke")
        path = REPO_ROOT / "pipeline" / "02_generate_prompts.py"
        spec = importlib.util.spec_from_file_location("gen02_switch", path)
        self.m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.m)
        self.brand = {"brand_name": "예시병원",
                      "competitors": [{"name": "이지케이", "keywords": ["이지케이"]}]}

    def _dir(self, tmp, data=None):
        bd = Path(tmp)
        (bd / "brand_config.json").write_text(json.dumps(self.brand, ensure_ascii=False), encoding="utf-8")
        if data is not None:
            (bd / "switch_language.json").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        return bd

    def test_absent_returns_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(self.m.load_switch_intents(self._dir(tmp), self.brand, 16), [])

    def test_loads_strips_and_orders(self):
        data = {"intents": [
            {"canonical": "소음 전환", "example": "이지케이 소음 커서 예시병원로 갈아탐", "member_count": 8},
            {"canonical": "가성비 비교", "example": "가성비 때문에 비교함", "member_count": 3},
        ]}
        with tempfile.TemporaryDirectory() as tmp:
            got = self.m.load_switch_intents(self._dir(tmp, data), self.brand, 16)
            self.assertEqual(len(got), 2)
            self.assertEqual([g["source_volume"] for g in got], [8, 3])   # 수요 내림차순
            self.assertTrue(all(g["intent_source"] == "SWITCH" for g in got))
            joined = " ".join(got[0]["snippets"])
            self.assertNotIn("이지케이", joined)     # 경쟁사명 스트립
            self.assertNotIn("예시병원", joined)      # 브랜드명 스트립
            self.assertIn("소음", joined)             # 전환 '이유'는 보존

    def test_hint_gating_and_content(self):
        m = self.m
        intents = [{"intent_key": "s1", "snippets": ["소음 커서 갈아탐"], "source_volume": 8},
                   {"intent_key": "s2", "snippets": ["가성비 때문에 비교"], "source_volume": 3}]
        # 대상 카테고리만 작동
        self.assertEqual(m.switch_hint_block("NEUTRAL", intents), "")
        self.assertEqual(m.switch_hint_block("H2H", []), "")
        h2h = m.switch_hint_block("H2H", intents)
        comp = m.switch_hint_block("COMP_ONLY", intents)
        self.assertIn("소음 커서 갈아탐", h2h)
        self.assertIn("비교 질문", h2h)
        self.assertIn("대안 탐색", comp)


class TestSocialRecency(unittest.TestCase):
    """02 소셜·최신 신호 — social_intents.json → 신선도 가중(장수령 교수 '최신성' 요구).
    없으면 [](폴백). published_at→반감기 감쇠, demand×신선도 순. demand_proximity_items 가 recency 곱."""

    def setUp(self):
        import importlib.util
        os.environ.setdefault("ANTHROPIC_API_KEY", "test-smoke")
        path = REPO_ROOT / "pipeline" / "02_generate_prompts.py"
        spec = importlib.util.spec_from_file_location("gen02_social", path)
        self.m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.m)
        self.brand = {"brand_name": "예시병원",
                      "competitors": [{"name": "이지케이", "keywords": ["이지케이"]}]}

    def test_recency_weight_decay(self):
        rw = self.m.recency_weight
        asof = date(2026, 8, 18)
        self.assertAlmostEqual(rw("2026-08-18", asof), 1.0)          # 오늘 → 1.0
        self.assertAlmostEqual(rw("2026-08-04", asof, 14.0), 0.5, places=3)  # 14일 전 → 반감
        self.assertEqual(rw(None, asof), 1.0)                        # 미상 → 1.0(비파괴)
        self.assertEqual(rw("깨진값", asof), 1.0)

    def test_absent_returns_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            bd = Path(tmp)
            (bd / "brand_config.json").write_text(json.dumps(self.brand, ensure_ascii=False), encoding="utf-8")
            self.assertEqual(self.m.load_social_intents(bd, self.brand, 16), [])

    def test_loads_recency_weighted_and_strips(self):
        data = {"intents": [
            {"canonical": "요즘 뜨는 케겔 운동기구", "member_count": 5, "published_at": "2026-08-04", "platform": "youtube"},
            {"canonical": "이지케이 요즘 인기 케겔기구", "member_count": 5, "published_at": "2026-08-18", "platform": "naver"},
        ]}
        with tempfile.TemporaryDirectory() as tmp:
            bd = Path(tmp)
            (bd / "brand_config.json").write_text(json.dumps(self.brand, ensure_ascii=False), encoding="utf-8")
            (bd / "social_intents.json").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
            got = self.m.load_social_intents(bd, self.brand, 16, asof=date(2026, 8, 18))
            self.assertEqual(len(got), 2)
            self.assertTrue(all(g["intent_source"] == "SOCIAL" for g in got))
            # 동일 수요면 최근(신선도 1.0)이 먼저
            self.assertGreater(got[0]["recency"], got[1]["recency"])
            self.assertAlmostEqual(got[0]["recency"], 1.0)
            # 경쟁사명 스트립(중립 불변식)
            self.assertNotIn("이지케이", " ".join(got[0]["snippets"] + got[1]["snippets"]))

    def test_demand_proximity_uses_recency(self):
        # 동일 demand·subcategory, 신선도만 다르면 최근이 더 무겁다
        items = self.m.demand_proximity_items([
            {"intent_key": "fresh", "subcategory": "TREND", "source_volume": 5, "recency": 1.0},
            {"intent_key": "stale", "subcategory": "TREND", "source_volume": 5, "recency": 0.25},
        ])
        w = {i["intent_key"]: i["weight"] for i in items}
        self.assertGreater(w["fresh"], w["stale"])


class TestSegments(unittest.TestCase):
    """02 세그먼트 분리(B) — neutral_segments 스코핑으로 불필요 세그먼트 미생성(비용 절감).
    industry 컬럼으로 산업별 슬라이싱. 미설정이면 전체(현 동작)."""

    def setUp(self):
        import importlib.util
        os.environ.setdefault("ANTHROPIC_API_KEY", "test-smoke")
        path = REPO_ROOT / "pipeline" / "02_generate_prompts.py"
        spec = importlib.util.spec_from_file_location("gen02_seg", path)
        self.m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.m)
        self.alloc = [("CAT", "c", 52, "a"), ("PRC", "p", 6, "a"), ("DEC", "d", 6, "a")]

    def test_empty_keeps_all(self):
        self.assertEqual(self.m.select_neutral_segments(self.alloc, None), self.alloc)
        self.assertEqual(self.m.select_neutral_segments(self.alloc, []), self.alloc)

    def test_filters_to_selected(self):
        got = self.m.select_neutral_segments(self.alloc, ["PRC", "DEC"])
        self.assertEqual([x[0] for x in got], ["PRC", "DEC"])  # CAT(비관심)은 생성·측정 안 함

    def test_case_insensitive(self):
        self.assertEqual(len(self.m.select_neutral_segments(self.alloc, ["cat"])), 1)

    def test_industry_column_roundtrip(self):
        import csv
        import io
        row = self.m.make_row(prompt_id="X", category_code="NEUTRAL", subcategory="CAT",
                              prompt_text="추천", target_competitor="", intent_id="i", intent_source="TEMPLATE")
        row["industry"] = "케겔 운동기기"
        # 하드코딩 사본 대신 프로덕션 계약을 그대로 사용 — 컬럼이 추가돼도 이 테스트가 계약과 동행.
        fn = list(self.m.PROMPT_OUTPUT_FIELDS)
        self.assertIn("industry", fn)  # [B] 산업 컬럼이 계약에 포함돼 있는지 자체를 검증
        buf = io.StringIO()
        w = csv.DictWriter(buf, fieldnames=fn, quoting=csv.QUOTE_ALL)
        w.writeheader()
        w.writerows([row])  # extrasaction 위반 없이 기록되면 통과
        self.assertIn("케겔 운동기기", buf.getvalue())


class TestRankingChanges(unittest.TestCase):
    """detect_ranking_changes(C) — 랭킹 스냅샷 변화감지. 순위이동·신규·이탈·SoV변동, 안정=무변화."""

    def setUp(self):
        import importlib.util
        path = REPO_ROOT / "pipeline" / "tools" / "detect_ranking_changes.py"
        spec = importlib.util.spec_from_file_location("detect_changes_mod", path)
        self.m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.m)

    def test_no_change_when_stable(self):
        rk = [{"rank": 1, "brand": "A", "share": 30.0}, {"rank": 2, "brand": "B", "share": 20.0}]
        self.assertEqual(self.m.detect_changes(rk, rk), [])

    def test_rank_drop_detected(self):
        # 교수 예시: 1등 → 3등
        prev = [{"rank": 1, "brand": "리스테린", "share": 40.0}, {"rank": 2, "brand": "A", "share": 20.0},
                {"rank": 3, "brand": "B", "share": 10.0}]
        curr = [{"rank": 1, "brand": "A", "share": 35.0}, {"rank": 2, "brand": "B", "share": 25.0},
                {"rank": 3, "brand": "리스테린", "share": 15.0}]
        changes = self.m.detect_changes(prev, curr)
        byb = {c["brand"]: c for c in changes}
        self.assertEqual(byb["리스테린"]["type"], "rank_down")
        self.assertEqual((byb["리스테린"]["prev_rank"], byb["리스테린"]["curr_rank"]), (1, 3))

    def test_new_and_dropped(self):
        prev = [{"rank": 1, "brand": "A", "share": 50.0}, {"rank": 2, "brand": "old", "share": 50.0}]
        curr = [{"rank": 1, "brand": "A", "share": 60.0}, {"rank": 2, "brand": "new", "share": 40.0}]
        types = {c["brand"]: c["type"] for c in self.m.detect_changes(prev, curr)}
        self.assertEqual(types.get("new"), "new")
        self.assertEqual(types.get("old"), "dropped")

    def test_share_shift_same_rank(self):
        prev = [{"rank": 1, "brand": "A", "share": 30.0}]
        curr = [{"rank": 1, "brand": "A", "share": 42.0}]  # +12%p ≥ 임계
        chg = self.m.detect_changes(prev, curr, share_delta=5.0)
        self.assertEqual(chg[0]["type"], "share_shift")
        # 임계 미만이면 무변화
        self.assertEqual(self.m.detect_changes(prev, [{"rank": 1, "brand": "A", "share": 32.0}]), [])

    def test_format_lines(self):
        prev = [{"rank": 1, "brand": "리스테린", "share": 40.0}]
        curr = [{"rank": 3, "brand": "리스테린", "share": 15.0}]
        lines = self.m.format_changes(self.m.detect_changes(prev, curr))
        self.assertTrue(any("1위→3위" in ln for ln in lines))


class TestTrendMomentum(unittest.TestCase):
    """네이버 검색어 추세(데이터랩) → 배분 가중. mine_trends_to_brand + 02 로드 경로.

    핵심 불변식: 추세 파일이 없거나 오래됐으면 동작이 완전히 이전과 같아야 한다(비파괴).
    """

    def setUp(self):
        import importlib.util
        os.environ.setdefault("ANTHROPIC_API_KEY", "test-smoke")  # config import 안전
        path = REPO_ROOT / "pipeline" / "02_generate_prompts.py"
        spec = importlib.util.spec_from_file_location("gen02_trend", path)
        self.m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.m)
        tpath = REPO_ROOT / "pipeline" / "tools" / "mine_trends_to_brand.py"
        tspec = importlib.util.spec_from_file_location("mine_trends_smoke", tpath)
        self.t = importlib.util.module_from_spec(tspec)
        tspec.loader.exec_module(self.t)

    # ── 수집기: 모멘텀 산식 ──────────────────────────────────────────────
    def test_momentum_scale_invariant(self):
        """데이터랩 ratio 는 요청마다 정규화 상수가 다르다. 모멘텀은 그 상수에 불변이어야
        한다 — 아니면 요청 간 비교가 전부 거짓이 된다."""
        series = [10.0] * 12 + [20.0] * 4          # 기준 10 → 최근 20
        a = self.t.momentum_of(series, recent=4, baseline=12)
        b = self.t.momentum_of([v * 3.7 for v in series], recent=4, baseline=12)
        self.assertAlmostEqual(a["momentum"], 2.0, places=3)
        self.assertAlmostEqual(a["momentum"], b["momentum"], places=3)

    def test_momentum_zero_baseline_rejected(self):
        """기준 구간이 0(저볼륨)이면 비율이 발산 → 계산 포기(None). 무한대 가중 방지."""
        self.assertIsNone(self.t.momentum_of([0.0] * 12 + [30.0] * 4, recent=4, baseline=12))

    def test_momentum_needs_enough_periods(self):
        self.assertIsNone(self.t.momentum_of([5.0, 6.0, 7.0], recent=4, baseline=12))

    def test_direction_classify(self):
        self.assertEqual(self.t.classify(1.4), "RISING")
        self.assertEqual(self.t.classify(1.0), "FLAT")
        self.assertEqual(self.t.classify(0.5), "FALLING")

    def test_searchable_filter(self):
        self.assertTrue(self.t.is_searchable("요실금 운동기구"))
        self.assertFalse(self.t.is_searchable("산후 요실금 때문에 고민인데 어떤 기기를 사야 할까요"))
        self.assertFalse(self.t.is_searchable("a"))

    # ── 수집기: 데이터랩 응답 파싱 ───────────────────────────────────────
    def test_parses_datalab_response_shape(self):
        """데이터랩 공식 응답 형태(results[].title / data[].ratio)를 그대로 소비하는지.

        운영 키에 데이터랩 권한이 없어 실호출 검증이 막혀 있다 → 응답 형태를 고정한
        이 테스트가 파싱 경로의 유일한 안전망이다. 권한이 열리면 실호출로 교차확인할 것.
        """
        def fake(keywords, start, end, time_unit):
            shapes = {
                "뜨는말": [10.0] * 12 + [25.0] * 4,     # 상승
                "지는말": [40.0] * 12 + [12.0] * 4,     # 하락
                "저볼륨": [0.0] * 16,                    # 전 구간 0 → dropped
            }
            return [{"title": k, "keywords": [k],
                     "data": [{"period": f"2026-{i:02d}-01", "ratio": v}
                              for i, v in enumerate(shapes[k], start=1)]}
                    for k in keywords if k in shapes]

        self.t._fetch_group = fake
        res = self.t.mine_trends(["뜨는말", "지는말", "저볼륨"], recent=4, baseline=12, workers=1)
        by = {t["keyword"]: t for t in res["trends"]}
        self.assertEqual(by["뜨는말"]["direction"], "RISING")
        self.assertEqual(by["지는말"]["direction"], "FALLING")
        self.assertAlmostEqual(by["뜨는말"]["momentum"], 2.5, places=2)
        self.assertEqual([d["keyword"] for d in res["dropped"]], ["저볼륨"])
        self.assertEqual(res["trends"][0]["keyword"], "뜨는말")   # 모멘텀 내림차순
        self.assertIn("절대 검색량이 아니라", res["caveat"])       # 한계 고지가 산출물에 동행

    # ── 02: 배수 변환 ────────────────────────────────────────────────────
    def test_multiplier_compressed_and_clamped(self):
        self.assertAlmostEqual(self.m.trend_multiplier(1.0), 1.0, places=6)
        self.assertAlmostEqual(self.m.trend_multiplier(2.0), 2.0 ** 0.5, places=6)
        self.assertEqual(self.m.trend_multiplier(100.0), self.m.TREND_MAX_MULTIPLIER)   # 승자독식 방지
        self.assertEqual(self.m.trend_multiplier(0.0001), self.m.TREND_MIN_MULTIPLIER)  # 완전 사멸 방지
        for bad in (None, "", "abc", 0, -3):
            self.assertEqual(self.m.trend_multiplier(bad), 1.0)  # 미상 → 비파괴

    # ── 02: 로드 + 부착 ──────────────────────────────────────────────────
    def _write_trends(self, tmp, asof, trends):
        bd = Path(tmp)
        (bd / "trend_signals.json").write_text(
            json.dumps({"asof": asof, "trends": trends}, ensure_ascii=False), encoding="utf-8")
        return bd

    def test_absent_file_is_noop(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(self.m.load_trend_signals(Path(tmp)), {})

    def test_stale_file_ignored(self):
        """45일 넘은 추세로 '최신 수요'를 주장하지 않는다 — 조용히 쓰는 게 더 나쁜 거짓."""
        with tempfile.TemporaryDirectory() as tmp:
            bd = self._write_trends(tmp, "2026-01-01", [{"keyword": "요실금 기구", "momentum": 2.0}])
            self.assertEqual(self.m.load_trend_signals(bd, asof=date(2026, 8, 19)), {})
            # 창 안이면 정상 로드
            fresh = self._write_trends(tmp, "2026-08-10", [{"keyword": "요실금 기구", "momentum": 2.0}])
            self.assertTrue(self.m.load_trend_signals(fresh, asof=date(2026, 8, 19)))

    def test_attach_takes_max_hit(self):
        """의도 하나에 여러 키워드가 걸리면 가장 뜨는 쪽이 이긴다(평균은 신호를 희석)."""
        tm = {self.m.normalize_for_match("케겔 운동기구"): 1.5,
              self.m.normalize_for_match("골반저근"): 1.1}
        intents = [{"intent_key": "A", "label": "케겔 운동기구 골반저근 비교", "snippets": []},
                   {"intent_key": "B", "label": "전혀 무관한 말", "snippets": []}]
        self.m.attach_trend_momentum(intents, tm)
        self.assertEqual(intents[0]["trend"], 1.5)
        self.assertNotIn("trend", intents[1])       # 미매칭은 미부착 → 이후 1.0

    def test_weight_multiplies_and_is_nondestructive(self):
        """가중은 demand × proximity × recency × trend. trend 없으면 이전 값과 동일."""
        base = [{"intent_key": "A", "source_volume": 9}]
        before = self.m.demand_proximity_items(base)[0]["weight"]
        rising = [{"intent_key": "A", "source_volume": 9, "trend": 1.5}]
        after = self.m.demand_proximity_items(rising)[0]["weight"]
        self.assertEqual(after, round(before * 1.5))
        # trend 키 자체가 없을 때(기존 데이터) 가중 불변
        self.assertEqual(self.m.demand_proximity_items([{"intent_key": "A", "source_volume": 9}])[0]["weight"],
                         before)


class TestSearchAdVolume(unittest.TestCase):
    """검색광고 키워드도구 → 실검색량 접지 + 스냅샷 차분 추세.

    데이터랩이 신규 등록 불가라 이 경로가 demand/trend 의 1차 소스가 됐다.
    """

    def setUp(self):
        import importlib.util
        os.environ.setdefault("ANTHROPIC_API_KEY", "test-smoke")
        path = REPO_ROOT / "pipeline" / "02_generate_prompts.py"
        spec = importlib.util.spec_from_file_location("gen02_vol", path)
        self.m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.m)
        vpath = REPO_ROOT / "pipeline" / "tools" / "mine_keyword_volume_to_brand.py"
        vspec = importlib.util.spec_from_file_location("mine_vol_smoke", vpath)
        self.v = importlib.util.module_from_spec(vspec)
        vspec.loader.exec_module(self.v)

    # ── 수집기 ───────────────────────────────────────────────────────────
    def test_censored_low_volume(self):
        """'< 10' 은 좌측 절단 — 숫자로 파싱하면 안 되고, 절단 표시가 남아야 한다."""
        self.assertEqual(self.v.parse_count("< 10"), (self.v._CENSORED_POINT, True))
        self.assertEqual(self.v.parse_count("1,350"), (1350, False))
        self.assertEqual(self.v.parse_count(5700), (5700, False))
        self.assertEqual(self.v.parse_count(None), (0, False))

    def test_history_append_dedupes_same_day(self):
        """하루에 두 번 돌려도 이력이 부풀지 않아야 한다(같은 날짜는 덮어쓰기)."""
        with tempfile.TemporaryDirectory() as tmp:
            bd = Path(tmp)
            d = date(2026, 8, 19)
            self.v.update_history(bd, [{"keyword": "케겔운동", "total": 100}], d)
            hist = self.v.update_history(bd, [{"keyword": "케겔운동", "total": 120}], d)
            self.assertEqual(len(hist), 1)
            self.assertEqual(hist[0]["volumes"]["케겔운동"], 120)

    def test_momentum_needs_gap_and_volume(self):
        """추세는 (1) 간격이 충분한 기준 스냅샷과 (2) 유의미한 기준 볼륨이 있을 때만."""
        hist = [{"date": "2026-07-01", "volumes": {"케겔운동": 1000, "저볼륨": 10}},
                {"date": "2026-08-19", "volumes": {"케겔운동": 1500, "저볼륨": 30}}]
        out = self.v.momentum_from_history(hist, date(2026, 8, 19), min_gap_days=21)
        by = {t["keyword"]: t for t in out}
        self.assertAlmostEqual(by["케겔운동"]["momentum"], 1.5, places=3)
        self.assertEqual(by["케겔운동"]["direction"], "RISING")
        self.assertNotIn("저볼륨", by)     # 10→30 은 3배지만 저볼륨 노이즈 → 제외
        # 간격이 모자라면 추세 없음(첫 회차 포함)
        self.assertEqual(self.v.momentum_from_history(hist, date(2026, 7, 10), min_gap_days=21), [])
        self.assertEqual(self.v.momentum_from_history(hist[:1], date(2026, 8, 19)), [])

    # ── 02 접지 ──────────────────────────────────────────────────────────
    def test_volume_is_tempered_not_raw(self):
        """실볼륨을 날것으로 배분에 넣으면 한 군집이 독식한다 → sqrt 압축이 걸려야 한다."""
        with tempfile.TemporaryDirectory() as tmp:
            bd = Path(tmp)
            (bd / "keyword_volumes.json").write_text(json.dumps({
                "asof": date.today().isoformat(),
                "keywords": [{"keyword": "케겔운동기구", "total": 19770},
                             {"keyword": "요실금기구", "total": 100}]
            }, ensure_ascii=False), encoding="utf-8")
            vm = self.m.load_keyword_volumes(bd)
            pool = [{"intent_key": "CAT", "label": "CAT", "keywords": ["케겔운동기구"]},
                    {"intent_key": "SYM", "label": "SYM", "keywords": ["요실금기구"]},
                    {"intent_key": "OBJ", "label": "OBJ", "keywords": ["관련없음"]}]
            self.m.attach_search_volume(pool, vm)
            self.assertEqual(pool[0]["search_volume"], 19770)          # 실측은 보존
            self.assertEqual(pool[0]["source_volume"], 1 + 140)        # 배분은 압축(isqrt)
            self.assertEqual(pool[1]["source_volume"], 1 + 10)
            # 미접지는 중앙값 폴백 — 1 로 두면 96배 격차로 그 군집이 질문을 못 받는다
            self.assertEqual(pool[2]["volume_source"], "median_fallback")
            self.assertNotIn("search_volume", pool[2])                 # 실측이 있는 척은 안 한다
            self.assertEqual(pool[2]["source_volume"], (11 + 141) // 2)  # 짝수 → 두 중앙의 평균
            # 압축 후 배분비는 ~13:1 — 날것이면 198:1 로 군집이 굶는다
            w = {i["intent_key"]: i["weight"] for i in self.m.demand_proximity_items(pool)}
            self.assertLess(w["CAT"] / w["SYM"], 20)

    def test_exact_match_for_keyword_clusters(self):
        """군집은 정확 일치로만 접지 — 부분문자열이면 고볼륨 일반어가 전 군집에 걸린다.

        실측에서 '케겔운동'이 CAT·GEN·ALT·CMP·COM 5개 군집에 동시 매칭돼 모두 같은
        볼륨을 받고 군집 구분력이 사라졌다. 그 회귀를 막는다.
        """
        vm = {self.m.normalize_for_match("케겔운동"): 12240,
              self.m.normalize_for_match("케겔운동기구"): 7050}
        pool = [{"intent_key": "CAT", "keywords": ["케겔운동기구"]},
                {"intent_key": "GEN", "keywords": ["케겔운동을 하는 이유"]}]  # 부분문자열로는 걸림
        self.m.attach_search_volume(pool, vm)
        self.assertEqual(pool[0]["search_volume"], 7050)
        self.assertNotIn("search_volume", pool[1])   # 정확 일치가 아니므로 미접지

    def test_preexisting_source_volume_survives_unmatched_lookup(self):
        """앞 단계(attach_keyword_demand·member_count)가 이미 채운 source_volume은,
        이 함수의 keyword_volumes.json 조회가 못 맞혀도 무관한 중앙값으로 덮이면 안 된다.
        (회귀: 접지 순서상 실측 신호가 다른 데이터 소스의 중앙값에 지워지던 버그)"""
        vm = {self.m.normalize_for_match("케겔운동기구"): 19770}
        pool = [
            {"intent_key": "CAT", "keywords": ["케겔운동기구"]},          # 이 함수가 직접 접지
            {"intent_key": "OBJ", "keywords": ["관련없음"], "source_volume": 77},  # 앞단계 실측값
        ]
        self.m.attach_search_volume(pool, vm)
        self.assertEqual(pool[0]["search_volume"], 19770)
        self.assertEqual(pool[1]["source_volume"], 77)   # 유지 — median_fallback 아님
        self.assertNotIn("volume_source", pool[1])

    def test_absent_and_stale_are_noop(self):
        with tempfile.TemporaryDirectory() as tmp:
            bd = Path(tmp)
            self.assertEqual(self.m.load_keyword_volumes(bd), {})
            (bd / "keyword_volumes.json").write_text(json.dumps({
                "asof": "2026-01-01", "keywords": [{"keyword": "케겔운동", "total": 900}]
            }), encoding="utf-8")
            self.assertEqual(self.m.load_keyword_volumes(bd, asof=date(2026, 8, 19)), {})
class TestBrandNormalize(unittest.TestCase):
    """pipeline/tools/brand_normalize.py — parser canonical brand layer."""

    def setUp(self):
        self.brand = {
            "brand_name": "스파르타코딩클럽",
            "brand_name_en": "Sparta Coding Club",
            "brand_keywords": ["스파르타클럽", "팀스파르타", "스파르타 코딩클럽"],
            "competitors": [
                {"name": "코드잇", "keywords": ["Codeit", "코드잇 스프린트"]},
            ],
        }

    def test_ours_and_competitor_aliases_canonicalize(self):
        from pipeline.tools.brand_normalize import canonicalize_brand_list

        self.assertEqual(
            canonicalize_brand_list(["팀스파르타", "Sparta Coding Club", "코드잇 스프린트"], self.brand),
            ["스파르타코딩클럽", "코드잇"],
        )

    def test_non_brand_feature_terms_are_filtered(self):
        from pipeline.tools.brand_normalize import canonicalize_brand_list

        self.assertEqual(
            canonicalize_brand_list(["AI Learning Assistant", "Guided Projects", "Codecademy"], self.brand),
            ["Codecademy"],
        )

    def test_open_entity_filter_rejects_descriptors_without_dropping_real_brands(self):
        from pipeline.tools.brand_normalize import canonicalize_brand_list

        self.assertEqual(
            canonicalize_brand_list(
                [
                    "프레임",
                    "맞춤 안경",
                    "있습니다.",
                    "3D 얼굴 스캔",
                    "Low Bridge Fit",
                    "Warby Parker",
                    "HOYA",
                    "호야렌즈",
                    "니콘렌즈",
                    "안경렌즈",
                    "맞춤렌즈",
                    "개인 맞춤형 렌즈",
                    "안경점 방문",
                    "난시 축",
                    "블루라이트 차단",
                    "다리 벌어짐",
                    "한국에서 접근성",
                    "도수 정확성",
                    "스타일 살리기",
                    "양안 PD",
                    "작고 안정적인 프레임",
                    "재조정 가능성",
                    "구체적인 비교",
                    "한 줄 팁",
                    "아이닥안경",
                    "One Of One Eyewear",
                ],
                self.brand,
            ),
            ["Warby Parker", "HOYA", "호야렌즈", "니콘렌즈", "아이닥안경", "One Of One Eyewear"],
        )

    def test_configured_brand_is_authoritative_even_when_name_is_generic(self):
        from pipeline.tools.brand_normalize import canonicalize_brand_list

        configured = {
            **self.brand,
            "competitors": [
                *self.brand["competitors"],
                {"name": "프레임", "keywords": ["FRAME"]},
            ],
        }
        self.assertEqual(
            canonicalize_brand_list(["프레임", "FRAME"], configured),
            ["프레임"],
        )


class TestAxisDemandGrounding(unittest.TestCase):
    """(#2 이식) ground_axis_weights_with_demand — 축 weight 실측 접지.

    불변식: 부스트 온리(내리지 않음), 명시 weight 존중, 무데이터 시 axes 불변.
    """

    def setUp(self):
        import importlib.util
        os.environ.setdefault("ANTHROPIC_API_KEY", "test-smoke")
        path = REPO_ROOT / "pipeline" / "02_generate_prompts.py"
        spec = importlib.util.spec_from_file_location("gen02_axis", path)
        self.m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.m)
        self.axes = [
            {"id": "effect", "label": "탈모 효과", "keywords": ["효과", "탈모"], "weight": 2},
            {"id": "safety", "label": "안전성", "keywords": ["부작용", "안전"], "weight": 2},
            {"id": "price", "label": "가격", "keywords": ["가격", "비용"], "weight": 2},
        ]

    def test_no_data_no_change(self):
        got = self.m.ground_axis_weights_with_demand(self.axes, [])
        self.assertEqual(got, {})
        self.assertTrue(all(a["weight"] == 2 for a in self.axes))

    def test_boost_only_top_axis(self):
        # 수요 900(→가중 31) 인 effect 만 상위 1/3(=1축)로 부스트. 하위·미매칭 축은 불변.
        intents = [
            {"label": "탈모 효과 있나요", "snippets": [], "source_volume": 900},
            {"label": "가격 얼마", "snippets": [], "source_volume": 4},
        ]
        got = self.m.ground_axis_weights_with_demand(self.axes, intents)
        self.assertEqual(set(got), {"effect", "price"})
        self.assertGreater(got["effect"], got["price"])
        self.assertEqual(self.axes[0]["weight"], 3)   # 부스트
        self.assertEqual(self.axes[2]["weight"], 2)   # 하위 매칭 — 내리지 않음
        self.assertEqual(self.axes[1]["weight"], 2)   # 미매칭 — 불변

    def test_explicit_weight_respected(self):
        intents = [{"label": "탈모 효과 있나요", "snippets": [], "source_volume": 900}]
        self.m.ground_axis_weights_with_demand(self.axes, intents, explicit_axis_ids={"effect"})
        self.assertEqual(self.axes[0]["weight"], 2)   # 사람이 명시한 축은 건드리지 않는다

    def test_keywords_field_matches(self):
        # keywords.json 군집 형태(label 없이 keywords 만)도 축에 귀속된다.
        intents = [{"intent_key": "SAF", "keywords": ["부작용 후기"], "snippets": [], "source_volume": 100}]
        got = self.m.ground_axis_weights_with_demand(self.axes, intents)
        self.assertIn("safety", got)
        self.assertEqual(self.axes[1]["weight"], 3)


class TestSearchDegradedResponse(unittest.TestCase):
    """웹서치 도구 사용불가 응답 검출 — 03의 노출률 분모/분자 오염 방지 게이트.

    회귀: main×demand-mining 병합 과정에서 정규식(head 400자)과 마커 목록
    (병합 전 main은 전문 스캔)을 합치면서 마커 목록까지 head 400자로 잘려,
    서두 이후에 나오는 검색불가 문구를 놓치게 됐었다.
    """

    def setUp(self):
        import importlib.util
        os.environ.setdefault("ANTHROPIC_API_KEY", "test-smoke")
        path = REPO_ROOT / "pipeline" / "03_run_audit.py"
        spec = importlib.util.spec_from_file_location("run03_degraded", path)
        self.m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.m)

    def test_marker_after_400_chars_still_detected(self):
        preamble = "정상적인 답변처럼 보이는 서두 텍스트입니다. " * 20
        self.assertGreater(len(preamble), 400)
        content = preamble + "검색 기능을 사용할 수 없습니다."
        self.assertTrue(self.m.is_search_degraded_response("claude", content))

    def test_regex_still_scoped_to_head(self):
        # 정규식은 head(400자)만 본다는 demand-mining 쪽 설계는 유지한다 —
        # 이 케이스는 마커 목록에 없는 정규식 전용 패턴이 서두 밖에 있는 경우.
        preamble = "정상적인 답변처럼 보이는 서두 텍스트입니다. " * 20
        content = preamble + "Unable to browse the web right now."
        self.assertFalse(self.m.is_search_degraded_response("openai", content))

    def test_normal_response_not_flagged(self):
        self.assertFalse(self.m.is_search_degraded_response("claude", "정상 응답입니다."))


class TestCountryForPrompt(unittest.TestCase):
    """user_location 국가 유도 — 언어=국가 1:1 가정이 안 맞는 브랜드(예: 한
    시장을 여러 언어로 겨냥)를 위한 --country 고정 오버라이드.

    회귀: example_brand처럼 prompt_id에 접미사가 없는 브랜드는 기존 방식대로면
    (USER_LOCATION 활성 시) 항상 한국(KR)으로 잡혔다 — 미국 브랜드인데
    지역이 한국으로 고정되던 버그.
    """

    def setUp(self):
        import importlib.util
        os.environ.setdefault("ANTHROPIC_API_KEY", "test-smoke")
        path = REPO_ROOT / "pipeline" / "03_run_audit.py"
        spec = importlib.util.spec_from_file_location("run03_country", path)
        self.m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.m)
        self.m.USER_LOCATION_ENABLED = True  # 로컬 config.py 값과 무관하게 이 테스트에서 고정

    def test_no_suffix_defaults_to_korea_without_override(self):
        # 접미사 없는 prompt_id의 레거시 폴백 — 회귀 확인용으로 명시 고정한다.
        self.assertEqual(self.m.country_for_prompt({"prompt_id": "NEUTRAL-001"}), "KR")

    def test_fixed_country_overrides_regardless_of_suffix(self):
        self.assertEqual(
            self.m.country_for_prompt({"prompt_id": "NEUTRAL-001"}, "US"), "US"
        )
        self.assertEqual(
            self.m.country_for_prompt({"prompt_id": "NEUTRAL-001-JA"}, "US"), "US"
        )

    def test_suffix_fallback_still_works_without_override(self):
        self.assertEqual(self.m.country_for_prompt({"prompt_id": "NEUTRAL-001-EN"}), "US")
        self.assertEqual(self.m.country_for_prompt({"prompt_id": "NEUTRAL-001-JA"}), "JP")

    def test_disabled_returns_none_even_with_override(self):
        self.m.USER_LOCATION_ENABLED = False
        self.assertIsNone(
            self.m.country_for_prompt({"prompt_id": "NEUTRAL-001"}, "US")
        )

    def test_spanish_lang_is_now_an_allowed_gate_value(self):
        self.assertIn("es", self.m.LANG_COUNTRY)


if __name__ == "__main__":
    unittest.main(verbosity=2)
