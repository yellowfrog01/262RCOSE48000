"""02 v8 통합 계약 — LLM 목킹으로 main() 전체를 돌려 축 태깅·수량을 검증한다.

call_llm 만 가짜로 바꾸고 셀 플랜 → 배치 생성 → 필터 → 검증 → 발행까지
실제 코드 경로를 그대로 태운다. 검증 대상:
  · 총 100문항, 카테고리별 수량이 셀 플랜과 일치
  · 모든 행에 value_axis 태그가 있고 축 정의에 존재
  · NEUTRAL subcategory 는 스타일 코드로 채워진다
  · prompt_generation_report 에 axis_plan/value_axis_counts 가 실린다
"""

from common import config_fallback  # noqa: E402  (config.py 없을 때 sample 대체)

config_fallback.install()

import csv
import importlib.util
import json
import os
import re
import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "pipeline"))

import _brandcfg  # noqa: E402

spec = importlib.util.spec_from_file_location(
    "pipeline_02_axis_integration", ROOT / "pipeline/02_generate_prompts.py"
)
generator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(generator)

from promptgen import runtime as generation_runtime  # noqa: E402  (call_llm 정의 모듈)

BRAND_NAME = "가나다몰"
COMPETITORS = ["라라공방", "마바산업"]

BRAND_CONFIG = {
    "brand_slug": "axis_test",
    "brand_name": BRAND_NAME,
    "product_category": "홈케어 기기",
    "product_description": "집에서 쓰는 홈케어 기기. 저소음 설계와 인증 획득.",
    "competitors": [{"name": name, "keywords": []} for name in COMPETITORS],
    "value_axes": [
        {"id": "quiet_design", "label": "저소음 설계", "weight": 3,
         "evidence": "제품 설명: 저소음 설계", "keywords": ["소음", "조용"]},
        {"id": "home_fit", "label": "홈핏", "weight": 3},
        {"id": "cert_story", "label": "인증 스토리", "weight": 2},
    ],
    "personas": [{"id": "p1", "desc": "30대 직장인, 시간 부족"}],
}


def category_of(prompt: str) -> str:
    match = re.search(r"이번 배치 유형: ([^\n]+)", prompt)
    label = (match.group(1) if match else "").strip()
    for code, name in generator.CATEGORY_LABELS.items():
        if name == label:
            return code
    return "NEUTRAL"


# 근사중복 필터(bigram Jaccard 0.85)를 통과할 만큼 문장 변주를 키우는 어휘 뱅크.
CONDS = [
    "소음 적고 야간에도 쓸", "부모님 선물로 드릴 만큼 간편한", "원룸에서 자리 안 차지하는",
    "출근 전에 십분만 쓸", "재택근무 틈틈이 돌릴", "여행 갈 때 챙겨갈 휴대용",
    "예산 삼십만원 안쪽으로 살", "층간소음 걱정 없이 저녁에 쓸", "기계치도 바로 쓰는",
    "관리나 세척이 쉬운", "여름에도 부담 없이 쓰는", "일 년 넘게 질리지 않고 쓸",
]
ENDS = ["뭐가 무난해?", "하나 추천해줄래?", "어떤 게 좋아?", "골라줄 수 있어?", "뭐부터 봐야 해?", "뭐가 잘 맞아?"]


