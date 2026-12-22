"""병원 프로필과 경쟁사 0곳 생성. LLM 은 가짜로 바꾼다(유료 호출 없음)."""
from __future__ import annotations

from common import config_fallback  # noqa: E402  (config.py 없을 때 sample 대체)

config_fallback.install()

import contextlib
import csv
import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))
spec = importlib.util.spec_from_file_location("pipeline_02_clinic", ROOT / "pipeline/02_generate_prompts.py")
generator = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = generator
spec.loader.exec_module(generator)

from promptgen import fewshots, runtime  # noqa: E402
from pipeline.tools import select_clinic_prompts as sel  # noqa: E402


class ClinicProfileTests(unittest.TestCase):
    def test_medical_specialties_use_clinic_profile(self):
        for category in ("내과", "가정의학과", "소아청소년과", "치과", "한의원", "피부과", "정형외과"):
            self.assertEqual(fewshots.infer_prompt_domain({"product_category": category}), "clinic", category)

    def test_explicit_profile_wins_over_vocabulary(self):
        brand = {"prompt_domain": "clinic", "product_category": "다이어트", "product_description": "선크림"}
        self.assertEqual(fewshots.infer_prompt_domain(brand), "clinic")

    def test_other_domains_are_unchanged(self):
        self.assertEqual(fewshots.infer_prompt_domain({"product_category": "스킨케어"}), "beauty")
        self.assertEqual(fewshots.infer_prompt_domain({"product_category": "골프 거리측정기"}), "generic")

    def test_clinic_few_shots_fill_tokens_and_make_no_medical_claim(self):
        brand = {"prompt_domain": "clinic", "brand_name": "예시의원", "product_category": "내과"}
        for key in fewshots.CLINIC_FEW_SHOTS:
            shots = fewshots.get_few_shots(brand, key, ["기본"], competitor="다른의원")
            self.assertTrue(shots, key)
            self.assertNotEqual(shots, ["기본"], key)
            for shot in shots:
                self.assertNotIn("{", shot, key)
                self.assertTrue(shot.rstrip().endswith("?"), f"질문이어야 함: {shot}")
                for banned in ("완치", "100%", "부작용 없", "최고", "보장"):
                    self.assertNotIn(banned, shot, shot)


WORDS = ["감기", "야간", "주차", "검진", "예약", "주말", "설명", "대기", "초진", "동네", "가족", "직장인",
         "수액", "처방", "상담", "후기", "노인", "학생", "퇴근", "점심"]
WORDS2 = ["친절", "깔끔", "조용", "넓은", "가까운", "꼼꼼", "빠른"]
# 지시를 따르는 모델처럼 스타일 신호를 붙인다(선별이 세부 분류와 내용의 정합을 본다).
STYLE_SIGNAL = {"PRC": "비용 안내", "TREND": "요즘", "DEC": "한 곳만"}


def _fake_batch(counter):
    """generate_batch 대역. 02 의 유료 호출은 전부 여기서 나가므로 호출 수의 상한도 함께 잰다."""
    def batch(client, brand, *, category_code, target_count, lang="ko", **kwargs):
        counter[category_code] += 1
        prompts = []
        style = str(kwargs.get("label_for_log", "")).rsplit("/", 1)[-1]
        for _ in range(target_count):
            counter["n"] += 1
            n = counter["n"]
            prompts.append(
                f"{WORDS[n % 20]} {WORDS2[n % 7]} {STYLE_SIGNAL.get(style, '')} {n}번 {category_code} 내과 어디가 좋아요?"
            )
        return {"prompts": prompts, "drops": {}}
    return batch


