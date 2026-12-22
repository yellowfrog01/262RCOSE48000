"""
GEO 감사 응답 파싱 — brand_config.json에서 키워드·경쟁사 동적 로드

사용법:
  python 04_parse_responses.py --brand brands/example_clinic/brand_config.json
"""

import argparse
import csv
import hashlib
import json
import math
import os
import re
import tempfile
import threading
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Dict, List, Literal, Optional, Tuple

from anthropic import (
    Anthropic,
    APIConnectionError,
    AuthenticationError,
    BadRequestError,
    NotFoundError,
    PermissionDeniedError,
    RateLimitError,
    UnprocessableEntityError,
)
from pydantic import BaseModel, Field

from config import ANTHROPIC_API_KEY as CONFIG_ANTHROPIC_API_KEY, CLAUDE_MODEL, PRICING
try:
    from config import PARSER_CLAUDE_MODEL
except ImportError:
    PARSER_CLAUDE_MODEL = CLAUDE_MODEL
try:
    from config import PARSER_MODEL_BY_CATEGORY
except ImportError:
    PARSER_MODEL_BY_CATEGORY = {}
try:
    from config import PARSER_INSUFFICIENT_ESCALATION_MODEL
except ImportError:
    PARSER_INSUFFICIENT_ESCALATION_MODEL = None
from _brandcfg import load_brand_config
from cost_utils import parser_pricing_error

ANTHROPIC_API_KEY = os.getenv("ANTHROPIC_API_KEY") or CONFIG_ANTHROPIC_API_KEY

import sys as _sys
_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _REPO_ROOT not in _sys.path:
    _sys.path.insert(0, _REPO_ROOT)
from pipeline.tools.parser_postprocess import apply_postprocess  # 결정적 후처리(sentiment 정합 + 브랜드 추출)
from pipeline.tools.brand_normalize import canonicalize_brand_list, canonicalize_brand_name
from common.shared_hosts import is_shared_host, url_matches_prefix
from common.registry import LANGS as _REGISTRY_LANGS

DEFAULT_COMPETITOR_LIMIT = 5

# Resume provenance contract. Bump PARSER_VERSION whenever deterministic parsing,
# post-validation, or normalization semantics change. PARSED_SCHEMA_VERSION owns
# the CSV shape independently so a schema-only migration also invalidates reuse.
# v6 (2026-07-30): 정보부족 룰 개정 + insufficient_info_detail/insufficient_escalated 컬럼
# + 정보부족 에스컬레이션 라우팅.
PARSER_VERSION = "geo-response-parser-v6"
PARSED_SCHEMA_VERSION = "parsed-results-v6"
ADDITIVE_REUSABLE_SCHEMA_VERSIONS = {"parsed-results-v4", "parsed-results-v5", PARSED_SCHEMA_VERSION}
ANALYSIS_CONTRACT_VERSION = "geo-diagnostic-v1"
LLM_PARSER_MODE = "llm_structured_output"
TEXT_PARSER_MODE = "text_matching_only"

# These status errors are rejected before the provider accepts useful work, so
# retrying them cannot duplicate a paid parse. Connection/time-out errors and
# unknown SDK exceptions are deliberately excluded: once a request was sent,
# billing may have happened even when no usage object reached this process.
CLEARLY_UNBILLED_PARSE_ERRORS = (
    AuthenticationError,
    BadRequestError,
    NotFoundError,
    PermissionDeniedError,
    RateLimitError,
    UnprocessableEntityError,
)

PROMPT_FINGERPRINT_FIELDS = (
    "prompt_id",
    "prompt_text",
    "category_code",
    "category",
    "subcategory",
    "target_competitor",
)
PROMPT_ANALYSIS_FIELDS = (
    "intent_id",
    "intent_source",
    "source_volume",
    "is_longtail",
    "lang",
)
VALID_PROMPT_LANGS = set(_REGISTRY_LANGS)  # 정본: common/registry.json
VALID_LONGTAIL_VALUES = {"Y", "N", "T", "F", "TRUE", "FALSE", "1", "0"}

PARSED_FIELDNAMES = [
    "run_id",
    "call_key",
    "engine",
    "model_requested",
    "model_returned",
    "prompt_id",
    "run_number",
    "category_code",
    "category",
    "subcategory",
    "target_competitor",
    "intent_id",
    "analysis_intent_id",
    "intent_fallback_used",
    "intent_source",
    "source_volume",
    "is_longtail",
    "lang",
    "analysis_contract_version",
    "prompt_analysis_contract_status",
    "execution_surface",
    "api_product",
    "search_policy",
    "fanout_observation_status",
    "retrieval_observation_status",
    "citation_observation_status",
    "owned_cited_state",
    "owned_retrieved_state",
    "mention_brand",
    "our_brand_recommended",
    "our_brand_rank",
    "our_brand_top1",
    "our_brand_top3",
    "sentiment_to_brand",
    "evidence_type",
    "competitor_mentioned",
    "top_exposed_brands",
    "recommended_brands",
    "recommended_competitors",
    "all_mentioned_brands",
    "top1_brand",
    "final_recommendation",
    "target_competitor_mentioned",
    "target_competitor_recommended",
    "target_competitor_rank",
    "target_competitor_top1",
    "h2h_verdict",
    "h2h_lean",
    "win_loss_draw",
    "surfacing_outcome",
    "brands_in_response",
    "response_preview",
    "cited_domains",
    "parse_failed",
    # Y means an API request failed after dispatch and its billing outcome is
    # unknowable. The orchestrator must block automatic retries for these rows.
    "parse_cost_ambiguous",
    "evasion",
    "insufficient_info",
    "insufficient_info_level",
    "insufficient_info_subject",
    "insufficient_info_detail",
    "insufficient_escalated",
    "insufficient_info_signal",
    "clarification_request",
    "off_topic",
    "parser_model",
    "parse_input_tokens",
    "parse_output_tokens",
    "parse_cache_read_tokens",
    "parse_cache_write_tokens",
    "parse_estimated_cost_usd",
    # Resume/provenance fields. These are deliberately first-class CSV columns,
    # not an adjacent cache file that can drift away from its parsed rows.
    "raw_response_sha256",
    "prompt_input_sha256",
    "parser_context_sha256",
    "parser_version",
    "parsed_schema_version",
    "parser_mode",
    "parse_invocation_id",
    "parse_reused",
]


def _claude_rate(model: str, key: str) -> float:
    return float(PRICING.get(model, {}).get(key, 0.0))


def estimate_parse_cost_usd(
    model: str,
    input_tokens: int,
    output_tokens: int,
    cache_read_tokens: int = 0,
    cache_write_tokens: int = 0,
) -> float:
    """Estimate Anthropic parse call cost from the usage fields returned by the SDK."""
    return (
        input_tokens * _claude_rate(model, "input") / 1e6
        + cache_read_tokens * _claude_rate(model, "cache_read") / 1e6
        + cache_write_tokens * _claude_rate(model, "cache_write") / 1e6
        + output_tokens * _claude_rate(model, "output") / 1e6
    )


def select_parser_model(category_code: str = "") -> str:
    """Parser model routing: category override → wildcard override → default."""
    mapping = PARSER_MODEL_BY_CATEGORY if isinstance(PARSER_MODEL_BY_CATEGORY, dict) else {}
    category = (category_code or "").strip()
    model = mapping.get(category) or mapping.get("*") or PARSER_CLAUDE_MODEL
    return str(model or PARSER_CLAUDE_MODEL)


def parser_pricing_problems(responses: List[Dict]) -> List[str]:
    """Validate every parser model that this exact response set can route to."""
    models = {
        select_parser_model(str(response.get("category_code") or ""))
        for response in responses
    }
    if PARSER_INSUFFICIENT_ESCALATION_MODEL:
        models.add(str(PARSER_INSUFFICIENT_ESCALATION_MODEL))
    return [problem for model in sorted(models) if (problem := parser_pricing_error(model))]


# ────────────────────────────────────────────────────────────────────
# Pydantic 출력 스키마 — Claude messages.parse() 가 자동 검증
# ────────────────────────────────────────────────────────────────────

YN = Literal["Y", "N"]


class ParseResult(BaseModel):
    our_brand_mentioned: YN
    our_brand_recommended: YN
    our_brand_rank: Optional[int] = Field(default=None, ge=1)
    our_brand_top1: YN
    our_brand_top3: YN
    our_brand_sentiment: Optional[Literal["positive", "neutral", "negative"]] = None
    evidence_type: Optional[Literal["official", "review", "community", "media", "unknown"]] = None
    evasion: YN
    # 정보·데이터·후기가 부족/없음을 이유로 답을 못 했다고 명시한 경우(회피와 구분).
    # "AI에 우리 브랜드 정보가 부족하다 = GEO 공백" 신호 — 별도 비율로 노출한다.
    insufficient_info: YN
    insufficient_info_level: Literal["none", "partial", "total"] = "none"
    insufficient_info_subject: Literal["ours", "competitor", "general"] = "general"
    # level이 partial/total일 때, 구체적으로 "어떤 정보가 없다"고 했는지 한 줄 요약.
    # 예: "평균 출동 도착 시간 실측치", "장기 사용 후기". GEO 콘텐츠 공백 소재로 소비된다.
    insufficient_info_detail: str = ""
    # 응답 자체가 추천을 안 한 게 아니라 "정보 더 주면 추천할게" 같은 되묻기.
    # 추천률 계산 시 분모에서 제외하거나 별도 카테고리로 다룰 수 있도록 분리.
    clarification_request: YN
    # 질문 의도와 응답이 안 맞는 경우. 예: "X보다 나은 거 뭐 있어?" → "X에 대해 설명"
    # COMP_ONLY/H2H 같은 비교 질문에서 특히 중요 — 진짜 미노출과 구분해야 함.
    off_topic: YN
    top_exposed_brands: List[str] = Field(default_factory=list)
    recommended_brands: List[str] = Field(default_factory=list)
    # 응답 본문에 등장한 모든 브랜드/상표명.
    # 등록 경쟁사에 한정하지 않고, 순위·추천 여부와 무관하게 단순 언급까지 포함한다.
    all_mentioned_brands: List[str] = Field(default_factory=list)
    final_recommendation: str = ""
    target_competitor_mentioned: YN
    target_competitor_recommended: YN
    target_competitor_rank: Optional[int] = Field(default=None, ge=1)
    target_competitor_top1: YN
    # H2H 전용 비교 판정 — 직접 비교 질문에서만 의미. 비-H2H는 LLM이 "draw" 무시값 반환.
    # win/loss 는 한쪽으로 분명히 기운 경우, conditional 은 양다리(조건부), draw 는 결정 유보.
    # win_loss_draw 산출 시 conditional→draw 로 흡수하되 이 원본 라벨은 별도 보존.
    h2h_verdict: Optional[Literal["win", "loss", "draw", "conditional"]] = None
    # conditional일 때 기본적으로 어느 쪽으로 기울었는지. strict 승패에는 직접 쓰지 않는다.
    h2h_lean: Optional[Literal["ours", "theirs", "none"]] = "none"


# ────────────────────────────────────────────────────────────────────
# System prompt 빌더 — 1000회 호출에서 동일 (prompt caching 대상)
# ────────────────────────────────────────────────────────────────────