def fake_call_llm(_client, prompt, max_retries=2, *, model=""):
    count_match = re.search(r"정확히 (\d+)개 생성", prompt)
    count = int(count_match.group(1)) if count_match else 5
    code = category_of(prompt)
    comp_match = re.search(r"타깃 경쟁사: (\S+)", prompt)
    comp = comp_match.group(1) if comp_match else COMPETITORS[0]

    fake_call_llm.serial += 1
    base = fake_call_llm.serial * 1000
    lines = []
    for i in range(count):
        n = base + i
        cond = CONDS[n % len(CONDS)]
        end = ENDS[n % len(ENDS)]
        if code == "H2H":
            body = f"30대 직장인인데 {cond} 홈케어 기기 {BRAND_NAME}랑 {comp} 중에 {n}번 고민, {end}"
        elif code == "COMP_ONLY":
            body = f"40대인데 {comp} 말고 {cond} 홈케어 기기 {n}번째 찾는 중이야, {end}"
        elif code in ("BRAND_ONLY", "REASSURANCE"):
            body = f"{BRAND_NAME} 처음 사보는 30대인데 {cond} 용도로 {n}개월 기준 진짜 살 만해?"
        else:
            body = f"30대 직장인인데 {cond} 홈케어 기기 {n}번으로 {end}"
        lines.append(body)
    return "\n".join(lines)


fake_call_llm.serial = 0


class TestAxisGenerationIntegration(unittest.TestCase):
    def test_main_produces_axis_tagged_hundred_prompt_set(self):
        with tempfile.TemporaryDirectory() as tmp:
            brand_dir = Path(tmp) / "axis_test"
            brand_dir.mkdir(parents=True)
            config_path = brand_dir / "brand_config.json"
            config_path.write_text(
                json.dumps(BRAND_CONFIG, ensure_ascii=False), encoding="utf-8"
            )

            argv = ["02_generate_prompts.py", "--brand", str(config_path)]
            env = {**os.environ, "ANTHROPIC_API_KEY": "sk-test-fake"}
            with mock.patch.object(generation_runtime, "call_llm", fake_call_llm), \
                 mock.patch.object(generator.sys, "argv", argv), \
                 mock.patch.dict(os.environ, env, clear=False), \
                 mock.patch.object(_brandcfg, "_supabase_settings", return_value=("", "")), \
                 mock.patch.object(generator, "Anthropic") as fake_client:
                fake_client.return_value = object()
                exit_code = generator.main()
            self.assertEqual(exit_code, 0)

            with open(brand_dir / "prompts.csv", encoding="utf-8-sig", newline="") as f:
                rows = list(csv.DictReader(f))
            self.assertEqual(len(rows), 100)

            category_counts = Counter(row["category_code"] for row in rows)
            # 2026-09-02 고정 비율 개편(NEUTRAL 45 / H2H 20 / COMP_ONLY 20 / BRAND_ONLY 15)
            self.assertEqual(category_counts["NEUTRAL"], 45)
            self.assertEqual(category_counts["BRAND_ONLY"], 15)
            self.assertEqual(category_counts["H2H"], 20)
            self.assertEqual(category_counts["COMP_ONLY"], 20)

            axis_ids = {
                "effect", "value", "safety", "usability", "trust",
                "quiet_design", "home_fit", "cert_story",
            }
            for row in rows:
                self.assertIn(row["value_axis"], axis_ids, row["prompt_id"])
            axis_counts = Counter(row["value_axis"] for row in rows)
            self.assertEqual(set(axis_counts), axis_ids)
            # 축당 최소 커버리지: NEUTRAL 3 + BRAND_ONLY 2 + 경쟁사 셀
            self.assertTrue(all(count >= 5 for count in axis_counts.values()), axis_counts)

            neutral_styles = {
                row["subcategory"] for row in rows if row["category_code"] == "NEUTRAL"
            }
            valid_styles = {code for code, *_ in generator.NEUTRAL_ANGLES}
            self.assertTrue(neutral_styles.issubset(valid_styles), neutral_styles)
            self.assertGreaterEqual(len(neutral_styles), 4)

            report = json.loads(
                (brand_dir / "prompt_generation_report.json").read_text(encoding="utf-8")
            )
            self.assertEqual(report["axis_plan"]["total"], 100)
            self.assertEqual(
                sum(report["value_axis_counts"].values()), 100
            )
            self.assertEqual(report["generator_version"], "prompt-generator-v9")


if __name__ == "__main__":
    unittest.main()