class NoCompetitorGenerationTests(unittest.TestCase):
    def tearDown(self):
        runtime.GEN_ATTEMPT_REPORT = None  # main 이 남긴 경로로 다른 시험의 call_llm 이 쓰지 않게 한다

    def _brand(self, tmp, **settings):
        brand_dir = Path(tmp) / "c_test0001"
        brand_dir.mkdir()
        cfg = {
            "brand_slug": "c_test0001", "brand_name": "예시의원", "brand_keywords": ["예시의원"],
            "product_category": "내과", "prompt_domain": "clinic", "competitors": [],
            "location_tiers": [{"name": "강남구", "type": "district", "weight": 8}],
            "audit_settings": {"total_prompts": 60, **settings},
        }
        path = brand_dir / "brand_config.json"
        path.write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
        return path

    def _run(self, path, counter=None):
        argv = ["02", "--brand", str(path), "--budget-usd", "1000"]
        env = {k: v for k, v in os.environ.items() if not k.startswith("SUPABASE")}
        env["ANTHROPIC_API_KEY"] = "sk-ant-test"
        env["SUPABASE_URL"] = ""
        env["SUPABASE_SERVICE_ROLE_KEY"] = ""
        out = io.StringIO()
        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(sys, "argv", argv), \
                mock.patch.object(generator, "generate_batch", _fake_batch(counter if counter is not None else Counter())), \
                mock.patch.object(generator, "load_brand_config", lambda p: json.loads(Path(p).read_text(encoding="utf-8"))), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            return generator.main(), out.getvalue()

    def test_refuses_without_opt_in(self):
        with tempfile.TemporaryDirectory() as tmp:
            code, out = self._run(self._brand(tmp))
        self.assertEqual(code, 2, out)
        self.assertIn("경쟁사", out)

    def test_opt_in_generates_pool_without_competitors_and_selects_30(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self._brand(tmp, allow_no_competitors=True)
            code, out = self._run(path)
            self.assertEqual(code, 0, out)
            with (path.parent / "prompts.csv").open(encoding="utf-8", newline="") as handle:
                rows = list(csv.DictReader(handle))
            self.assertEqual(Counter(r["category_code"] for r in rows), Counter({"NEUTRAL": 51, "BRAND_ONLY": 9}))
            self.assertEqual({r["lang"] for r in rows}, {"ko"})
            report = sel.rewrite_brand_prompts(path.parent)
            self.assertEqual(report["clinic_selection"]["backfilled"], {"COMP_ONLY": 4, "H2H": 2})
            self.assertEqual(report["total_prompts"], 30)
            # 02 를 다시 돌려도 캐시 적중이라 재과금·재생성이 없다.
            counter = Counter()
            code, out = self._run(path, counter)
            self.assertEqual(code, 0, out)
            self.assertIn("캐시 적중", out)
            self.assertEqual(sum(counter.values()), 0)

    def test_failed_completeness_leaves_cost_record_for_the_ledger(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self._brand(tmp, allow_no_competitors=True)
            short = lambda client, brand, *, category_code, target_count, lang="ko", **kw: {"prompts": [], "drops": {}}
            with mock.patch.object(sys.modules[__name__], "_fake_batch", lambda counter: short):
                code, out = self._run(path)
            self.assertEqual(code, 1, out)
            record = json.loads((path.parent / "prompt_generation_invocation.json").read_text(encoding="utf-8"))
        self.assertEqual(record["status"], "failed")
        self.assertIn("cost_usd", record)

    def test_missing_key_exit_leaves_no_paid_start_record(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self._brand(tmp, allow_no_competitors=True)
            env = {k: v for k, v in os.environ.items() if k != "ANTHROPIC_API_KEY"}
            with mock.patch.dict(os.environ, env, clear=True), \
                    mock.patch.object(generator, "ANTHROPIC_API_KEY", ""), \
                    mock.patch.object(generator, "load_brand_config", lambda p: json.loads(Path(p).read_text(encoding="utf-8"))), \
                    mock.patch.object(sys, "argv", ["02", "--brand", str(path)]), \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(generator.main(), 2)
            self.assertFalse((path.parent / "prompt_generation_attempt.json").exists())

    def test_first_paid_dispatch_records_the_invocation_before_the_call(self):
        with tempfile.TemporaryDirectory() as tmp:
            attempt = Path(tmp) / "prompt_generation_attempt.json"
            seen = []

            def create(**kwargs):
                seen.append(json.loads(attempt.read_text(encoding="utf-8")))
                raise RuntimeError("boom")

            client = mock.Mock()
            client.messages.create.side_effect = create
            with mock.patch.object(runtime, "GEN_ATTEMPT_REPORT", attempt), \
                    mock.patch.object(runtime, "GEN_INVOCATION_ID", "inv-1"), \
                    mock.patch.object(runtime, "GEN_BUDGET", None), \
                    mock.patch.object(runtime, "GEN_FAILURE_REPORT", None), \
                    mock.patch.object(runtime, "GEN_INVOCATION_REPORT", None), \
                    mock.patch.dict(runtime.GEN_USAGE, {}, clear=True), \
                    contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaises(Exception):
                    runtime.call_llm(client, "질문", max_retries=0, model="claude-sonnet-5")
            self.assertEqual(seen[0]["generation_invocation_id"], "inv-1")

    def test_pool_of_60_with_five_competitors_has_mix_available(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self._brand(tmp)
            cfg = json.loads(path.read_text(encoding="utf-8"))
            cfg["competitors"] = [{"name": f"경쟁의원{i}", "keywords": []} for i in range(5)]
            path.write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
            counter = Counter()
            code, out = self._run(path, counter)
            self.assertEqual(code, 0, out)
            with (path.parent / "prompts.csv").open(encoding="utf-8", newline="") as handle:
                rows = list(csv.DictReader(handle))
        self.assertEqual(Counter(r["category_code"] for r in rows),
                         Counter({"NEUTRAL": 27, "H2H": 12, "COMP_ONLY": 12, "BRAND_ONLY": 9}))
        counter.pop("n")
        self.assertLessEqual(sum(counter.values()), 40, dict(counter))  # 배치 수(재시도 전)


if __name__ == "__main__":
    unittest.main()