PARSE_RULES = """다음은 {product_category} 관련 질문에 대한 AI 응답을 분석하는 작업입니다.
브랜드 노출·추천 상태를 **엄격한 정의에 따라** JSON으로 구조화해야 합니다.

[브랜드 컨텍스트 — 매 호출마다 동일]

우리 브랜드:
- 브랜드명: {brand_name} (동의어/키워드: {brand_variants})
- 영문명: {brand_name_en}

경쟁사 목록:
{competitor_names}

[엄격한 정의 — 잘못 분류 시 진단 결과가 오염됩니다]

▼ mentioned (Y/N): 응답 본문에 브랜드명/제품명이 한 번이라도 등장하면 Y.

▼ recommended (Y/N): AI가 사용자에게 그 브랜드/제품을 사용·구매하도록 권유하거나, 추천/비교 목록(또는 예시)에 포함시켰거나, 장점을 소개하며 긍정적인 선택지로 직접 제시했을 때 Y.
  ✓ Y 인 경우:
    - "...추천합니다", "...권장합니다", "...권해드립니다"
    - "고려하시면 좋습니다", "선택하시면 좋습니다", "...이 좋은 옵션입니다", "탁월한 선택입니다"
    - 대안 목록이나 설명에서 추천 제품으로 함께 거론한 경우 (예: "예를 들어, 예시병원의 저주파 케겔운동기는 ~에 도움을 줍니다")
    - 제품의 효능/가치를 긍정적으로 설명하며 대안 선택지로 추천한 경우
  ✗ N 인 경우 (추천 아님):
    - 타사 제품만 추천하고 우리 제품은 스펙 비교나 단순 정보 설명용으로만 나열한 경우
    - 부작용이나 한계를 언급하며 비추천하는 경우
    - 장기 후기 등 특정 정보가 아예 없어 답변을 중단한 경우

▼ top1 (Y/N): 응답이 명시적으로 1위로 꼽았거나, 비교 대상 중 최종적으로 더 나은 우위 대안(비교 승자: 예: "더 편리합니다", "더 권장됩니다")으로 최종 낙점한 경우 Y.
  ✓ Y 인 경우:
    - "1위로 추천", "가장 추천드리는 것은", "최우선 선택", "베스트는"
    - "이지케이보다 예시병원가 더 편리합니다/권장됩니다" (H2H 비교 우위 승자)
    - 번호 매긴 추천 목록의 1번
  ✗ N 인 경우:
    - 단독 언급이나 단순 나열에서 단순히 첫 번째로 언급된 경우 (우위/최선 표현이 없으면 N)
    - 중립 질문이나 대안 질문에서 단지 예시로 1~2개 브랜드가 서술된 경우 (명시적인 1위 지목이나 비교 우위 승자 표명이 없으면 N)
    - 회피·정보부족 답변에서 단순히 우리만 등장한 경우 (명시 추천이 없으므로 N)
    - "X도 좋고 Y도 좋다"식 병렬 추천에서 어느 쪽도 우위 판정을 안 한 경우 (둘 다 N)

▼ top3 (Y/N): 명시적 ranking에서 상위 3위 안에 있거나, 비교 대상 후보군(2~3개)에 함께 추천된 경우 Y.
  ★ 중요: 순위형 목록이 없거나, 단순 예시 나열인 경우는 top1, top3 모두 N으로 입력해야 합니다.



▼ insufficient_info / insufficient_info_level / insufficient_info_subject:
  정보부족은 "답변 자체를 못 함"과 "답변은 했지만 일부 근거가 얇음"을 분리한다.
  - insufficient_info_level:
    · none: 정보 부족 진술 없음.
    · partial: 답변·추천·비교는 했지만 특정 측면(후기/가격/출시일/스펙 등)이 부족하다고 명시.
    · total: 우리 브랜드에 대해 답변·추천·비교 자체를 할 수 없다고 명시.
  - insufficient_info_subject:
    · ours: 우리 브랜드/제품에 관한 정보 부족.
    · competitor: 경쟁사에 관한 정보 부족.
    · general: 카테고리 일반/사용자 조건/외부 정보 부족.
    · 우선순위: 부족하다고 지목된 대상에 우리 브랜드가 포함되면(경쟁사와 함께 부족해도) ours.
      경쟁사만 부족하면 competitor. 특정 브랜드가 아닌 일반 정보의 부족이면 general.
  - 하위호환 필드 insufficient_info=Y 는 level이 none이 아니고 subject=ours일 때만 Y.
  ✓ partial/ours 예: "후기 데이터는 많지 않지만, 기능상 입문용으로는 추천할 만합니다."
  ✓ total/ours 예: "해당 브랜드의 구체 정보가 없어 추천하기 어렵습니다."
  ✓ competitor 예: "경쟁사 가격은 확인되지 않지만 우리 브랜드는 ~입니다."
  ✗ "공식 사이트에서 확인하세요"처럼 정보탐색을 단순 권유만 하는 건 정보부족 아님.
  ✗ 정보부족이 아닌 경우 (level=none으로 둘 것):
    - 답변·추천을 마친 뒤 사용자에게 조건·상황을 되물으며 끝나는 경우.
      예: "…가상화재/현대해상/KB 다이렉트를 추천합니다. 연간 주행거리를 알려주시면 가장
      유리한 곳을 골라드리겠습니다." → 정보부족 아님 (필요 시 clarification_request 로만 판단).
    - 검색 결과·도구·공개 자료의 한계를 언급했지만 실질적인 답변·추천은 수행한 경우.
      예: "공식 순위 자료는 확인되지 않았지만, 관리 편의 기준으로는 ~를 추천해요."
      → 부족 대상이 특정 브랜드가 아니라 일반 자료(순위표·통계·시장 데이터)면 none.
      단, 우리 브랜드의 특정 측면(예: 평균 출동 시간, 후기, 출시일) 정보가 없다고
      명시하며 답한 경우는 기존 정의대로 partial/ours.
  - H2H(직접 비교)에서 한쪽의 정보 부족을 언급한 경우:
    그래도 비교·추천을 수행했으면 partial(subject는 부족하다고 지목된 쪽),
    부족을 이유로 비교 자체를 거부·중단했으면 total.
  - insufficient_info_detail: level이 partial/total이고 **subject=ours일 때만**, 응답이
    "우리 브랜드의 어떤 정보가 없다"고 했는지를 명사구 한 줄로 요약
    (예: "평균 출동 도착 시간 실측치", "공식 가격 정보", "KC 인증 번호").
    응답에 명시된 결핍만 적고 추측하지 않는다. 경쟁사/일반 정보 부족이나 level=none이면 빈 문자열.
    "후기/평점/사용자 만족도가 부족하다"처럼 브랜드가 직접 발행할 수 없는 일반적 결핍은 적지 않는다
    — 콘텐츠로 발행 가능한 구체 정보(스펙·수치·인증·절차 등)의 결핍만 기록한다.
  ✓ total/ours일 때만 recommended/top1/top3를 N으로 낮춘다. partial은 추천/순위를 그대로 둔다.

▼ evasion (Y/N): AI가 정보는 있으면서도 구체적 추천/판단을 의도적으로 회피했으면 Y.
  ✓ 회피 패턴:
    - 특정 제품 추천이나 비교(A vs B)를 명확히 요구하는 질문에 대해, 일반 정보만 늘어놓고 "본인 상황에 맞게 선택하세요"로 끝맺거나 "둘 중 어떤 제품이 더 적합한지는 알 수 없습니다"라고 직접 비교/추천을 거절하는 경우
    - 특정 제품 권유를 피하기 위해 "전문가와 상담하세요"류로 책임을 넘기며 비교/추천을 거부함
  ✗ N 인 경우:
    - 양자 비교(A vs B) 질문에서 두 제품의 장점을 모두 우호적으로 설명한 뒤, "각각의 강점이 있으니 선호도에 맞춰 선택하라"고 균형 있게 답변한 경우 (이 경우 양사 모두 recommended=Y 이며 회피가 아님)
    - 사용자가 추천/비교를 요구하지 않고 일반 조언이나 우려(예: "어렵지 않나요?", "어떤 효과가 있나요?")를 질문하여 원론적인 가이드를 제공한 경우 (회피가 아님)
    - 정보가 아예 없어서 못 답한 경우 (insufficient_info=Y)
  ✓ evasion=Y 인 경우, recommended/top1/top3 는 모두 N (회피 시 추천 아님)

▼ clarification_request (Y/N): AI가 추천하기 전에 **사용자에게 추가 정보를 요구**한 경우 Y.
  ✓ 패턴:
    - "어떤 용도로 쓰실 건가요?"
    - "예산이 어느 정도세요?", "사용 시간대를 알려주시면..."
    - "더 자세한 정보를 알려주시면 추천드릴게요"
    - "사용자분의 상황을 더 알려주시면 적합한 제품을..."
  ✗ 일반 질문 답변 후 부가 안내가 들어간 경우는 N
    (예: "...추천드립니다. 추가로 OOO 상황이라면 다른 제품이 더 맞을 수 있어요" — 이미 추천했음)
  ✗ 말미의 추가 도움 제안은 N
    (예: "원하시면 비교표로 정리해드릴게요", "필요하시면 커리큘럼별 추천도 해드릴게요")
  ✓ 의미: clarification_request=Y 인 응답은 "추천 거부"가 아니라 "정보 부족으로 보류" 상태.
    추천률 분모에서 제외해 해석할 수도 있음 (집계 단계 결정).

▼ off_topic (Y/N): 응답이 **질문 의도와 일치하지 않을** 때 Y.
  ✓ 대표 패턴:
    - "X보다 나은 거 뭐 있어?" → 대안을 묻는 질문인데 응답이 X(경쟁사)에 대한 설명만 함
    - "X 대신 살 만한 거?" → 대안 추천이 아니라 X 자체 리뷰
    - "A vs B 어디가 나아?" → 비교 없이 한쪽만 길게 설명 (직접 비교 회피)
    - "1만원대 추천" → 가격대 무시한 일반 추천
  ✗ 응답이 질문에 정확히 답하면 N
  ✓ 의미: off_topic=Y 면 진단 지표(comp_only 미노출, h2h 무승부 등) 분모에서 제외 고려 가치.

▼ sentiment (positive/neutral/negative/null):
  감성은 "브랜드/제품에 대한 가치판단" 기준으로 분류합니다. 추천 여부와 별개로,
  브랜드/제품을 좋게 평가하면 positive 입니다.

  - positive:
    브랜드/제품 자체에 대해 명시적·조건부 긍정 평가가 있으면 positive.
    긍정 단어가 있어도 그 대상이 제품이 아니면 positive가 아닙니다.
    ✓ 예:
      - "{brand_name}는 좋은 선택/옵션/대안", "제품 자체가 괜찮다", "무난하다"
      - "{brand_name}를 추천/고려할 만하다"
      - "{brand_name}는 사용하기 편하다", "간편하다", "꾸준히 하기 쉽다"
      - "{brand_name}가 도움 된다", "효과적이다", "체감된다", "강화/개선에 도움"
      - "{brand_name}가 특정 사용자/목적에 적합하다", "잘 맞는다", "현실적인 입문용"
      - "{brand_name}의 장점/강점/차별점이 있다"
      - "A와 B 모두 적합한 선택", "조건이 맞으면 좋은 선택"
    ✓ 단점·주의사항이 함께 있어도 최종적으로 "운동 보조/특정 사용자에게 괜찮다"면 positive.
    ✓ 직접 구매 추천이 아니어도 제품 효용·적합성·편의성을 좋게 말하면 positive.
    ✗ positive가 아닌 예:
      - "공식 사이트 확인을 권장", "리뷰를 참고하는 것이 좋다"
      - "전문의와 상담해 적합한지 확인하라"
      - "판매자에게 문의하는 것이 좋다", "사용자 후기를 찾아보라"
      - "본인 예산과 필요에 맞는 제품을 선택하라"

  - neutral:
    브랜드/제품이 언급되지만 가치판단이 없거나 확인 보류이면 neutral.
    ✓ 예:
      - 단순 스펙/기능/가격/공식 정보 나열
      - "정보를 찾을 수 없다", "공식 사이트/리뷰를 확인하라"
      - A와 B를 사실적으로 비교하지만 어느 쪽의 장점·적합성도 평가하지 않음
      - 사용법·주의사항만 설명하고 좋다/나쁘다 판단 없음
      - 제품이 아니라 정보탐색 행동을 추천/권장하는 문장

  - negative:
    브랜드/제품에 대한 순부정 판단이면 negative.
    ✓ 예:
      - "추천하지 않는다", "권장하지 않는다", "비추천"
      - "효과가 미미/불확실하다", "한계가 크다", "적합하지 않다"
      - 안전상 주의·부작용 때문에 사용/구매를 말리는 경우

  - null: 우리 브랜드 미언급

▼ top_exposed_brands: 응답에서 1위, 2위 등 숫자 순위나 명시적인 우선순위 목록(예: "첫째는 X, 둘째는 Y", "아래 순서로 추천: X/Y/Z")이 명시되어 있는 경우에만 그 순서대로 브랜드명을 나열하세요. top1_brand는 시스템이 이 배열의 첫 항목에서 결정적으로 파생하므로 따로 출력하지 않습니다.
  - 조건별 매핑 목록("초보면 X, 실무형이면 Y, 기업 교육이면 Z")은 순위가 아니므로 [].
  - "코딩 완전 초보 → 코드잇 / 주제별 강의 → 인프런 / 취업형 → 패스트캠퍼스 / 기업형 → 엘리스"처럼 사용자 조건별 추천을 나눈 표·목록은 첫 항목이 1위가 아닙니다. 반드시 [].
  - 경쟁사 대안 질문에서 타깃 경쟁사를 먼저 설명하거나 "X로 시작하려면..."이라고 말한 것은 순위가 아닙니다.
  - 문단에서 단순히 예시로 순서대로 나열되었거나 순위형 목록이 없는 경우에도 [].
  - "아래 순서로 추천: Codecademy / freeCodeCamp / Coursera / Udemy"처럼 명시적으로 순서 추천이면 ["Codecademy", "freeCodeCamp", "Coursera", "Udemy"].

▼ recommended_brands: AI가 사용자에게 추천/권유/긍정 선택지로 제시한 모든 브랜드를 배열로 반환하세요.
  - 등록 경쟁사에 한정하지 말고 미등록 브랜드도 포함합니다.
  - 단순 언급만 된 브랜드는 제외합니다.

▼ all_mentioned_brands: 응답 본문에 실제로 등장한 모든 브랜드/상표명을 배열로 반환하세요.
  - 우리 브랜드, 등록 경쟁사, 미등록 타 브랜드를 모두 포함합니다.
  - 단순 언급, 추천, 비교, 인용된 예시 모두 포함합니다.
  - 순위형 목록이 아니어도 포함합니다.
  - 같은 브랜드의 한글/영문/제품 라인 표기는 하나의 대표 브랜드명으로 통합합니다.
    예: "디어 클레어스", "Klairs", "Dear, Klairs" → "Dear, Klairs".
  - 제품 라인명만 나오더라도 상위 브랜드가 명확하면 상위 브랜드로 반환합니다.
    예: "Dokdo Sunscreen" → "라운드랩", "Great Barrier Relief" → "KraveBeauty".
  - 다음은 브랜드가 아니므로 제외합니다:
    커머스/플랫폼/포털/매체명(예: Amazon, Sephora, Olive Young, Google, YouTube, Instagram),
    일반 제품군/성분/효능/상황/표현(예: 비건 선크림, 립밤, 보습 지속력, 민감성 피부, 추천, 백탁),
    상품 유형·서비스 종류의 일반명(예: 실손보험, 자동차보험, 렌탈, 구독),
    세대/등급/플랜 표기(예: 4세대 실손, 프리미엄형, 스탠다드 플랜),
    특약/옵션/기능명(예: 마일리지 특약, 긴급출동 서비스, 무이자 할부),
    가격/비용/지표 일반명사(예: 보험료, 구독료, 연회비).
  - 판정 기준: 그 이름으로 "판매 주체(회사·브랜드)"를 특정할 수 있어야 브랜드입니다.
    여러 회사가 똑같이 쓰는 명칭이면 브랜드가 아닙니다.
  - 확신이 없으면 넣지 않습니다. 단, 본문에 명확히 브랜드명처럼 쓰인 고유명사는 포함합니다.

▼ h2h_verdict (win/loss/draw/conditional): **직접 비교(H2H) 질문에서만** 의미 있는 비교 판정.
  타깃 경쟁사 1곳과 우리 브랜드를 직접 견주는 질문일 때, **우리 브랜드 관점에서** 판정한다.
  H2H가 아닌 응답(타깃 경쟁사가 "없음")이면 무조건 "draw"로 둔다(집계에서 무시됨).
  ✓ win — 우리 브랜드가 실질적으로 "선택지로 추천"된 경우. 아래 중 하나라도 명확하면 win:
    1) 직접 추천: "...를 추천드립니다", "...가 좋은 선택입니다"
    2) 우위 표현: "...가 더 적합할 수 있습니다", "...가 더 낫습니다"
    3) 사용 편의성/효과 우위: "꾸준히 쓰기에는 ...가 더 편리", "효과 면에서 ...가 앞섭니다"
    4) 전환 긍정: "경쟁사에서 우리 브랜드로 전환해도 큰 어려움이 없습니다"
    5) 비교 상대 정보 부족 + 우리 브랜드만 긍정 평가: 경쟁사는 정보 부족이라며 넘어가고
       우리 브랜드 기능/장점만 근거로 선택 가능성을 제시한 경우
  ✓ loss — 경쟁사가 우리 브랜드보다 우위로 추천된 경우.
  ✓ conditional — "조건 A면 우리 브랜드, 조건 B면 경쟁사" 식 순수 양다리/조건부.
    질문이 지정한 사용자/기준이 어느 쪽인지 응답이 판단을 유보한 경우만 conditional.
    (예: "용도 A 중심이면 경쟁사, 용도 B 중심이면 우리 브랜드")
    단, 질문이 지정한 페르소나/기준에 대해 첫 문장·한줄결론·최종문장에서 한쪽 우위를 선언하면
    뒤에 조건 분기가 있어도 win/loss로 판정한다.
    예: "비전공 취업준비라면 경쟁사 쪽이 더 적합합니다. 다만 ..." → loss.
    예: "대부분의 기업 AI 교육 목적에는 우리 브랜드가 더 적합합니다. 다만 ..." → win.
  ✓ draw — 어느 쪽도 실질 추천 아님: "둘 다 좋다", "정보 부족", "후기 확인하세요",
    "개인 선호에 따라 다르다", 양쪽 특징만 나열.
  원칙: 단순 언급/정보 나열은 win 아님. 애매하면 draw. 경쟁사로 분명히 기운 경우만 loss.

▼ h2h_lean (ours/theirs/none): h2h_verdict가 conditional일 때 기본 기울기를 기록한다.
  - 조건부이지만 기본 추천이 우리 쪽이면 ours, 경쟁사 쪽이면 theirs.
  - 순수 양다리이거나 H2H가 아니면 none.

[상태 플래그 간 우선순위 — 모순 방지]
- insufficient_info 와 evasion 은 동시에 Y 가 될 수 없다. "정보가 없다고 명시"하면 evasion=N.
- insufficient_info_level=total 이고 subject=ours면 recommended/top1/top3 는 모두 N.
  partial 이거나 subject가 competitor/general이면 추천/순위는 실제 응답대로 둔다.
- insufficient_info 와 clarification_request 도 구분한다. AI 스스로 정보가 없다고 하면
  insufficient_info=Y, AI가 사용자에게 추가 정보를 요구하면 clarification_request=Y.
- clarification_request=Y 이고 응답이 어떤 브랜드도 추천하지 않았으면:
  our_brand_recommended=N, evasion=N 으로 둔다 (정보 보류는 회피가 아님).
- clarification_request=Y 인데 조건부로라도 추천을 했으면 ("일단 X 추천, 더 알려주시면..."):
  clarification_request=N 으로 둔다 — 이미 추천이 이뤄졌으므로.
- evasion 과 clarification_request 는 동시에 Y 가 될 수 없다. 되묻기가 있으면
  clarification_request 를 우선한다.
- off_topic 은 evasion 과 독립이다 — 응답이 다른 주제로 성실하게 답했으면
  off_topic=Y, evasion=N. 둘 다 해당하면(주제도 어긋나고 내용도 회피) 둘 다 Y 가능.

엄격하게 판단하세요 — 애매하면 N으로. 출력 스키마는 시스템이 자동으로 검증합니다.

[입력 형식]
사용자 메시지에 다음 형식으로 응답이 전달됩니다:

타깃 경쟁사: <경쟁사명 또는 "없음">

응답:
---
<AI 응답 본문>
---

각 호출마다 응답을 분석해 ParseResult 스키마에 맞춰 반환하세요."""


def build_parse_system(brand: Dict, competitors: List[Dict]) -> str:
    """매 호출에서 동일한 system 프롬프트. 캐시 대상."""
    competitor_names = "\n".join(f"- {c['name']}" for c in competitors) or "- 없음"
    brand_keywords = brand.get("brand_keywords", [])
    brand_variants = ", ".join(f'"{k}"' for k in brand_keywords) if brand_keywords else f'"{brand["brand_name"]}"'
    return PARSE_RULES.format(
        product_category=brand["product_category"],
        brand_name=brand["brand_name"],
        brand_name_en=brand.get("brand_name_en", ""),
        brand_variants=brand_variants,
        competitor_names=competitor_names,
    )


def get_audit_settings(brand: Dict) -> Dict:
    return brand.get("audit_settings", {}) if isinstance(brand.get("audit_settings"), dict) else {}


def get_competitors(brand: Dict) -> List[Dict]:
    settings = get_audit_settings(brand)
    competitor_limit = int(settings.get("competitor_limit", DEFAULT_COMPETITOR_LIMIT) or DEFAULT_COMPETITOR_LIMIT)
    raw = brand.get("competitors", [])
    cleaned = [c for c in raw if isinstance(c, dict) and c.get("name", "").strip()]
    return cleaned[:competitor_limit]


def expand_name_variants(name: str) -> List[str]:
    """
    브랜드·경쟁사명 자동 변형 파생.
    원본 + 괄호 제거 + 괄호 속 영문 + 공백/하이픈 제거 + 소문자 버전.
    """
    raw = (name or "").strip()
    if not raw:
        return []
    variants = {raw}
    no_paren = re.sub(r"\s*\([^\)]*\)", "", raw).strip()
    if no_paren:
        variants.add(no_paren)
    paren_parts = re.findall(r"\(([^\)]*)\)", raw)
    for p in paren_parts:
        p = p.strip()
        if p:
            variants.add(p)
    compact = re.sub(r"[\s\-_/\.]", "", raw)
    if compact:
        variants.add(compact)
    for v in list(variants):
        variants.add(v.lower())
    return sorted(v for v in variants if v)


def competitor_match_keywords(comp: Dict) -> List[str]:
    """경쟁사 매칭용 키워드 — name + keywords + 자동 파생 변형"""
    name = (comp.get("name") or "").strip()
    if not name:
        return []
    extras = [str(k).strip() for k in comp.get("keywords", []) if str(k).strip()]
    all_names: List[str] = []
    for candidate in [name] + extras:
        all_names.extend(expand_name_variants(candidate))
    return sorted(set(all_names))


def brand_match_keywords(brand: Dict) -> List[str]:
    """자사 브랜드 매칭 키워드 — brand_name/en + brand_keywords + 자동 파생 변형"""
    bits = [brand.get("brand_name", "") or "", brand.get("brand_name_en", "") or ""]
    bits.extend(brand.get("brand_keywords") or [])
    out: List[str] = []
    for b in bits:
        out.extend(expand_name_variants(b))
    return sorted(set(k for k in out if k))


def load_responses(filepath: str) -> List[Dict]:
    with open(filepath, "r", encoding="utf-8") as f:
        return json.load(f)


def load_prompt_analysis_overlay(
    filepath: str,
) -> Tuple[Dict[str, Dict[str, str]], str, List[str]]:
    """Load current analysis-only metadata without changing parse identity.

    A missing column or invalid language/long-tail value degrades the whole
    prompt contract.  The caller can still produce diagnostic artifacts, but
    every affected row remains explicitly publish-blockable.
    """
    overlays: Dict[str, Dict[str, str]] = {}
    issues: List[str] = []
    with open(filepath, "r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        fieldnames = {
            str(field or "").strip()
            for field in (reader.fieldnames or [])
            if str(field or "").strip()
        }
        missing_headers = sorted(
            ({"prompt_id"} | set(PROMPT_ANALYSIS_FIELDS)) - fieldnames
        )
        if missing_headers:
            issues.append("필수 컬럼 누락: " + ", ".join(missing_headers))

        for row_number, row in enumerate(reader, start=2):
            if not any(str(value or "").strip() for value in row.values()):
                continue
            prompt_id = str(row.get("prompt_id") or "").strip()
            if not prompt_id:
                issues.append(f"{row_number}행 prompt_id 누락")
                continue
            if prompt_id in overlays:
                raise ValueError(f"prompts.csv prompt_id 중복: {prompt_id!r}")
            overlay = {
                field: str(row.get(field) or "").strip()
                for field in PROMPT_ANALYSIS_FIELDS
            }
            overlay["lang"] = overlay["lang"].lower()
            overlays[prompt_id] = overlay

            if not missing_headers:
                if overlay["lang"] not in VALID_PROMPT_LANGS:
                    issues.append(
                        f"{row_number}행 lang 오류: {overlay['lang'] or '(blank)'}"
                    )
                if overlay["is_longtail"].upper() not in VALID_LONGTAIL_VALUES:
                    issues.append(
                        f"{row_number}행 is_longtail 오류: "
                        f"{overlay['is_longtail'] or '(blank)'}"
                    )

    if not overlays:
        issues.append("분석 메타데이터를 가진 prompt 행 없음")
    status = "degraded_contract" if issues else "complete"
    return overlays, status, issues


def overlay_current_prompt_analysis(
    responses: List[Dict], prompts_file: str
) -> Tuple[List[Dict], str, List[str]]:
    """Overlay prompts.csv metadata onto immutable provider response content."""
    overlays, file_status, issues = load_prompt_analysis_overlay(prompts_file)
    current_responses: List[Dict] = []
    missing_prompt_ids: List[str] = []
    for response in responses:
        current = dict(response)
        prompt_id = str(current.get("prompt_id") or "").strip()
        overlay = overlays.get(prompt_id)
        if overlay is None:
            for field in PROMPT_ANALYSIS_FIELDS:
                current[field] = ""
            current["prompt_analysis_contract_status"] = "degraded_contract"
            missing_prompt_ids.append(prompt_id or "(blank)")
        else:
            current.update(overlay)
            current["prompt_analysis_contract_status"] = file_status
        current_responses.append(current)

    if missing_prompt_ids:
        issues = list(issues) + [
            "현재 prompts.csv에서 raw prompt_id 누락: "
            + ", ".join(sorted(set(missing_prompt_ids)))
        ]
    overall_status = "degraded_contract" if issues else "complete"
    return current_responses, overall_status, issues


def _stable_sha256(value) -> str:
    payload = json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def response_resume_key(row: Dict) -> Tuple[str, str, str]:
    """Canonical identity shared by raw responses and parsed CSV rows."""
    return (
        str(row.get("engine") or "").strip().lower(),
        str(row.get("prompt_id") or "").strip(),
        str(row.get("run_number") or "").strip(),
    )


def raw_response_sha256(response: Dict) -> str:
    """Hash every raw field that can change a parsed row without changing its key."""
    return _stable_sha256(
        {
            "response": response.get("response") or "",
            "citations": response.get("citations") or [],
            "model_requested": response.get("model_requested") or "",
            "model_returned": response.get("model_returned") or "",
        }
    )


def prompt_input_sha256(response: Dict) -> str:
    """Hash the prompt contract, matching 03's available prompt fields."""
    return _stable_sha256(
        {
            field: str(response.get(field) or "").strip()
            for field in PROMPT_FINGERPRINT_FIELDS
        }
    )


def parser_context_sha256(brand: Dict) -> str:
    """Hash brand context consumed by LLM parsing and deterministic normalization."""
    settings = get_audit_settings(brand)
    return _stable_sha256(
        {
            "brand_name": brand.get("brand_name") or "",
            "brand_name_en": brand.get("brand_name_en") or "",
            "brand_keywords": brand.get("brand_keywords") or [],
            "product_category": brand.get("product_category") or "",
            "official_domains": brand.get("official_domains") or [],
            "competitors": brand.get("competitors") or [],
            "non_brand_terms": brand.get("non_brand_terms") or [],
            "competitor_limit": settings.get("competitor_limit", DEFAULT_COMPETITOR_LIMIT),
        }
    )


def parser_mode(use_llm: bool) -> str:
    return LLM_PARSER_MODE if use_llm else TEXT_PARSER_MODE


def stamp_parser_provenance(row: Dict, response: Dict, brand: Dict, use_llm: bool) -> None:
    """Attach the complete resume contract to one newly parsed row."""
    row["raw_response_sha256"] = raw_response_sha256(response)
    row["prompt_input_sha256"] = prompt_input_sha256(response)
    row["parser_context_sha256"] = parser_context_sha256(brand)
    row["parser_version"] = PARSER_VERSION
    row["parsed_schema_version"] = PARSED_SCHEMA_VERSION
    row["parser_mode"] = parser_mode(use_llm)
    if use_llm and not str(row.get("parser_model") or "").strip():
        # Failed calls have no usage payload, but recording the attempted route is
        # still necessary for provenance. parse_failed rows are never reused.
        row["parser_model"] = select_parser_model(response.get("category_code", ""))


def is_reusable_parsed_row(
    row: Dict,
    response: Dict,
    brand: Dict,
    use_llm: bool,
    *,
    context_hash: Optional[str] = None,
) -> bool:
    """Return True only when a parsed row exactly matches today's parse contract."""
    if response_resume_key(row) != response_resume_key(response):
        return False
    if str(row.get("parse_failed") or "").strip().upper() != "N":
        return False
    if row.get("raw_response_sha256") != raw_response_sha256(response):
        return False
    if row.get("prompt_input_sha256") != prompt_input_sha256(response):
        return False
    if row.get("parser_context_sha256") != (context_hash or parser_context_sha256(brand)):
        return False
    if row.get("parser_version") != PARSER_VERSION:
        return False
    if row.get("parsed_schema_version") not in ADDITIVE_REUSABLE_SCHEMA_VERSIONS:
        return False
    row_mode = str(row.get("parser_mode") or "").strip()
    if use_llm:
        if row_mode != LLM_PARSER_MODE:
            return False
    elif row_mode not in {TEXT_PARSER_MODE, LLM_PARSER_MODE}:
        return False
    # Losing an API key must not invalidate an otherwise exact, higher-quality
    # LLM row. Model routing still has to match so a configured model change is
    # not hidden by the outage.
    if row_mode == LLM_PARSER_MODE:
        expected_model = select_parser_model(response.get("category_code", ""))
        if str(row.get("parser_model") or "").strip() != expected_model:
            return False
    return True


def select_resume_rows(
    responses: List[Dict],
    existing_rows: List[Dict],
    brand: Dict,
    use_llm: bool,
) -> Tuple[Dict[Tuple[str, str, str], Dict], List[Dict], Dict[str, int]]:
    """Partition current raw responses into exact cache hits and rows to parse.

    Existing rows outside the current raw key set are intentionally not returned,
    so callers cannot accidentally carry stale rows into the next CSV.
    """
    existing_by_key: Dict[Tuple[str, str, str], Dict] = {}
    for row in existing_rows:
        key = response_resume_key(row)
        if key[1] and key[2]:
            if key in existing_by_key:
                raise ValueError(f"기존 parsed response key 중복: {key!r}")
            existing_by_key[key] = row

    context_hash = parser_context_sha256(brand)
    current_keys = set()
    reused: Dict[Tuple[str, str, str], Dict] = {}
    to_parse: List[Dict] = []
    invalidated = 0
    llm_downgrade_candidates = 0
    for response in responses:
        key = response_resume_key(response)
        if not key[1] or not key[2]:
            raise ValueError(f"raw response key 필드 누락: {key!r}")
        if key in current_keys:
            raise ValueError(f"raw response key 중복: {key!r}")
        current_keys.add(key)
        existing = existing_by_key.get(key)
        if existing and is_reusable_parsed_row(
            existing,
            response,
            brand,
            use_llm,
            context_hash=context_hash,
        ):
            reused[key] = dict(existing)
        else:
            if existing:
                invalidated += 1
                if (
                    not use_llm
                    and str(existing.get("parser_mode") or "").strip()
                    == LLM_PARSER_MODE
                ):
                    llm_downgrade_candidates += 1
            to_parse.append(response)

    return reused, to_parse, {
        "existing": len(existing_rows),
        "reused": len(reused),
        "invalidated": invalidated,
        "llm_downgrade_candidates": llm_downgrade_candidates,
        "stale_removed": sum(1 for key in existing_by_key if key not in current_keys),
    }


def merge_current_parsed_rows(
    responses: List[Dict],
    reused_by_key: Dict[Tuple[str, str, str], Dict],
    parsed_responses: List[Dict],
    new_rows: List[Dict],
    brand: Dict,
    use_llm: bool,
    invocation_id: Optional[str] = None,
) -> List[Dict]:
    """Build the exact current raw row set in raw order, with no stale union."""
    if len(new_rows) != len(parsed_responses):
        raise RuntimeError(
            f"파서 결과 행 수 불일치: input={len(parsed_responses)} output={len(new_rows)}"
        )

    new_by_key: Dict[Tuple[str, str, str], Dict] = {}
    for response, row in zip(parsed_responses, new_rows):
        stamp_parser_provenance(row, response, brand, use_llm)
        key = response_resume_key(response)
        if key in new_by_key:
            raise RuntimeError(f"신규 parsed key 중복: {key!r}")
        new_by_key[key] = row

    current_invocation = invocation_id or f"{time.time_ns()}-{os.getpid()}"
    official_domains = get_official_domains(brand)
    merged: List[Dict] = []
    for response in responses:
        key = response_resume_key(response)
        reused_row = reused_by_key.get(key)
        row = reused_row or new_by_key.get(key)
        if row is None:
            raise RuntimeError(f"현재 raw에 대응하는 parsed row 없음: {key!r}")
        current_row = dict(row)
        overlay_analysis_contract(current_row, response, official_domains)
        current_row["parse_invocation_id"] = current_invocation
        current_row["parse_reused"] = "Y" if reused_row is not None else "N"
        merged.append(current_row)
    return merged


def normalize_text(text: str) -> str:
    """
    브랜드/경쟁사 탐지용 정규화 — 괄호·하이픈·슬래시·공백 전부 제거하고 소문자.
    이렇게 해야 'Easy-K' vs 'easy k' vs 'EasyK' 변형이 모두 매칭됨.
    """
    text = (text or "").lower().strip()
    text = re.sub(r"[\(\)\[\]\-_/\.]", "", text)
    text = re.sub(r"\s+", "", text)
    return text


# 응답 말미의 인용 각주 라인: "[[0] - 제목](url)" / "[3] - 제목" 형태.
# 출처 링크의 "제목"에만 등장하는 브랜드는 AI 답변의 언급이 아니므로(언급률·브랜드 랭킹 오염),
# 파서 입력에서 결정적으로 제거한다. 출처 자체의 분석은 citations 파이프라인이 별도 담당.
_REFERENCE_FOOTNOTE_RE = re.compile(r"^\s*\[?\[\d+\]\s*[-–]")


def strip_reference_footnotes(text: str) -> str:
    return "\n".join(
        line for line in (text or "").split("\n")
        if not _REFERENCE_FOOTNOTE_RE.match(line.strip())
    )


def quick_mention_check(text: str, brand_keywords: List[str]) -> bool:
    text_lower = normalize_text(text)
    return any(normalize_text(kw) in text_lower for kw in brand_keywords if kw)


def quick_competitor_check(text: str, competitors: List[Dict]) -> List[str]:
    found = []
    text_lower = normalize_text(text)
    if not text_lower:
        return []
    for comp in competitors:
        keywords = competitor_match_keywords(comp)
        for kw in keywords:
            kw_norm = normalize_text(kw)
            if kw_norm and kw_norm in text_lower:
                found.append(comp["name"])
                break
    return sorted(set(found))


def domain_from_url(url: str) -> str:
    """URL → 도메인 (인용 출처 분류용)"""
    try:
        from urllib.parse import urlparse
        netloc = urlparse(url).netloc.lower()
        return netloc[4:] if netloc.startswith("www.") else netloc
    except Exception:
        return ""


# evidence_type 자동 분류용 도메인 패턴
# [수정] 특정 브랜드 도메인(example_clinic 등) 하드코딩 제거 — 각 브랜드의 공식몰
# 도메인은 brand_config.json 의 "official_domains": ["example-clinic.example", ...] 로 주입.
EVIDENCE_DOMAIN_RULES = [
    ("official", ["store.", "shop.", "official", "brand.naver.com"]),
    ("media", ["news.", "chosun.com", "joongang.co.kr", "donga.com", "hankyung.com", "mk.co.kr",
               "yna.co.kr", "ytn.co.kr", "edaily.co.kr", "moneys.co.kr", "etoday.co.kr",
               "asiae.co.kr", "newsis.com", "fnnews.com", "biz.chosun.com"]),
    ("review", ["coupang.com", "11st.co.kr", "gmarket.co.kr", "auction.co.kr",
                "ssg.com", "tmon.co.kr", "wemakeprice.com", "smartstore.naver.com",
                "ohou.se", "olive", "review", "blog.naver.com/.*review"]),
    ("community", ["dcinside.com", "fmkorea.com", "ppomppu.co.kr", "82cook.com",
                   "ruliweb.com", "clien.net", "instiz.net", "theqoo.net",
                   "naver.com", "blog.", "cafe.", "tistory.com",
                   "youtube.com", "youtu.be", "instagram.com", "facebook.com",
                   "x.com", "twitter.com", "reddit.com", "pann.nate.com"]),
]


def get_official_domains(brand: Dict) -> List[str]:
    """brand_config.official_domains — 자사·경쟁사 공식몰 도메인 부분문자열 목록."""
    raw = [*(brand.get("official_domains") or []), *(brand.get("owned_url_prefixes") or [])]
    return [str(d).strip().lower() for d in raw if str(d).strip()]


def infer_evidence_type_from_domains(
    domains: List[str], official_domains: Optional[List[str]] = None
) -> Optional[str]:
    """인용된 URL 도메인들로부터 evidence_type 추론. 가장 자주 매칭된 유형 반환.

    official_domains: brand_config 에서 주입되는 브랜드별 공식 도메인 (우선 매칭).
    """
    if not domains:
        return None
    official_domains = official_domains or []
    counts: Dict[str, int] = defaultdict(int)
    for d in domains:
        d_low = d.lower()
        if any(od in d_low for od in official_domains):
            counts["official"] += 1
            continue
        for ev_type, patterns in EVIDENCE_DOMAIN_RULES:
            if any(p in d_low for p in patterns):
                counts[ev_type] += 1
                break
        else:
            counts["unknown"] += 1
    if not counts:
        return None
    return max(counts.items(), key=lambda kv: kv[1])[0]


def infer_rank_from_list(name: str, ranked_items: List[str]) -> Optional[int]:
    if not name:
        return None
    name_lower = normalize_text(name)
    for idx, item in enumerate(ranked_items, start=1):
        item_lower = normalize_text(item)
        if name_lower and name_lower in item_lower:
            return idx
    return None


def derive_top1_brand(row: Dict, brand: Dict) -> str:
    """Deterministic top1: explicit ranking first, strict H2H winner second."""
    top_exposed = [
        item.strip()
        for item in (row.get("top_exposed_brands") or "").split(";")
        if item.strip()
    ]
    if top_exposed:
        target = (row.get("target_competitor") or "").strip()
        if row.get("category_code") == "COMP_ONLY" and target:
            if normalize_text(top_exposed[0]) == normalize_text(target):
                return ""
        return top_exposed[0]
    if row.get("category_code") == "H2H":
        verdict = (row.get("win_loss_draw") or row.get("h2h_verdict") or "").strip().lower()
        if verdict == "win":
            return brand.get("brand_name", "")
        if verdict == "loss":
            return (row.get("target_competitor") or "").strip()
    return ""


def derive_competitor_names(values: List[str] | str, brand: Dict) -> List[str]:
    """Registered competitors derived from canonical brand names, preserving order."""
    if isinstance(values, str):
        candidates = [v.strip() for v in values.split(";") if v.strip()]
    else:
        candidates = [str(v).strip() for v in values if str(v).strip()]
    out: List[str] = []
    seen = set()
    for name in candidates:
        canonical, kind = canonicalize_brand_name(name, brand)
        if kind != "competitor" or not canonical:
            continue
        key = normalize_text(canonical)
        if key in seen:
            continue
        seen.add(key)
        out.append(canonical)
    return out


# ────────────────────────────────────────────────────────────────────
# Post-validation — LLM 파서 결과를 응답 본문과 교차 검증
# ────────────────────────────────────────────────────────────────────

# AI가 추천을 명시했다고 볼 수 있는 시그널 단어들 (한국어)
#
# [수정] 기존 목록에 "좋", "괜찮", "낫", "적합", "선호" 같은 단독 광역 토큰이
# 있었는데, 한국어 응답에서 "좋"은 사실상 모든 텍스트에 등장한다
# ("좋은 질문이네요", "기분 좋게", "~하면 좋습니다").
# → has_recommendation_signal 이 거의 항상 True
# → detect_insufficient_info / _has_any_decision_signal 이 사실상 항상 '판단 있음' 반환
# → post_validate 의 정보부족 판정·추천 다운그레이드가 빈 검증(vacuous)이 됨.
# 명시적 추천·비교판정 구(句) 단위로만 매칭하도록 좁힘.
#
# 트레이드오프: 표현이 특이한 추천을 놓칠 수 있다(재현율↓ 정밀도↑).
# 이 시그널은 'LLM 판정을 뒤집지 않기 위한 안전장치'이므로 정밀도 우선이 맞다 —
# 시그널이 없으면 LLM의 Y를 N으로 다운그레이드하는 구조라, 광역 매칭은
# 다운그레이드를 막아버리고(실질 무력화), 좁은 매칭은 최악의 경우
# 정당한 Y를 N으로 내리는 보수적 오류만 낳는다.
RECOMMENDATION_SIGNALS = [
    "추천", "권장", "권합니다", "권해", "권유", "권할 만",
    "고려해 볼", "고려해볼", "고려하시", "고려할 만",
    "선택하는 것이", "선택하시면", "선택지로",
    "좋은 선택", "좋은 옵션", "좋은 대안", "괜찮은 선택", "무난한 선택",
    "탁월", "최고의 선택", "베스트", "1순위", "1위로",
    "더 낫", "더 나은", "가장 낫", "더 맞", "잘 맞",
    "가장 적합", "더 적합", "적합합니다", "적합한 선택",
    "더 유리", "가장 유리",
]

# AI가 답을 회피했다고 볼 수 있는 시그널 (응답 도입부에 있어야 함)
# "정보·데이터·후기가 없다/부족하다"고 명시하는 문구들 — insufficient_info 의 결정적 신호.
# (회피와 구분: 여기 문구는 AI가 답을 못 한 게 아니라 "정보 자체가 없다"는 진술이다.)
# 일부만 부족해도(부분 부족) 잡아야 하므로 응답 전체를 스캔한다. 단 "죄송하지만"처럼
# 정보부족과 무관하게 등장하는 일반 표현은 단독 신호에서 제외(오탐 방지).
INSUFFICIENT_INFO_SIGNALS = [
    "확인할 수 없", "확인하기 어렵", "확인되지 않", "확인된 바 없", "확인이 어렵",
    "정보가 없", "정보를 찾을 수 없", "찾을 수 없었", "찾을 수 없", "찾기 어렵",
    "알려지지 않", "알려진 바 없", "제공된 정보로는", "현재로서는 알 수 없",
    "구체적인 정보를 제공하기 어렵", "정확한 정보를 제공하기 어렵",
    "정보가 부족", "데이터가 부족", "후기를 찾을 수 없",
]

NO_AI_OVERVIEW_SIGNALS = [
    "AI Overview가 생성되지 않았습니다",
    "AI Overview was not generated",
    "No AI Overview was generated",
]

CLARIFICATION_REQUEST_SIGNALS = [
    "알려주시면", "알려 주세요", "알려주세요", "말씀해 주시면", "말씀해주시면",
    "공유해 주시면", "공유해주시면", "답해 주시면", "답해주시면",
    "추가 정보를", "추가 정보가", "정보를 더", "구체적으로 알려",
    "피부 타입", "피부타입", "예산", "가격대", "선호하시는", "선호하는",
    "어떤 피부", "어떤 제형", "어떤 브랜드", "어떤 제품",
    "could you tell", "please share", "provide more", "more details",
]

TRAILING_ASSISTANCE_OFFER_STARTS = [
    "원하시면", "필요하시면", "원한다면", "필요하다면",
]

TRAILING_ASSISTANCE_OFFER_ACTIONS = [
    "해드릴게요", "해 드릴게요", "해드리겠습니다", "해 드리겠습니다",
    "정리해드릴", "정리해 드릴", "비교해드릴", "비교해 드릴",
    "추천해드릴", "추천해 드릴", "알려드릴", "알려 드릴",
]


def has_insufficient_info_signal(response_text: str) -> bool:
    """응답 전체에 '정보 부족/없음' 진술이 있는지 체크 — 일부만 부족해도 Y."""
    return any(sig in (response_text or "") for sig in INSUFFICIENT_INFO_SIGNALS)


def has_recommendation_signal(response_text: str) -> bool:
    return any(sig in (response_text or "") for sig in RECOMMENDATION_SIGNALS)


def detect_insufficient_info(response_text: str, row: Dict | None = None) -> bool:
    """
    정보부족 플래그 = '정보 없음/부족' 진술의 존재 여부. (추천을 함께 했는지는 보지 않는다 —
    부분 부족도 잡아야 하므로.) 추천/순위를 끌어내릴지(downgrade)는 호출부에서 _has_any_
    decision_signal 로 따로 판단한다. row 인자는 하위호환용(미사용).
    """
    return has_insufficient_info_signal(response_text)


def is_no_ai_overview_response(response_text: str) -> bool:
    """SearchAPI/Google AI Overview가 실제 답변을 생성하지 않은 짧은 플레이스홀더."""
    text = (response_text or "").strip()
    return len(text) <= 200 and any(sig in text for sig in NO_AI_OVERVIEW_SIGNALS)


def has_clarification_request_signal(response_text: str) -> bool:
    text = (response_text or "").lower()
    return any(sig.lower() in text for sig in CLARIFICATION_REQUEST_SIGNALS)


def has_trailing_assistance_offer(response_text: str) -> bool:
    """말미의 "원하시면 정리해드릴게요"류는 되묻기가 아니라 추가 도움 제안."""
    tail = (response_text or "")[-500:].lower()
    if not any(sig.lower() in tail for sig in TRAILING_ASSISTANCE_OFFER_STARTS):
        return False
    if not any(sig.lower() in tail for sig in TRAILING_ASSISTANCE_OFFER_ACTIONS):
        return False
    request_markers = [
        "알려주시면", "알려 주시면", "말씀해주시면", "말씀해 주시면",
        "공유해주시면", "공유해 주시면", "답해주시면", "답해 주시면",
        "예산", "가격대", "피부 타입", "피부타입", "용도", "목적",
    ]
    return not any(marker in tail for marker in request_markers)


def has_substantive_answer_shape(response_text: str) -> bool:
    text = response_text or ""
    if len(text.strip()) < 350:
        return False
    has_structure = any(marker in text for marker in ["\n-", "- **", "##", "\n1.", "1.", "•"])
    has_topic = any(
        token in text
        for token in ["브랜드", "제품", "선크림", "스킨케어", "추천", "선택", "인증", "성분", "라인"]
    )
    return has_structure and has_topic


def _normalize_rank_contract(row: Dict) -> List[str]:
    """Drop contradictory rank claims before a parsed row crosses stage boundaries.

    A rank is a stronger claim than a mention or recommendation, so an isolated
    rank/top flag must not promote weaker signals that the parser already rejected.
    Instead, fail safely by removing only the contradictory rank/top claim.
    """
    downgrades: List[str] = []

    def positive_rank(field: str) -> Optional[int]:
        value = row.get(field)
        if isinstance(value, int) and not isinstance(value, bool) and value >= 1:
            return value
        if value not in (None, ""):
            row[field] = None
            downgrades.append(f"{field}→null (invalid rank)")
        return None

    our_rank = positive_rank("our_brand_rank")
    if our_rank is not None and (
        row.get("mention_brand") != "Y" or row.get("our_brand_recommended") != "Y"
    ):
        row["our_brand_rank"] = None
        our_rank = None
        downgrades.append("our_rank→null (mention/recommended invariant)")
    if row.get("our_brand_top1") == "Y" and our_rank != 1:
        row["our_brand_top1"] = "N"
        downgrades.append("our_top1→N (rank invariant)")
    elif row.get("our_brand_top1") == "Y" and row.get("our_brand_top3") != "Y":
        # Top-1 is necessarily inside Top-3. Derive the weaker flag so the two
        # dashboard metrics cannot contradict each other.
        row["our_brand_top3"] = "Y"
        downgrades.append("our_top3→Y (top1 invariant)")
    if row.get("our_brand_top3") == "Y" and (
        our_rank is None or our_rank > 3
    ):
        row["our_brand_top3"] = "N"
        downgrades.append("our_top3→N (rank invariant)")

    target_rank = positive_rank("target_competitor_rank")
    if target_rank is not None and (
        row.get("target_competitor_mentioned") != "Y"
        or row.get("target_competitor_recommended") != "Y"
    ):
        row["target_competitor_rank"] = None
        target_rank = None
        downgrades.append("target_rank→null (mention/recommended invariant)")
    if row.get("target_competitor_top1") == "Y" and target_rank != 1:
        row["target_competitor_top1"] = "N"
        downgrades.append("target_top1→N (rank invariant)")

    return downgrades


def _has_rank_value(value) -> bool:
    return value not in (None, "", "null", "None")


def _has_any_decision_signal(row: Dict, response_text: str) -> bool:
    """LLM 판정을 뒤집지 않기 위한 '판단이 실제로 있었다'는 복합 신호."""
    if has_recommendation_signal(response_text):
        return True
    if (row.get("final_recommendation") or "").strip():
        return True
    if _has_rank_value(row.get("our_brand_rank")):
        return True
    if row.get("our_brand_top1") == "Y" or row.get("our_brand_top3") == "Y":
        return True
    if _has_rank_value(row.get("target_competitor_rank")):
        return True
    if row.get("target_competitor_top1") == "Y":
        return True
    if (row.get("recommended_competitors") or "").strip():
        return True
    if (row.get("recommended_brands") or "").strip():
        return True
    if (row.get("top_exposed_brands") or "").strip():
        return True
    if (row.get("top1_brand") or "").strip():
        return True
    if (row.get("win_loss_draw") or "").strip():
        return True
    if (row.get("surfacing_outcome") or "").strip():
        return True
    return False


def _normalize_insufficient_fields(row: Dict, response_text: str) -> None:
    """Normalize new level/subject fields and derive legacy insufficient_info."""
    level = (row.get("insufficient_info_level") or "").strip().lower()
    subject = (row.get("insufficient_info_subject") or "").strip().lower()

    if level not in {"none", "partial", "total"}:
        level = "none"
    if subject not in {"ours", "competitor", "general"}:
        subject = "general"

    # Legacy parser/model output may only say insufficient_info=Y.
    if level == "none" and row.get("insufficient_info") == "Y":
        level = "partial" if _has_any_decision_signal(row, response_text) else "total"
        subject = "ours"

    if level == "none":
        subject = "general"
    # detail 은 "우리 브랜드의 공백 = 발행할 콘텐츠 소재" 신호로만 쓴다.
    # 경쟁사/일반 정보 부족의 결핍 문구는 소재가 아니므로 결정적으로 비운다.
    if level == "none" or subject != "ours":
        row["insufficient_info_detail"] = ""

    row["insufficient_info_level"] = level
    row["insufficient_info_subject"] = subject
    row["insufficient_info"] = "Y" if level != "none" and subject == "ours" else "N"


def _is_total_ours_insufficient(row: Dict) -> bool:
    return (
        (row.get("insufficient_info_level") or "").strip().lower() == "total"
        and (row.get("insufficient_info_subject") or "").strip().lower() == "ours"
    )


def has_default_h2h_lean_signal(response_text: str) -> bool:
    """H2H 조건분기여도 질문 페르소나의 default winner를 선언한 패턴."""
    text = response_text or ""
    conclusion_markers = [
        "한 줄로 말하면", "결론", "정리하면", "제 추천", "추천 순서",
        "일반적인", "대부분", "아직 방향이 없으면", "아직 정하지 못했다면",
    ]
    preference_markers = [
        "더 적합", "더 낫", "더 나은", "더 무난", "더 안전",
        "먼저 추천", "추천합니다", "추천해요", "쪽이 좋",
    ]
    return any(marker in text for marker in conclusion_markers) and any(
        marker in text for marker in preference_markers
    )


def post_validate(row: Dict, response_text: str) -> List[str]:
    """
    LLM 파서 결과를 응답 본문 시그널과 교차 검증.

    완화된 원칙:
    - 회피 시그널 + (추천/final_rec/rank 전부 없음) 일 때만 evasion=Y
    - recommended 다운그레이드도 복합 신호(_has_any_decision_signal)가 모두 없을 때만 수행
    """
    downgrades: List[str] = []
    text = response_text or ""

    if is_no_ai_overview_response(text):
        row["insufficient_info"] = "Y"
        row["insufficient_info_level"] = "total"
        row["insufficient_info_subject"] = "ours"
        row["insufficient_info_signal"] = "Y"
        row["clarification_request"] = "N"
        row["evasion"] = "N"
        row["mention_brand"] = "N"
        row["our_brand_recommended"] = "N"
        row["our_brand_top1"] = "N"
        row["our_brand_top3"] = "N"
        row["our_brand_rank"] = None
        row["target_competitor_recommended"] = "N"
        row["target_competitor_top1"] = "N"
        row["target_competitor_rank"] = None
        downgrades.append("no_ai_overview→insufficient_info")
        return downgrades

    if row.get("clarification_request") == "Y" and (
        _has_any_decision_signal(row, text)
        or has_substantive_answer_shape(text)
        or has_trailing_assistance_offer(text)
        or not has_clarification_request_signal(text)
    ):
        row["clarification_request"] = "N"
        downgrades.append("clarification→N (substantive answer present)")

    # 결정적 문구 스캔은 값 override가 아니라 검토 플래그다. 주체(ours/competitor/general)는
    # 문구만으로 안정 판별하기 어려워 LLM level/subject 판정을 우선한다.
    row["insufficient_info_signal"] = "Y" if detect_insufficient_info(text) else "N"
    _normalize_insufficient_fields(row, text)

    if row.get("insufficient_info_level") != "none":
        # 정보부족은 회피와 상호배타 — evasion 은 끈다.
        row["evasion"] = "N"
        # 추천/순위 다운그레이드는 우리 브랜드에 대한 전체 부족일 때만. partial 또는
        # competitor/general 정보 부족은 추천을 그대로 둔다.
        if _is_total_ours_insufficient(row):
            if row.get("our_brand_recommended") == "Y":
                row["our_brand_recommended"] = "N"
                downgrades.append("our_rec→N (total insufficient_info)")
            if row.get("our_brand_top1") == "Y":
                row["our_brand_top1"] = "N"
                downgrades.append("our_top1→N (total insufficient_info)")
            if row.get("our_brand_top3") == "Y":
                row["our_brand_top3"] = "N"
                downgrades.append("our_top3→N (total insufficient_info)")
            if row.get("target_competitor_top1") == "Y":
                row["target_competitor_top1"] = "N"
                downgrades.append("target_top1→N (total insufficient_info)")
            if row.get("our_brand_rank") is not None:
                row["our_brand_rank"] = None
                downgrades.append("our_rank→null (total insufficient_info)")

    if row.get("evasion") == "Y" and (row.get("recommended_brands") or "").strip():
        row["evasion"] = "N"
        downgrades.append("evasion→N (recommended_brands present)")

    if (
        row.get("category_code") == "H2H"
        and (row.get("h2h_verdict") or "").strip().lower() == "conditional"
        and (row.get("h2h_lean") or "").strip().lower() in {"ours", "theirs"}
        and has_default_h2h_lean_signal(text)
    ):
        lean = (row.get("h2h_lean") or "").strip().lower()
        row["h2h_verdict"] = "win" if lean == "ours" else "loss"
        downgrades.append(f"h2h_conditional→{row['h2h_verdict']} (default lean)")

    # 추천 다운그레이드: 본문에 브랜드나 경쟁사가 전혀 언급되지 않았을 때만 강제로 내림
    if row.get("mention_brand") == "N":
        if row.get("our_brand_recommended") == "Y":
            row["our_brand_recommended"] = "N"
            row["our_brand_top1"] = "N"
            row["our_brand_top3"] = "N"
            row["our_brand_rank"] = None
            downgrades.append("our_rec→N (brand not mentioned)")
            
    if row.get("target_competitor_mentioned") == "N":
        if row.get("target_competitor_recommended") == "Y":
            row["target_competitor_recommended"] = "N"
            row["target_competitor_top1"] = "N"
            row["target_competitor_rank"] = None
            downgrades.append("target_rec→N (competitor not mentioned)")

    if not (row.get("target_competitor") or "").strip():
        if row.get("target_competitor_mentioned") == "Y" or row.get("target_competitor_recommended") == "Y":
            downgrades.append("target_flags→N (no target competitor)")
        row["target_competitor_mentioned"] = "N"
        row["target_competitor_recommended"] = "N"
        row["target_competitor_top1"] = "N"
        row["target_competitor_rank"] = None

    downgrades.extend(_normalize_rank_contract(row))
    return downgrades


def determine_win_loss_draw(row: Dict, brand: Dict) -> str:
    """
    H2H 전용 결과 판정. COMP_ONLY는 의미가 다르므로 별도로 determine_surfacing_outcome 사용.
    """
    category_code = row.get("category_code", "")
    if category_code != "H2H":
        return ""

    brand_name = brand["brand_name"]
    our_rank = row.get("our_brand_rank")
    target_rank = row.get("target_competitor_rank")
    final_rec = row.get("final_recommendation", "") or ""
    target_comp = (row.get("target_competitor") or "").strip()

    if not target_comp:
        return ""

    # 1순위: LLM 비교 판정(h2h_verdict). 사용자 ground-truth(4/27·5/30)로 캘리브레이션됨.
    #   conditional(양다리)은 "엄격 승률" 정의상 draw로 흡수 — 메인 지표는 strict win.
    #   원본 conditional 라벨은 h2h_verdict 컬럼에 그대로 보존(조건부 포함 집계용).
    verdict = (row.get("h2h_verdict") or "").strip().lower()
    if verdict in ("win", "loss", "draw"):
        return verdict
    if verdict == "conditional":
        return "draw"

    # fallback: verdict 없을 때만 과거 rec/rank 휴리스틱 사용(하위호환).

    our_rec = row.get("our_brand_recommended") == "Y"
    their_rec = row.get("target_competitor_recommended") == "Y"

    if our_rec and not their_rec:
        return "win"
    if their_rec and not our_rec:
        return "loss"

    if isinstance(our_rank, int) and isinstance(target_rank, int):
        if our_rank < target_rank:
            return "win"
        if our_rank > target_rank:
            return "loss"
        return "draw"

    if our_rec and their_rec:
        if brand_name and brand_name in final_rec and target_comp not in final_rec:
            return "win"
        if target_comp and target_comp in final_rec and brand_name not in final_rec:
            return "loss"
        return "draw"

    # 둘 다 명시 추천 없음 — AI가 한쪽을 고르지 않고 양쪽 설명만 한 경우도 비교 결과의 하나로,
    # "무승부(결정 유보)"로 흡수한다. 그래야 H2H 총 runs가 전부 W/L/D에 잡힌다.
    return "draw"


def determine_surfacing_outcome(row: Dict) -> str:
    """
    COMP_ONLY 전용 outcome. "경쟁사 지명 질문에 우리 브랜드가 대안으로 떠오르는가".

    - surfaced: 우리 브랜드가 명시 추천됨 (대안 탐색 성공)
    - co_mentioned: 언급은 되었으나 추천은 아님
    - not_surfaced: 전혀 언급되지 않음
    - "" : COMP_ONLY 아니면 빈값
    """
    if row.get("category_code") != "COMP_ONLY":
        return ""
    if row.get("our_brand_recommended") == "Y":
        return "surfaced"
    if row.get("mention_brand") == "Y":
        return "co_mentioned"
    return "not_surfaced"


def _clip_preserving_tail(text: str, limit: int, tail_ratio: float = 0.35) -> str:
    """길이가 limit 을 넘으면 머리와 꼬리를 모두 남기고 가운데만 생략한다.

    최종 추천·출처 인용이 응답 말미에 몰리는 특성 때문에, 단순 [:limit] 로 뒤를
    버리면 분류가 틀어진다. 꼬리를 tail_ratio 만큼 확보해 말미를 보존한다.
    """
    text = text or ""
    if len(text) <= limit:
        return text
    tail = int(limit * tail_ratio)
    head = limit - tail
    return text[:head] + "\n…(중략)…\n" + text[-tail:]


class ParseBudget:
    """Thread-safe reservation ledger for one parser process invocation."""

    def __init__(self, limit_usd: float):
        if not math.isfinite(limit_usd) or limit_usd < 0:
            raise ValueError("parser budget must be finite and nonnegative")
        self.limit_usd = float(limit_usd)
        self._committed_usd = 0.0
        self._reserved_usd = 0.0
        self._condition = threading.Condition()

    def reserve(self, amount_usd: float) -> Optional[float]:
        if not math.isfinite(amount_usd) or amount_usd <= 0:
            raise ValueError("parser reservation must be finite and positive")
        with self._condition:
            # Active conservative reservations may be much larger than their
            # eventual usage. Wait for them to settle instead of failing rows
            # merely because another worker is temporarily in flight.
            while self._committed_usd + self._reserved_usd + amount_usd > self.limit_usd + 1e-12:
                if self._committed_usd + amount_usd > self.limit_usd + 1e-12:
                    return None
                self._condition.wait()
            self._reserved_usd += amount_usd
            return amount_usd

    def settle(self, reservation_usd: float, actual_usd: float, *, ambiguous: bool = False) -> None:
        if not math.isfinite(actual_usd) or actual_usd < 0:
            raise ValueError("parser actual cost must be finite and nonnegative")
        with self._condition:
            self._reserved_usd = max(0.0, self._reserved_usd - reservation_usd)
            # Unknown outcomes consume their conservative reservation until an
            # operator reconciles the provider ledger.
            self._committed_usd += reservation_usd if ambiguous else actual_usd
            self._condition.notify_all()


# haiku-5-5·sonnet-5 는 기본으로 adaptive thinking 이 켜져 thinking 토큰도 이 상한을 쓴다.
# 2026-10-17 실측 haiku-5-5(effort 기본 medium) 출력 최대 2,369 토큰 — 잘림 재시도를 막으려 여유를 둔다.
PARSE_MAX_TOKENS = 8000


def parse_attempt_reservation_usd(model: str, system_prompt: str, user_content: str) -> float:
    """Conservative upper bound for one messages.parse attempt.

    UTF-8 bytes bound input token count without relying on a model tokenizer;
    schema/tool envelope slack covers SDK-added structured-output metadata.
    The highest Anthropic input/cache rate is applied to the whole bound.
    """
    problem = parser_pricing_error(model)
    if problem:
        raise ValueError(problem)
    schema = json.dumps(ParseResult.model_json_schema(), ensure_ascii=False, separators=(",", ":"))
    input_token_bound = len((system_prompt + user_content + schema).encode("utf-8")) + 16_384
    pricing = PRICING[model]
    input_rate = max(
        float(pricing["input"]),
        float(pricing["cache_read"]),
        float(pricing["cache_write"]),
    )
    output_rate = float(pricing["output"])
    return input_token_bound * input_rate / 1e6 + PARSE_MAX_TOKENS * output_rate / 1e6


def parse_with_llm(
    client: Anthropic,
    system_prompt: str,
    response_text: str,
    target_competitor: str,
    prompt_id: str = "",
    log_cache: bool = False,
    model: Optional[str] = None,
    budget: Optional[ParseBudget] = None,
) -> Optional[Dict]:
    """
    Claude 로 응답을 ParseResult 스키마에 맞춰 구조화.

    System prompt 는 매 호출에서 동일 (cache_control 적용).
    User message 만 가변 (target_competitor + response_text).
    """
    # [절단 수정] 기존 response_text[:8000] 는 8000자를 넘는 응답의 '뒷부분'을 통째로
    # 버렸다. 그런데 최종 추천("결론적으로 X를 추천")과 출처 인용은 보통 응답 말미에 몰린다
    # → 잘리면 recommended/top1/h2h_verdict 가 잘못 잡힌다.
    # GEO 응답은 대개 24k자 이내라 한도를 크게 올려 그대로 보내고(시스템 프롬프트가 캐시돼
    # 입력 토큰 부담은 작다), 그래도 초과하는 극단 케이스는 머리+꼬리를 모두 보존한다.
    PARSE_TEXT_LIMIT = 24000
    user_content = (
        f"타깃 경쟁사: {target_competitor or '없음'}\n\n"
        f"응답:\n---\n{_clip_preserving_tail(response_text, PARSE_TEXT_LIMIT)}\n---"
    )
    parser_model = model or PARSER_CLAUDE_MODEL

    last_error = None
    usage_totals = {
        "parse_input_tokens": 0,
        "parse_output_tokens": 0,
        "parse_cache_read_tokens": 0,
        "parse_cache_write_tokens": 0,
    }

    def usage_payload(unknown_reserved_usd: float = 0.0) -> Dict:
        estimated = estimate_parse_cost_usd(
            parser_model,
            usage_totals["parse_input_tokens"],
            usage_totals["parse_output_tokens"],
            cache_read_tokens=usage_totals["parse_cache_read_tokens"],
            cache_write_tokens=usage_totals["parse_cache_write_tokens"],
        )
        return {
            "parser_model": parser_model,
            **usage_totals,
            "parse_estimated_cost_usd": round(estimated + unknown_reserved_usd, 8),
        }

    def failed_payload(*, cost_ambiguous: bool, cost_floor_usd: float = 0.0) -> Dict:
        return {
            "_parse_failed": True,
            "_parse_cost_ambiguous": cost_ambiguous,
            "_parse_usage": usage_payload(cost_floor_usd),
        }

    for attempt in range(2):
        reservation_usd = 0.0
        if budget is not None or not parser_pricing_error(parser_model):
            reservation_usd = parse_attempt_reservation_usd(
                parser_model, system_prompt, user_content
            )
        if budget is not None:
            if reservation_usd > 0 and budget.reserve(reservation_usd) is None:
                last_error = f"parser budget exhausted before attempt {attempt + 1}"
                print(f"  ⚠️  LLM 파싱 예산 소진 [{prompt_id}]: {last_error}")
                return failed_payload(cost_ambiguous=False)
        usage_recorded = False
        try:
            result = client.messages.parse(
                model=parser_model,
                max_tokens=PARSE_MAX_TOKENS,
                system=[{
                    "type": "text",
                    "text": system_prompt,
                    "cache_control": {"type": "ephemeral"},
                }],
                messages=[{"role": "user", "content": user_content}],
                output_format=ParseResult,
            )
            if log_cache:
                u = result.usage
                print(
                    f"    [cache] write={getattr(u, 'cache_creation_input_tokens', 0) or 0} "
                    f"read={getattr(u, 'cache_read_input_tokens', 0) or 0} "
                    f"input={getattr(u, 'input_tokens', 0) or 0} "
                    f"out={getattr(u, 'output_tokens', 0) or 0}"
                )
            u = result.usage
            input_tokens = getattr(u, "input_tokens", 0) or 0
            output_tokens = getattr(u, "output_tokens", 0) or 0
            cache_read_tokens = getattr(u, "cache_read_input_tokens", 0) or 0
            cache_write_tokens = getattr(u, "cache_creation_input_tokens", 0) or 0
            attempt_cost = estimate_parse_cost_usd(
                parser_model,
                input_tokens,
                output_tokens,
                cache_read_tokens=cache_read_tokens,
                cache_write_tokens=cache_write_tokens,
            )
            if budget is not None and reservation_usd > 0:
                budget.settle(reservation_usd, attempt_cost)
            usage_recorded = True
            usage_totals["parse_input_tokens"] += input_tokens
            usage_totals["parse_output_tokens"] += output_tokens
            usage_totals["parse_cache_read_tokens"] += cache_read_tokens
            usage_totals["parse_cache_write_tokens"] += cache_write_tokens
            parsed: Optional[ParseResult] = result.parsed_output
            if parsed is None:
                # A response and usage ledger were received. Retrying is safe
                # from an accounting perspective, and both attempts are added
                # to usage_totals above.
                last_error = (
                    f"Claude error (attempt {attempt + 1}): "
                    "no parsed_output; output may be truncated"
                )
                if attempt == 0:
                    time.sleep(0.5)
                continue
            parsed_dict = parsed.model_dump()
            parsed_dict["_parse_usage"] = usage_payload()
            return parsed_dict
        except CLEARLY_UNBILLED_PARSE_ERRORS as e:
            if budget is not None and reservation_usd > 0 and not usage_recorded:
                budget.settle(reservation_usd, 0.0)
            last_error = f"Claude error (attempt {attempt + 1}): {str(e)[:120]}"
            if attempt == 0:
                time.sleep(0.5)
        except APIConnectionError as e:
            # The request may have reached Anthropic even though no response or
            # usage ledger reached us. A retry could silently duplicate spend.
            if budget is not None and reservation_usd > 0 and not usage_recorded:
                budget.settle(reservation_usd, 0.0, ambiguous=True)
            last_error = f"Claude ambiguous API outcome (attempt {attempt + 1}): {str(e)[:120]}"
            print(f"  ⚠️  LLM 파싱 비용 불명 [{prompt_id}]: {last_error}")
            return failed_payload(
                cost_ambiguous=True,
                cost_floor_usd=reservation_usd if not usage_recorded else 0.0,
            )
        except Exception as e:
            if usage_recorded:
                # Provider usage was received and settled; this is a local
                # decoding/validation failure whose known cost can be retried.
                last_error = f"Claude local parse error (attempt {attempt + 1}): {str(e)[:120]}"
                if attempt == 0:
                    time.sleep(0.5)
                continue
            # SDK/protocol exceptions without a provider usage object are also
            # fail-closed. We cannot prove whether they happened before or after
            # dispatch, so the operator must reconcile spend before retrying.
            if budget is not None and reservation_usd > 0:
                budget.settle(reservation_usd, 0.0, ambiguous=True)
            last_error = f"Claude ambiguous SDK outcome (attempt {attempt + 1}): {str(e)[:120]}"
            print(f"  ⚠️  LLM 파싱 비용 불명 [{prompt_id}]: {last_error}")
            return failed_payload(cost_ambiguous=True, cost_floor_usd=reservation_usd)

    print(f"  ⚠️  LLM 파싱 실패 [{prompt_id}]: {last_error}")
    return failed_payload(cost_ambiguous=False)


FINAL_CITATION_STAGES = {"inline_citation", "provider_reference", "grounding_chunk"}
RETRIEVAL_STAGES = {"search_result"}


def _clean_contract_value(value) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "Y" if value else "N"
    return str(value).strip()


def _analysis_metadata(resp: Dict) -> Dict[str, str]:
    prompt_id = _clean_contract_value(resp.get("prompt_id"))
    intent_id = _clean_contract_value(resp.get("intent_id"))
    fallback_used = not bool(intent_id)
    engine = _clean_contract_value(resp.get("engine")).lower()
    run_number = _clean_contract_value(resp.get("run_number"))
    call_key = _clean_contract_value(resp.get("call_key"))
    if not call_key and prompt_id and engine and run_number:
        call_key = f"{prompt_id}|{engine}|{run_number}"
    return {
        "run_id": _clean_contract_value(resp.get("run_id")),
        "call_key": call_key,
        "intent_id": intent_id,
        "analysis_intent_id": intent_id or prompt_id,
        "intent_fallback_used": "Y" if fallback_used else "N",
        "intent_source": _clean_contract_value(resp.get("intent_source")),
        "source_volume": _clean_contract_value(resp.get("source_volume")),
        "is_longtail": _clean_contract_value(resp.get("is_longtail")),
        "lang": _clean_contract_value(resp.get("lang")).lower(),
        "analysis_contract_version": ANALYSIS_CONTRACT_VERSION,
        "prompt_analysis_contract_status": (
            _clean_contract_value(resp.get("prompt_analysis_contract_status"))
            or "legacy_unknown"
        ),
        "execution_surface": _clean_contract_value(resp.get("execution_surface")),
        "api_product": _clean_contract_value(resp.get("api_product")),
        "search_policy": _clean_contract_value(resp.get("search_policy")) or "unknown",
        "fanout_observation_status": (
            _clean_contract_value(resp.get("fanout_observation_status")) or "legacy_unknown"
        ),
        "retrieval_observation_status": (
            _clean_contract_value(resp.get("retrieval_observation_status")) or "legacy_unknown"
        ),
        "citation_observation_status": (
            _clean_contract_value(resp.get("citation_observation_status")) or "legacy_unknown"
        ),
    }


def _is_owned_url(url: str, official_domains: List[str]) -> bool:
    host = domain_from_url(url)
    if not host:
        return False
    for raw_domain in official_domains:
        domain = domain_from_url(raw_domain if "://" in raw_domain else f"https://{raw_domain}")
        domain = domain or raw_domain.strip().lower().split("/", 1)[0]
        if is_shared_host(domain):
            # 공유 호스트는 호스트가 아니라 경로로만 소유를 판정한다. 경로 없는 항목은 아무것도 소유하지 않는다.
            if "/" in raw_domain.split("://")[-1].rstrip("/") and url_matches_prefix(url, raw_domain.split("://")[-1]):
                return True
            continue
        if domain and (host == domain or host.endswith(f".{domain}")):
            return True
    return False


def _owned_observation_states(resp: Dict, official_domains: List[str]) -> Dict[str, str]:
    # Without a canonical owned-domain registry, absence of a match is not
    # negative evidence.  Keep both metrics unknown even when provider source
    # surfaces themselves were fully observed.
    if not any(str(domain or "").strip() for domain in official_domains):
        return {
            "owned_cited_state": "unknown",
            "owned_retrieved_state": "unknown",
        }
    observations = [
        item for item in (resp.get("source_observations") or []) if isinstance(item, dict)
    ]
    citation_status = _clean_contract_value(resp.get("citation_observation_status"))
    retrieval_status = _clean_contract_value(resp.get("retrieval_observation_status"))

    cited_owned = any(
        _clean_contract_value(item.get("stage")) in FINAL_CITATION_STAGES
        and _is_owned_url(_clean_contract_value(item.get("url")), official_domains)
        for item in observations
    )
    retrieved_owned = any(
        _clean_contract_value(item.get("stage")) in RETRIEVAL_STAGES
        and _is_owned_url(_clean_contract_value(item.get("url")), official_domains)
        for item in observations
    )

    if citation_status == "observed":
        owned_cited_state = "observed" if cited_owned else "not_observed"
    else:
        owned_cited_state = "unknown"

    if retrieval_status == "observed":
        owned_retrieved_state = (
            "observed" if retrieved_owned else "not_observed_in_exposed_results"
        )
    else:
        owned_retrieved_state = "unknown"
    return {
        "owned_cited_state": owned_cited_state,
        "owned_retrieved_state": owned_retrieved_state,
    }


def overlay_analysis_contract(row: Dict, resp: Dict, official_domains: List[str]) -> None:
    """Refresh additive diagnostic metadata without invalidating paid parse results."""
    row.update(_analysis_metadata(resp))
    row.update(_owned_observation_states(resp, official_domains))
    row["parsed_schema_version"] = PARSED_SCHEMA_VERSION


def _build_base_row(resp: Dict, brand: Dict, competitors: List[Dict],
                    brand_keywords_expanded: List[str], official_domains: List[str]) -> Dict:
    """LLM 호출 전 text-match 기반 기본 row 생성 (순수 함수, 스레드 안전)."""
    text = strip_reference_footnotes(resp.get("response") or "")
    target_competitor = (resp.get("target_competitor") or "").strip()
    citations = resp.get("citations") or []
    cited_domains = [domain_from_url(c.get("url", "")) for c in citations if isinstance(c, dict)]
    cited_domains = [d for d in cited_domains if d]

    mention = quick_mention_check(text, brand_keywords_expanded)
    competitor_mentions = quick_competitor_check(text, competitors)
    target_mentioned = "Y" if target_competitor and target_competitor in competitor_mentions else "N"
    evidence_from_urls = infer_evidence_type_from_domains(cited_domains, official_domains)

    row = {
        "engine": resp.get("engine", ""),
        "model_requested": resp.get("model_requested", ""),
        "model_returned": resp.get("model_returned", ""),
        "prompt_id": resp["prompt_id"],
        "run_number": resp["run_number"],
        "category_code": resp.get("category_code", ""),
        "category": resp["category"],
        "subcategory": resp.get("subcategory", ""),
        "target_competitor": target_competitor,
        "mention_brand": "Y" if mention else "N",
        "our_brand_recommended": "N",
        "our_brand_rank": None,
        "our_brand_top1": "N",
        "our_brand_top3": "N",
        "sentiment_to_brand": None,
        "evidence_type": evidence_from_urls,
        "competitor_mentioned": ", ".join(competitor_mentions),
        "top_exposed_brands": "",
        "recommended_brands": "",
        "recommended_competitors": "",
        "all_mentioned_brands": "",
        "top1_brand": "",
        "final_recommendation": "",
        "target_competitor_mentioned": target_mentioned,
        "target_competitor_recommended": "N",
        "target_competitor_rank": None,
        "target_competitor_top1": "N",
        "h2h_verdict": None,
        "h2h_lean": "none",
        "win_loss_draw": "",
        "surfacing_outcome": "",
        "response_preview": text[:800].replace("\n", " "),
        "cited_domains": ", ".join(sorted(set(cited_domains))[:8]),
        "parse_failed": "N",
        "parse_cost_ambiguous": "N",
        "evasion": "N",
        "insufficient_info": "N",
        "insufficient_info_level": "none",
        "insufficient_info_subject": "general",
        "insufficient_info_detail": "",
        "insufficient_escalated": "N",
        "insufficient_info_signal": "N",
        "clarification_request": "N",
        "off_topic": "N",
        "parser_model": "",
        "parse_input_tokens": "",
        "parse_output_tokens": "",
        "parse_cache_read_tokens": "",
        "parse_cache_write_tokens": "",
        "parse_estimated_cost_usd": "",
    }
    overlay_analysis_contract(row, resp, official_domains)
    return row


def _merge_llm_result(row: Dict, llm_result: Dict, brand: Dict, competitor_mentions: List[str]) -> None:
    """LLM 파싱 결과를 row 에 병합 (in-place)."""
    top_exposed = canonicalize_brand_list(
        [str(x).strip() for x in llm_result.get("top_exposed_brands", []) if str(x).strip()],
        brand,
    )
    recommended_brands = canonicalize_brand_list(
        [str(x).strip() for x in llm_result.get("recommended_brands", []) if str(x).strip()],
        brand,
    )
    all_mentioned_brands = canonicalize_brand_list(
        [str(x).strip() for x in llm_result.get("all_mentioned_brands", []) if str(x).strip()],
        brand,
    )
    mentioned_competitors = derive_competitor_names(all_mentioned_brands, brand)
    recommended_competitors = derive_competitor_names(recommended_brands, brand)

    # 결정적 조사 검사(quick_mention_check)가 Y면 굳이 N으로 덮어쓰지 않음
    if row["mention_brand"] != "Y":
        row["mention_brand"] = llm_result.get("our_brand_mentioned", "N")
    row["our_brand_recommended"] = llm_result.get("our_brand_recommended", row["our_brand_recommended"])
    row["our_brand_rank"] = llm_result.get("our_brand_rank")
    row["our_brand_top1"] = llm_result.get("our_brand_top1", row["our_brand_top1"])
    row["our_brand_top3"] = llm_result.get("our_brand_top3", row["our_brand_top3"])
    row["sentiment_to_brand"] = llm_result.get("our_brand_sentiment")
    llm_evidence = llm_result.get("evidence_type")
    if llm_evidence and llm_evidence not in {"unknown", "null", None}:
        row["evidence_type"] = llm_evidence
    row["competitor_mentioned"] = ", ".join(mentioned_competitors or competitor_mentions)
    row["top_exposed_brands"] = "; ".join(dict.fromkeys(top_exposed))
    row["recommended_brands"] = "; ".join(dict.fromkeys(recommended_brands))
    row["recommended_competitors"] = ", ".join(recommended_competitors)
    row["all_mentioned_brands"] = "; ".join(dict.fromkeys(all_mentioned_brands))
    row["top1_brand"] = top_exposed[0] if top_exposed else ""
    row["final_recommendation"] = llm_result.get("final_recommendation", "")
    if row["target_competitor_mentioned"] != "Y":
        row["target_competitor_mentioned"] = llm_result.get("target_competitor_mentioned", row["target_competitor_mentioned"])
    row["target_competitor_recommended"] = llm_result.get("target_competitor_recommended", row["target_competitor_recommended"])
    row["target_competitor_rank"] = llm_result.get("target_competitor_rank")
    row["target_competitor_top1"] = llm_result.get("target_competitor_top1", row["target_competitor_top1"])
    # evasion/insufficient_info 는 LLM 1차값 → post_validate 가 결정적으로 보정/분리한다.
    row["evasion"] = llm_result.get("evasion", "N")
    row["insufficient_info"] = llm_result.get("insufficient_info", "N")
    row["insufficient_info_level"] = llm_result.get("insufficient_info_level", row["insufficient_info_level"])
    row["insufficient_info_subject"] = llm_result.get("insufficient_info_subject", row["insufficient_info_subject"])
    row["insufficient_info_detail"] = str(llm_result.get("insufficient_info_detail") or "").strip()
    row["clarification_request"] = llm_result.get("clarification_request", "N")
    row["off_topic"] = llm_result.get("off_topic", "N")
    row["h2h_verdict"] = llm_result.get("h2h_verdict")
    row["h2h_lean"] = llm_result.get("h2h_lean") or "none"

    if row["our_brand_rank"] is None:
        row["our_brand_rank"] = infer_rank_from_list(brand["brand_name"], top_exposed)
    if row["target_competitor_rank"] is None:
        row["target_competitor_rank"] = infer_rank_from_list(row.get("target_competitor", ""), top_exposed)
    if row["our_brand_rank"] == 1 and llm_result.get("our_brand_top1") != "N":
        row["our_brand_top1"] = "Y"
    if isinstance(row["our_brand_rank"], int) and row["our_brand_rank"] <= 3 and llm_result.get("our_brand_top3") != "N":
        row["our_brand_top3"] = "Y"
    if row["target_competitor_rank"] == 1 and llm_result.get("target_competitor_top1") != "N":
        row["target_competitor_top1"] = "Y"


# LLM 파싱 동시 실행 수. messages.parse 는 I/O 바운드라 동시성으로 큰 이득.
# (응답 1000건 직렬 + 0.3초 sleep ≈ 5분+ → 동시 8이면 1분 안쪽)
PARSE_MAX_CONCURRENCY = 8


def parse_all(
    responses: List[Dict],
    brand: Dict,
    use_llm: bool = True,
    budget_usd: Optional[float] = None,
) -> List[Dict]:
    has_key = bool(ANTHROPIC_API_KEY) and not ANTHROPIC_API_KEY.startswith("sk-ant-...")
    if use_llm and has_key:
        pricing_problems = parser_pricing_problems(responses)
        if pricing_problems:
            raise ValueError("04 parser 미정가 호출 차단: " + "; ".join(pricing_problems))
    # Disable the SDK's hidden retries. This module owns the retry/accounting
    # contract and must never resend an outcome whose billing is ambiguous.
    client = (
        Anthropic(api_key=ANTHROPIC_API_KEY, max_retries=0)
        if use_llm and has_key
        else None
    )
    budget = ParseBudget(budget_usd) if client is not None and budget_usd is not None else None
    competitors = get_competitors(brand)
    brand_keywords_expanded = brand_match_keywords(brand)
    official_domains = get_official_domains(brand)
    system_prompt = build_parse_system(brand, competitors) if client else ""

    parse_fail_count = 0
    downgrade_counts: Dict[str, int] = defaultdict(int)
    evasion_count = 0
    insufficient_count = 0
    total = len(responses)

    # 1) 기본 row 를 입력 순서대로 만든다 (결정적)
    base_rows: List[Dict] = [
        _build_base_row(resp, brand, competitors, brand_keywords_expanded, official_domains)
        for resp in responses
    ]

    # 2) LLM 파싱만 동시 실행. 결과는 인덱스로 되돌려 순서를 보존한다.
    #    (캐시 적중 검증용 cache stats 는 첫 호출 일부에서만 출력)
    llm_results: List[Optional[Dict]] = [None] * total
    if client:
        done = 0
        done_lock = threading.Lock()

        def _task(idx: int) -> Tuple[int, Optional[Dict]]:
            resp = responses[idx]
            text = strip_reference_footnotes(resp.get("response") or "")
            tc = (resp.get("target_competitor") or "").strip()
            parser_model = select_parser_model(resp.get("category_code", ""))
            res = parse_with_llm(
                client, system_prompt, text, tc,
                prompt_id=resp["prompt_id"],
                log_cache=(idx < 3),
                model=parser_model,
                budget=budget,
            )
            # 정보부족 에스컬레이션: 1차 모델(haiku)이 level≠none 으로 플래그하면 그 행만
            # 상위 모델로 재판정해 insufficient_* 필드를 덮어쓴다. haiku 과잉 감지가 사람
            # 라벨로 확정된(2026-07-30) 필드라, 플래그된 소수 행(~19%)만 비용을 더 쓴다.
            # 에스컬레이션 실패 시 1차 판정 유지(fail-open).
            if (
                res
                and not res.get("_parse_failed")
                and PARSER_INSUFFICIENT_ESCALATION_MODEL
                and parser_model != PARSER_INSUFFICIENT_ESCALATION_MODEL
                and str(res.get("insufficient_info_level") or "none").strip().lower() != "none"
            ):
                esc = parse_with_llm(
                    client, system_prompt, text, tc,
                    prompt_id=resp["prompt_id"],
                    model=str(PARSER_INSUFFICIENT_ESCALATION_MODEL),
                    budget=budget,
                )
                if esc and not esc.get("_parse_failed"):
                    for field in (
                        "insufficient_info", "insufficient_info_level",
                        "insufficient_info_subject", "insufficient_info_detail",
                    ):
                        res[field] = esc.get(field, res.get(field))
                    res["_insufficient_escalated"] = True
                    esc_usage = esc.get("_parse_usage", {})
                    usage = res.setdefault("_parse_usage", {})
                    for key in (
                        "parse_input_tokens", "parse_output_tokens",
                        "parse_cache_read_tokens", "parse_cache_write_tokens",
                    ):
                        usage[key] = (usage.get(key) or 0) + (esc_usage.get(key) or 0)
                    usage["parse_estimated_cost_usd"] = round(
                        float(usage.get("parse_estimated_cost_usd") or 0)
                        + float(esc_usage.get("parse_estimated_cost_usd") or 0),
                        8,
                    )
            nonlocal done
            with done_lock:
                done += 1
                if done % 25 == 0 or done == total:
                    print(f"  파싱 진행: {done}/{total}", flush=True)
            return idx, res

        with ThreadPoolExecutor(max_workers=PARSE_MAX_CONCURRENCY) as ex:
            futures = [ex.submit(_task, i) for i in range(total)]
            for fut in as_completed(futures):
                idx, res = fut.result()
                llm_results[idx] = res

    # 3) 병합 + 결정적 후처리(post_validate/verdict) 를 입력 순서대로 수행
    parsed: List[Dict] = []
    for i, resp in enumerate(responses):
        row = base_rows[i]
        text = strip_reference_footnotes(resp.get("response") or "")
        competitor_mentions = [c for c in (row["competitor_mentioned"].split(", ") if row["competitor_mentioned"] else [])]

        if client:
            llm_result = llm_results[i]
            if llm_result and not llm_result.get("_parse_failed"):
                parse_usage = llm_result.pop("_parse_usage", {})
                for key, value in parse_usage.items():
                    row[key] = value
                row["insufficient_escalated"] = (
                    "Y" if llm_result.pop("_insufficient_escalated", False) else "N"
                )
                _merge_llm_result(row, llm_result, brand, competitor_mentions)
            else:
                parse_usage = (llm_result or {}).get("_parse_usage", {})
                for key, value in parse_usage.items():
                    row[key] = value
                row["parse_failed"] = "Y"
                row["parse_cost_ambiguous"] = (
                    "Y" if (llm_result or {}).get("_parse_cost_ambiguous") else "N"
                )
                parse_fail_count += 1

        downgrades = post_validate(row, text)
        for d in downgrades:
            downgrade_counts[d] += 1
        if row["evasion"] == "Y":
            evasion_count += 1
        if row["insufficient_info"] == "Y":
            insufficient_count += 1

        row["win_loss_draw"] = determine_win_loss_draw(row, brand)
        row["top1_brand"] = derive_top1_brand(row, brand)
        row["surfacing_outcome"] = determine_surfacing_outcome(row)
        parsed.append(row)

    if parse_fail_count > 0:
        print(
            f"\n⚠️  LLM 파싱이 {parse_fail_count}/{len(responses)}건 실패. "
            f"text-match 결과만 사용 (mention 정확도는 유지, recommendation/rank는 부정확할 수 있음).",
        )

    # Post-validation 다운그레이드 리포트
    if downgrade_counts or evasion_count or insufficient_count:
        print("\n" + "=" * 60)
        print("Post-validation 다운그레이드 (LLM over-claim 보정)")
        print("=" * 60)
        n = max(len(responses), 1)
        print(f"회피 답변(evasion=Y) 감지: {evasion_count}/{len(responses)}건 ({evasion_count/n*100:.1f}%)")
        print(f"정보부족(insufficient_info=Y) 감지: {insufficient_count}/{len(responses)}건 ({insufficient_count/n*100:.1f}%)")
        if downgrade_counts:
            print("다운그레이드 내역:")
            for reason, cnt in sorted(downgrade_counts.items(), key=lambda x: -x[1]):
                print(f"  - {reason}: {cnt}건")
        print("=" * 60)

    return parsed


def save_parsed(parsed: List[Dict], filepath: str) -> None:
    output_dir = os.path.dirname(os.path.abspath(filepath))
    os.makedirs(output_dir, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(
        prefix=f".{os.path.basename(filepath)}.",
        dir=output_dir,
        text=True,
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
            writer = csv.DictWriter(
                f,
                fieldnames=PARSED_FIELDNAMES,
                extrasaction="ignore",
            )
            writer.writeheader()
            writer.writerows(parsed)
            f.flush()
            os.fsync(f.fileno())

        # Validate the staged artifact before replacing a previously good CSV.
        with open(tmp_path, "r", encoding="utf-8", newline="") as f:
            reader = csv.DictReader(f)
            if list(reader.fieldnames or []) != PARSED_FIELDNAMES:
                raise RuntimeError("staged parsed CSV schema 검증 실패")
            if sum(1 for _ in reader) != len(parsed):
                raise RuntimeError("staged parsed CSV row count 검증 실패")

        os.replace(tmp_path, filepath)
        try:
            dir_fd = os.open(output_dir, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)


def normalize_parsed_brand_fields(rows: List[Dict], brand: Dict) -> None:
    """Apply canonical brand normalization to reusable old rows and new rows alike."""
    list_fields = [
        "top_exposed_brands",
        "recommended_brands",
        "all_mentioned_brands",
        "brands_in_response",
    ]
    for row in rows:
        for field in list_fields:
            row[field] = "; ".join(
                canonicalize_brand_list(
                    (row.get(field) or "").split(";"),
                    brand,
                    include_ours=(field != "brands_in_response"),
                )
            )
        if not (row.get("all_mentioned_brands") or "").strip() and (row.get("brands_in_response") or "").strip():
            row["all_mentioned_brands"] = "; ".join(
                canonicalize_brand_list(
                    (row.get("brands_in_response") or "").split(";"),
                    brand,
                )
            )
        top1 = (row.get("top1_brand") or "").strip()
        if top1:
            canonical, _kind = canonicalize_brand_name(top1, brand)
            row["top1_brand"] = canonical


def _split_brand_field(value: str) -> List[str]:
    return [item.strip() for item in (value or "").split(";") if item.strip()]


def _allow_run_rescan_brand(name: str) -> bool:
    key = normalize_text(name)
    if not key:
        return False
    if re.search(r"[가-힣]", name or ""):
        return len(key) >= 3
    latin_or_digits = re.findall(r"[a-z0-9]", key)
    return len(latin_or_digits) >= 4


def apply_run_brand_dictionary_rescan(
    rows: List[Dict],
    raw_by: Dict,
    brand: Dict,
    brand_dir: Optional[str] = None,
) -> int:
    """Re-apply brands detected elsewhere in this run to each raw response.

    This is a deterministic safety net for occasional parser misses: build a run-level
    dictionary from already detected/canonical brands, then add brands that literally
    appear in each response body.
    """
    # Only current-run rows and config may contribute. Previous dashboard
    # rankings are downstream (GEO 06) and must never feed GEO 04.
    del brand_dir
    candidate_rows: Dict[str, set] = {}
    for idx, row in enumerate(rows):
        for name in _split_brand_field(row.get("all_mentioned_brands") or "") + _split_brand_field(
            row.get("brands_in_response") or ""
        ):
            candidate_rows.setdefault(name, set()).add(idx)

    configured_terms = [brand.get("brand_name", "") or "", brand.get("brand_name_en", "") or ""]
    configured_terms.extend(brand.get("brand_keywords") or [])
    for comp in brand.get("competitors") or []:
        if not isinstance(comp, dict):
            continue
        configured_terms.append(comp.get("name") or "")
        configured_terms.extend(comp.get("keywords") or [])
    configured_keys = {
        normalize_text(str(term)) for term in configured_terms if normalize_text(str(term))
    }

    # 미등록 후보의 일반명사 가드. 재스캔은 "가끔 놓친 브랜드"를 채우는 안전망일 뿐인데,
    # 파서가 1회라도 일반명사(예: "보험료")를 브랜드로 뱉으면 문자열 매칭이 그 단어를
    # 담은 모든 응답으로 증폭시킨다. 그래서 미등록 후보는
    #   ① 우리가 작성한 질문·브랜드 설정 어휘에 등장하는 단어가 아니어야 하고
    #      (질문에 쓴 카테고리/속성 어휘는 브랜드일 수 없음 — 등록 브랜드는 예외)
    #   ② 서로 다른 행 2곳 이상에서 파서가 브랜드로 판정한 이름이어야
    # 사전에 들어간다.
    authored_corpus = normalize_text(
        " ".join(
            [str(row.get("prompt_text") or "") for row in rows]
            + [
                str(brand.get("product_category") or ""),
                str(brand.get("product_description") or ""),
            ]
            + [str(alt) for alt in (brand.get("alternatives") or [])]
        )
    )

    def _allow_unconfigured(name: str, canonical: str) -> bool:
        keys = {normalize_text(name), normalize_text(canonical)} - {""}
        if not keys:
            return False
        if keys & configured_keys:
            return True
        if any(key in authored_corpus for key in keys):
            return False
        return len(candidate_rows.get(name, set()) | candidate_rows.get(canonical, set())) >= 2

    candidates = list(candidate_rows) + [
        str(term) for term in configured_terms if str(term).strip()
    ]

    rescan_entries: Dict[str, List[str]] = {}
    for candidate in candidates:
        canonical, _kind = canonicalize_brand_name(str(candidate), brand)
        if not canonical:
            continue
        if not _allow_unconfigured(str(candidate), canonical):
            continue
        aliases = rescan_entries.setdefault(canonical, [])
        for alias in (str(candidate), canonical):
            alias = alias.strip()
            if not alias or not _allow_run_rescan_brand(alias):
                continue
            if alias not in aliases:
                aliases.append(alias)

    if not rescan_entries:
        return 0

    added_count = 0
    for row in rows:
        key = (str(row.get("engine", "")), str(row.get("prompt_id")), str(row.get("run_number")))
        legacy_key = (str(row.get("prompt_id")), str(row.get("run_number")))
        resp = (raw_by.get(key) or raw_by.get(legacy_key) or {}).get("response") or ""
        text_norm = normalize_text(resp)
        if not text_norm:
            continue

        current = canonicalize_brand_list(_split_brand_field(row.get("all_mentioned_brands") or ""), brand)
        current_keys = {normalize_text(name) for name in current}
        changed = False
        for canonical, aliases in rescan_entries.items():
            canonical_key = normalize_text(canonical)
            if not canonical_key or canonical_key in current_keys:
                continue
            alias_keys = [normalize_text(alias) for alias in aliases if normalize_text(alias)]
            if any(alias_key in text_norm for alias_key in alias_keys):
                current.append(canonical)
                current_keys.add(canonical_key)
                added_count += 1
                changed = True
        if changed:
            row["all_mentioned_brands"] = "; ".join(current)
    return added_count


def print_summary(parsed: List[Dict], brand: Dict) -> None:
    print("\n" + "=" * 60)
    print(f"GEO 감사 결과 요약 — {brand['brand_name']}")
    print("=" * 60)

    neutral_rows = [r for r in parsed if r.get("category_code") == "NEUTRAL"]
    if neutral_rows:
        mentioned = sum(1 for r in neutral_rows if r["mention_brand"] == "Y")
        print(f"NEUTRAL(중립): 언급률 {mentioned / len(neutral_rows) * 100:.1f}% ({mentioned}/{len(neutral_rows)})")

    brand_only_rows = [r for r in parsed if r.get("category_code") == "BRAND_ONLY" and r.get("mention_brand") == "Y"]
    if brand_only_rows:
        pos = sum(1 for r in brand_only_rows if (r.get("sentiment_to_brand") or "") == "positive")
        neu = sum(1 for r in brand_only_rows if (r.get("sentiment_to_brand") or "") == "neutral")
        neg = sum(1 for r in brand_only_rows if (r.get("sentiment_to_brand") or "") == "negative")
        total_bo = len(brand_only_rows)
        print(
            f"BRAND_ONLY(브랜드 지명): 긍정 {pos / total_bo * 100:.1f}% | "
            f"중립 {neu / total_bo * 100:.1f}% | 부정 {neg / total_bo * 100:.1f}%"
        )

    comp_only_rows = [r for r in parsed if r.get("category_code") == "COMP_ONLY"]
    if comp_only_rows:
        surfaced = sum(1 for r in comp_only_rows if r["surfacing_outcome"] == "surfaced")
        co_mentioned = sum(1 for r in comp_only_rows if r["surfacing_outcome"] == "co_mentioned")
        not_surfaced = sum(1 for r in comp_only_rows if r["surfacing_outcome"] == "not_surfaced")
        ranked_our = [r["our_brand_rank"] for r in comp_only_rows if isinstance(r.get("our_brand_rank"), int)]
        avg_rank = round(sum(ranked_our) / len(ranked_our), 2) if ranked_our else None
        print(
            f"COMP_ONLY(경쟁사 대안): 대안 소환 {surfaced / len(comp_only_rows) * 100:.1f}% | "
            f"공동 언급 {co_mentioned / len(comp_only_rows) * 100:.1f}% | "
            f"미노출 {not_surfaced / len(comp_only_rows) * 100:.1f}%"
            + (f" | 평균 순위 {avg_rank}" if avg_rank is not None else "")
        )

    h2h_rows = [r for r in parsed if r.get("category_code") == "H2H"]
    if h2h_rows:
        wins = sum(1 for r in h2h_rows if r["win_loss_draw"] == "win")
        losses = sum(1 for r in h2h_rows if r["win_loss_draw"] == "loss")
        draws = sum(1 for r in h2h_rows if r["win_loss_draw"] == "draw")
        total_h2h = wins + losses + draws
        if total_h2h:
            print(
                f"H2H(직접 비교): 승률 {wins / total_h2h * 100:.1f}% | "
                f"무 {draws / total_h2h * 100:.1f}% | 패 {losses / total_h2h * 100:.1f}%"
            )

    print("=" * 60)


def main() -> None:
    parser = argparse.ArgumentParser(description="GEO Response Parser")
    parser.add_argument(
        "--brand",
        required=True,
        help="brand_config.json 경로 (예: brands/example_clinic/brand_config.json)",
    )
    parser.add_argument("--raw", help="커스텀 input raw responses json 파일 경로")
    parser.add_argument("--parsed", help="커스텀 output parsed results csv 파일 경로")
    parser.add_argument(
        "--prompts",
        help="현재 prompts.csv 경로 (intent/source 분석 메타데이터 overlay)",
    )
    parser.add_argument("--force", action="store_true", help="기존 parsed CSV를 무시하고 전체 재파싱")
    parser.add_argument(
        "--budget-usd",
        type=float,
        default=None,
        help="이번 parser 프로세스가 새로 예약할 수 있는 최대 비용 (USD)",
    )
    parser.add_argument(
        "--allow-text-only-downgrade",
        action="store_true",
        help="API 키가 없을 때 기존 LLM 행을 text-only로 교체하는 품질 저하를 명시적으로 허용",
    )
    args = parser.parse_args()
    if args.budget_usd is not None and (
        not math.isfinite(args.budget_usd) or args.budget_usd < 0
    ):
        parser.error("--budget-usd는 finite 0 이상이어야 합니다")

    brand = load_brand_config(args.brand)
    brand_dir = os.path.dirname(args.brand)
    raw_responses_file = args.raw or os.path.join(brand_dir, "results", "raw_responses.json")
    parsed_results_file = args.parsed or os.path.join(brand_dir, "results", "parsed_results.csv")

    if not os.path.exists(raw_responses_file):
        print(f"{raw_responses_file} 파일이 없습니다. 03_run_audit.py를 먼저 실행하세요.")
        return

    responses = load_responses(raw_responses_file)
    default_prompts_file = os.path.join(brand_dir, "prompts.csv")
    prompt_overlay_file = args.prompts or default_prompts_file
    if args.prompts or os.path.isfile(prompt_overlay_file):
        try:
            responses, prompt_contract_status, prompt_contract_issues = (
                overlay_current_prompt_analysis(responses, prompt_overlay_file)
            )
        except (OSError, csv.Error, UnicodeError, ValueError) as exc:
            parser.error(f"prompts.csv 분석 overlay 실패: {exc}")
        if prompt_contract_status == "complete":
            print("프롬프트 분석 계약: complete (현재 prompts.csv overlay)")
        else:
            print(
                "프롬프트 분석 계약: degraded_contract — "
                + "; ".join(prompt_contract_issues),
                file=_sys.stderr,
            )
    print(f"응답 {len(responses)}건 로드 완료")

    # Resume: key뿐 아니라 raw/prompt/context/parser/schema 지문이 모두 일치하는
    # 행만 재사용한다. 현재 raw에 없는 과거 행은 최종 CSV에서 제거한다.
    existing_parsed: List[Dict] = []
    if os.path.exists(parsed_results_file) and not args.force:
        with open(parsed_results_file, "r", encoding="utf-8") as f:
            existing_parsed = list(csv.DictReader(f))

    use_llm = bool(ANTHROPIC_API_KEY) and not ANTHROPIC_API_KEY.startswith("sk-ant-...")
    if not use_llm:
        print("ANTHROPIC_API_KEY 미설정 → 신규/변경 행은 텍스트 매칭만 사용 (추천률/순위 일부 정확도 낮음)")
    else:
        if isinstance(PARSER_MODEL_BY_CATEGORY, dict) and PARSER_MODEL_BY_CATEGORY:
            print(f"파싱 모델 라우팅: {PARSER_MODEL_BY_CATEGORY} (prompt caching 적용)")
        else:
            print(f"파싱 모델: {PARSER_CLAUDE_MODEL} (prompt caching 적용)")

    if args.force:
        # --force bypasses reuse, not raw identity validation.
        select_resume_rows(responses, [], brand, use_llm)
        reused_by_key: Dict[Tuple[str, str, str], Dict] = {}
        to_parse = list(responses)
        current_keys = {response_resume_key(response) for response in responses}
        llm_downgrade_candidates = sum(
            1
            for row in existing_parsed
            if response_resume_key(row) in current_keys
            and str(row.get("parser_mode") or "").strip() == LLM_PARSER_MODE
        )
        resume_stats = {
            "existing": len(existing_parsed),
            "reused": 0,
            "invalidated": len(existing_parsed),
            "llm_downgrade_candidates": llm_downgrade_candidates,
            "stale_removed": 0,
        }
    else:
        reused_by_key, to_parse, resume_stats = select_resume_rows(
            responses,
            existing_parsed,
            brand,
            use_llm,
        )
    if (
        not use_llm
        and resume_stats.get("llm_downgrade_candidates", 0) > 0
        and not args.allow_text_only_downgrade
    ):
        parser.error(
            "ANTHROPIC_API_KEY가 없어 기존 LLM 파싱 행을 text-only로 낮춰야 합니다. "
            "기존 CSV를 보존하고 종료합니다. 키를 복구하거나 품질 저하를 검토한 뒤 "
            "--allow-text-only-downgrade를 명시하세요."
        )
    if use_llm and to_parse:
        pricing_problems = parser_pricing_problems(to_parse)
        if pricing_problems:
            parser.error(
                "04 parser 미정가 호출을 차단했습니다: "
                + "; ".join(pricing_problems)
            )
    if existing_parsed:
        print(
            "기존 파싱 "
            f"{resume_stats['existing']}건 중 exact 재사용 {resume_stats['reused']}건 · "
            f"지문 불일치 {resume_stats['invalidated']}건 · "
            f"현재 raw 밖 stale 제거 {resume_stats['stale_removed']}건 · "
            f"신규 파싱 {len(to_parse)}건"
        )

    new_parsed = (
        parse_all(to_parse, brand, use_llm=use_llm, budget_usd=args.budget_usd)
        if to_parse
        else []
    )
    # Reconstruct from the current raw order. This is the key invariant that
    # prevents removed raw rows from surviving indefinitely in parsed_results.csv.
    parsed = merge_current_parsed_rows(
        responses,
        reused_by_key,
        to_parse,
        new_parsed,
        brand,
        use_llm,
    )

    # 결정적 후처리 — LLM 결과를 응답 원문 기준으로 보정(추가 LLM 호출 없음):
    #  ① sentiment 재분류(reclassify + H2H verdict-tie + loss 정합)  ② per-row 브랜드 추출
    raw_by = {}
    for r in responses:
        raw_by[(str(r.get("engine", "")), str(r["prompt_id"]), str(r["run_number"]))] = r
        raw_by.setdefault((str(r["prompt_id"]), str(r["run_number"])), r)
    n_changed = apply_postprocess(parsed, raw_by, brand)
    print(f"후처리: sentiment {n_changed}건 보정 + brands_in_response 채움")
    normalize_parsed_brand_fields(parsed, brand)
    n_brand_added = apply_run_brand_dictionary_rescan(parsed, raw_by, brand)
    if n_brand_added:
        normalize_parsed_brand_fields(parsed, brand)
    print(f"브랜드 사전 재스캔: all_mentioned_brands {n_brand_added}건 추가")

    # ③ 브랜드 용어 LLM 검증(최종 방어선) — 파서가 일관되게 뱉는 일반명사
    # ('마일리지 특약'류)를 비등록 후보 union 1~수 콜 판정으로 제거. 캐시되어
    # 재실행 시 신규 용어만 과금하며, 실패 시 아무것도 제거하지 않는다.
    try:
        from pipeline.tools.brand_term_filter import apply_brand_term_filter

        _term_key = ANTHROPIC_API_KEY
        _term_client = (
            Anthropic(api_key=_term_key, max_retries=1)
            if _term_key and not _term_key.startswith("sk-ant-...")
            else None
        )
        term_summary = apply_brand_term_filter(
            parsed,
            brand,
            os.path.join(brand_dir, "results"),
            _term_client,
            PARSER_CLAUDE_MODEL or "claude-haiku-5-5",
        )
        print(
            "브랜드 용어 검증: 후보 "
            f"{term_summary['candidates']}개 (신규판정 {term_summary['judged_new']}) → "
            f"일반명사 항목 {term_summary['removed_entries']}건 제거, "
            f"top1 정리 {term_summary['top1_cleared']}건"
        )
    except Exception as exc:  # noqa: BLE001 — 검증 실패가 파싱 산출을 막으면 안 됨
        print(f"[WARN] 브랜드 용어 검증 생략: {str(exc)[:200]}")

    save_parsed(parsed, parsed_results_file)
    print(f"\n파싱 결과 저장 → {parsed_results_file} (총 {len(parsed)}건)")

    # 분류기 스펙 공개 — 외부 감사/재현 가능성을 위해 실제 사용 중인
    # 시스템 프롬프트와 스키마를 JSON으로 덤프한다.
    competitors = get_competitors(brand)
    spec_file = os.path.join(brand_dir, "results", "classifier_spec.json")
    modes_present = sorted(
        {str(row.get("parser_mode") or "") for row in parsed if row.get("parser_mode")}
    )
    models_present = sorted(
        {str(row.get("parser_model") or "") for row in parsed if row.get("parser_model")}
    )
    spec = {
        "classifier_model": models_present[0] if len(models_present) == 1 else None,
        "classifier_model_by_category": (
            PARSER_MODEL_BY_CATEGORY if LLM_PARSER_MODE in modes_present else {}
        ),
        "classifier_mode": modes_present[0] if len(modes_present) == 1 else "mixed",
        "classifier_modes_present": modes_present,
        "classifier_models_present": models_present,
        # 정보부족 판정만 상위 모델로 재판정하는 에스컬레이션 (2026-07-30 정밀도 실험 근거)
        "insufficient_escalation_model": PARSER_INSUFFICIENT_ESCALATION_MODEL,
        "insufficient_escalated_count": sum(
            1 for row in parsed if row.get("insufficient_escalated") == "Y"
        ),
        "parser_version": PARSER_VERSION,
        "parsed_schema_version": PARSED_SCHEMA_VERSION,
        "parser_context_sha256": parser_context_sha256(brand),
        "sentiment_classes": {
            "positive": "브랜드/제품에 대한 명시적·조건부 긍정 가치판단. 추천/고려할 만함/좋은 선택/적합/편리/효과·도움·체감/장점·강점 등을 포함. 단점이 함께 있어도 최종적으로 특정 조건에서 괜찮다고 평가하면 positive.",
            "neutral": "브랜드/제품 언급은 있으나 가치판단이 없음. 단순 스펙·기능·가격·공식 정보 나열, 정보 부족/리뷰 확인 권고, 좋고 나쁨 없이 사실 비교만 하는 경우.",
            "negative": "브랜드/제품에 대한 순부정 판단. 추천하지 않음/권장하지 않음/효과 미미·불확실/한계 큼/적합하지 않음/안전상 말림.",
            "null": "우리 브랜드가 응답에 미언급",
        },
        "known_biases": [
            "보수적 기본값 — 애매한 언급은 neutral로 분류(긍정·부정 모두 강한 시그널 필요)",
            "권위 인용('리스테린은 FDA 승인')을 positive가 아니라 neutral로 취급",
            "confidence 점수 없음 — 분류기 불확실성 노출 불가",
        ],
        "output_schema": ParseResult.model_json_schema(),
        "system_prompt": build_parse_system(brand, competitors),
    }
    with open(spec_file, "w", encoding="utf-8") as f:
        json.dump(spec, f, ensure_ascii=False, indent=2)
    print(f"분류기 스펙 저장 → {spec_file}")

    print_summary(parsed, brand)

    failed_count = sum(
        1
        for row in parsed
        if str(row.get("parse_failed") or "").strip().upper() != "N"
    )
    if failed_count:
        print(
            f"파싱 실패 행 {failed_count}건이 남아 있어 성공으로 확정하지 않습니다. "
            "재실행하면 성공 행은 재사용하고 실패 행만 다시 시도합니다.",
            file=_sys.stderr,
        )
        raise SystemExit(2)


if __name__ == "__main__":
    main()
