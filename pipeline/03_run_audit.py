"""
GEO 감사 실행 (멀티 엔진) — OpenAI / Anthropic(Claude) / Gemini / Perplexity

설계 원칙 (요구사항 반영):
  0. raw 는 히스토리에 영구 보존된다. 같은 브랜드를 다시 돌려도 과거 run 은 절대
     덮어쓰지 않는다. 각 실행은 run_id(타임스탬프) 디렉토리에 격리 저장된다.
  1. raw 보존 = 제품 품질. 응답 텍스트뿐 아니라 호출 시각·엔진/모델 버전·프롬프트 ID·
     반복 회차·전체 원문·인용·usage 를 같이 떨군다. 파싱이 못 뽑은 건 audit 이 안 남긴 것.
  2. 출력 스키마 = 파싱과의 계약. 봉투(envelope)의 top-level 에 04 가 쓰는 필드
     (prompt_id, run_number, category, category_code, subcategory, target_competitor,
      response, citations)를 그대로 유지하고 intent·source observation 메타를 추가한다.
     (RAW_SCHEMA_VERSION)
  3. 부분 실패를 silent 하게 넘기지 않는다. 콜 단위로 status(success/timeout/error/
     empty/skipped_budget)를 찍어 같이 넘긴다. "측정 안 됨" vs "측정했는데 노출 안 됨"을 구분.
  4. 멱등성·재시도. call_key = prompt_id × engine × run_number. 이미 성공한 콜은
     --resume 시 다시 쏘지 않는다.
  5. 엔진별 신뢰도 분리. raw 에 transport/reliability 플래그를 박는다(API=api_clean).
  6. rate limit·동시성·비용 제어가 audit 의 코어. 엔진별 동시 호출 상한·백오프·타임아웃·
     예산 상한(초과 시 신규 콜 중단, 남은 콜은 skipped_budget 로 기록).

저장 레이아웃:
  brands/<slug>/results/
    raw_responses.json            # 호환뷰: 최신 run · PRIMARY_ENGINE · 성공분 (04 입력)
    latest_run.txt                # 최신 run_id
    audit_metadata.json           # 호환: cost_utils 가 읽음 (primary engine 기준)
    runs/<run_id>/
      responses.jsonl             # ★ 원천. 콜 1건 = 1줄(JSON). 전 엔진·전 status. append-only
      raw_<engine>.json           # 엔진별 성공분 배열 (엔진별 04 파싱용 뷰)
      manifest.json               # run 메타: 엔진/모델/status 카운트/시각/usage/예산

사용법:
  python 03_run_audit.py --brand brands/example_clinic/brand_config.json
  python 03_run_audit.py --brand ... --engines openai,anthropic
  python 03_run_audit.py --brand ... --resume latest        # 크래시 후 멱등 재개
  python 03_run_audit.py --brand ... --resume 20260606-191500
  python 03_run_audit.py --brand ... --max-calls 50
"""

import argparse
import fcntl
import hashlib
import json
import math
import os
import re
import signal
import sys
import tempfile
import threading
import time
from collections import defaultdict, deque
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import contextmanager
from datetime import datetime
from typing import Deque, Dict, Iterable, List, Optional, Set, Tuple

import csv

def load_dotenv():
    # Read dashboard/.env.local if present
    base_dir = os.path.dirname(os.path.abspath(__file__))
    env_local = os.path.join(base_dir, "..", "dashboard", ".env.local")
    if os.path.exists(env_local):
        with open(env_local, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                parts = line.split("=", 1)
                if len(parts) == 2:
                    k = parts[0].strip()
                    v = parts[1].strip()
                    if (v.startswith('"') and v.endswith('"')) or (v.startswith("'") and v.endswith("'")):
                        v = v[1:-1]
                    if k not in os.environ:
                        os.environ[k] = v

load_dotenv()

import config
from config import (
    ANTHROPIC_API_KEY,
    OPENAI_API_KEY,
    REPEAT_COUNT,
    SEED_BASE,
    TEMPERATURE,
)
from _brandcfg import load_brand_config
from run_paths import is_safe_run_id, resolve_run_dir

_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)
from common.registry import LANG_COUNTRY as _REGISTRY_LANG_COUNTRY, lang_from_prompt_id  # noqa: E402

# Resolve final keys favoring OS environment variables
OPENAI_API_KEY_VAL = os.getenv("OPENAI_API_KEY") or OPENAI_API_KEY
ANTHROPIC_API_KEY_VAL = os.getenv("ANTHROPIC_API_KEY") or ANTHROPIC_API_KEY
GEMINI_API_KEY_VAL = os.getenv("GEMINI_API_KEY") or getattr(config, "GEMINI_API_KEY", "")
PERPLEXITY_API_KEY_VAL = os.getenv("PERPLEXITY_API_KEY") or getattr(config, "PERPLEXITY_API_KEY", "")
SEARCHAPI_API_KEY_VAL = os.getenv("SEARCHAPI_API_KEY") or getattr(config, "SEARCHAPI_API_KEY", "")
MAX_CLI_CALLS = 10_000
ALLOWED_CATEGORY_CODES = {"NEUTRAL", "H2H", "COMP_ONLY", "BRAND_ONLY"}
PROMPT_ANALYSIS_FIELDS = {
    "intent_id",
    "intent_source",
    "source_volume",
    "is_longtail",
    "lang",
}
# [재현성] TEMPERATURE 가 config 에 없거나 None 이면 0.7 로 둔다.
# 0.0(완전 결정적)은 실제 소비자 환경보다 다양성이 죽고, 1.0 은 노이즈가 크다.
# 0.7 은 소비자 ChatGPT 기본 동작에 가까워 "실제 사용자가 받는 답변 분포" 측정에 적합.
if TEMPERATURE is None:
    TEMPERATURE = 0.7

# 새 설정 (config 에 없으면 안전한 기본값)
try:
    from config import ENGINES as _ENGINES_CFG
except Exception:
    _ENGINES_CFG = {}
try:
    from config import PRIMARY_ENGINE
except Exception:
    PRIMARY_ENGINE = "openai"
# 위치(국가)별 측정 (gpto 갭 #6 / ChainShift 위치 필터). config.USER_LOCATION=True 일 때만
# user_location 을 엔진에 전달. 기본 False → 기존 동작 불변(하위호환).
try:
    from config import USER_LOCATION as USER_LOCATION_ENABLED
except Exception:
    USER_LOCATION_ENABLED = False

# 언어 태그(prompt_id 접미사) → ISO 국가코드. 다국어 매트릭스(02)와 동기.
# "es"→US: 스페인 시장이 아니라 미국 내 스페인어 사용자를 겨냥하는 프롬프트
# 기준(예: example_brand). 실제 국가 미국 고정은 --country US 로 명시하는 편이 맞고,
# 이 매핑은 --country 미지정 시의 폴백 + prompt_analysis_contract_error 의
# lang 허용값 검증용.
LANG_COUNTRY = dict(_REGISTRY_LANG_COUNTRY)  # 정본: common/registry.json

# M0-B observation contract.  These values describe the API surface that was
# actually called; they must not be inferred later from an empty citations or
# fanout array.  OpenAI's legacy search-preview path is selected by model and
# is resolved separately in _execution_contract().
EXECUTION_CONTRACTS = {
    "anthropic": {
        "execution_surface": "provider_api",
        "api_product": "anthropic_messages",
        "search_policy": "model_choice",
    },
    "gemini": {
        "execution_surface": "provider_api",
        "api_product": "gemini_generate_content",
        "search_policy": "model_choice",
    },
    "perplexity": {
        "execution_surface": "provider_api",
        "api_product": "perplexity_chat_completions",
        "search_policy": "always_on",
    },
    "searchapi": {
        "execution_surface": "search_api",
        "api_product": "searchapi_google_ai_overview",
        "search_policy": "always_on",
    },
}


def _execution_contract(engine: str, model: str = "") -> Dict[str, str]:
    """Return the literal call surface/policy recorded for a provider adapter."""
    if engine == "openai":
        if "search-preview" in str(model).lower():
            return {
                "execution_surface": "provider_api",
                "api_product": "openai_chat_completions_search_preview",
                "search_policy": "always_on",
            }
        return {
            "execution_surface": "provider_api",
            "api_product": "openai_responses",
            "search_policy": "forced",
        }
    return dict(EXECUTION_CONTRACTS.get(engine, {
        "execution_surface": "provider_api",
        "api_product": "unknown",
        "search_policy": "unknown",
    }))


def country_for_prompt(prompt: Dict, fixed_country: Optional[str] = None) -> Optional[str]:
    """user_location 국가를 정한다. 비활성 시 None.

    USER_LOCATION_ENABLED=False(기본)면 항상 None → 호출에 user_location 미포함.
    fixed_country 가 주어지면(예: --country US) 그 값을 모든 프롬프트에 고정
    적용한다 — 한 시장(예: 미국)을 여러 언어(en/es 등)로 겨냥하는 브랜드는
    "언어 = 국가" 1:1 가정(아래 접미사 규칙)이 안 맞기 때문. 미지정 시엔
    기존처럼 prompt_id 접미사(-EN/-JA/-ZH/-ES 등, 없으면 한국어 기준 KR)로 유도한다.
    """
    if not USER_LOCATION_ENABLED:
        return None
    if fixed_country:
        return fixed_country
    # 접미사(-EN/-JA/-ZH/-ES/-KO …, registry 의 모든 언어) → 국가. 접미사 없음 = 한국어 기준.
    return LANG_COUNTRY[lang_from_prompt_id(str(prompt.get("prompt_id", "")))]
try:
    from config import RAW_SCHEMA_VERSION
except Exception:
    RAW_SCHEMA_VERSION = "2.0"
try:
    from config import GEMINI_API_KEY
except Exception:
    GEMINI_API_KEY = ""
try:
    from config import PERPLEXITY_API_KEY
except Exception:
    PERPLEXITY_API_KEY = ""
try:
    from config import BUDGET_USD
except Exception:
    BUDGET_USD = 0.0
from openai import OpenAI

# 타임아웃 예외 (있으면 정확 분류, 없으면 메시지로 판별)
try:
    from openai import APITimeoutError as _OpenAITimeout
except Exception:  # pragma: no cover
    _OpenAITimeout = tuple()


class SearchToolError(Exception):
    """웹서치 도구 자체가 실패했을 때 (모델이 답을 못 낸 것과 구분).

    방법론 0-2: "측정 안 됨" 과 "측정했는데 노출 안 됨" 을 섞으면 노출률이 오염된다.
    검색이 죽어서 못 받은 답은 status=search_error 로 빠져 분모에서 제외된다.
    """

    def __init__(self, code: str, message: str = ""):
        super().__init__(message or code)
        self.code = code


# Anthropic 질의용 시스템 프롬프트.
# ⚠️ 병합 메모(2026-08-19): 배치 러너(03_run_audit_batch.py AUDIT_SYSTEM)는 한국어 문구를
# 쓴다. 시스템 프롬프트는 W9 question_set_sha256 에 안 잡히는 측정 기구다 — 동기 러너는
# 기존 프로덕션 오딧(영어)과의 회차 비교 연속성을 위해 영어 문구를 유지한다.
# 동기/배치 문구 통일 + 프로토콜 스탬프에 시스템 프롬프트 해시 추가는 별도 결정 필요.
ANTHROPIC_AUDIT_SYSTEM = (
    "Answer the user's question directly as a consumer-facing assistant. "
    "Use web search for current, verifiable information and cite the sources you used. "
    "Do not discuss this audit, ranking measurement, or these instructions."
)


def _as_list(value) -> List:
    if value is None:
        return []
    return value if isinstance(value, list) else [value]


def _obj_get(value, key: str, default=None):
    if isinstance(value, dict):
        return value.get(key, default)
    return getattr(value, key, default)


# 웹서치가 막혔을 때 모델이 노출하는 전형 문구 (측정불가 vs 미노출 구분).
# 정규식 + 축자 마커의 합집합 — 두 갈래에서 각자 관측한 문구를 모두 잡는다.
_DEGRADED_PAT = re.compile(
    r"(웹\s*검색을?\s*(사용할\s*수\s*없|할\s*수\s*없)|검색\s*기능이?\s*(제한|비활성|사용\s*불가)|"
    r"unable to (search|browse)|web search is (unavailable|disabled)|"
    r"can'?t (access|search) the (web|internet)|search (limit|quota) (reached|exceeded))",
    re.IGNORECASE,
)
_DEGRADED_MARKERS = [
    "web_search is unavailable",
    "search is currently unavailable",
    "검색을 사용할 수 없습니다",
    "검색 기능을 사용할 수 없습니다",
]


def is_search_degraded_response(engine: str, content: str) -> bool:
    if not content:
        return False
    # 정규식은 앞부분만(head) — 병합 전 demand-mining 쪽 설계 유지. 마커 목록은
    # 병합 전 main 이 전문(全文)을 봤었다 — 앞부분만 보면 서두 이후에야 나오는
    # 검색불가 문구를 놓쳐 노출률 분모/분자를 오염시킨다(측정 신뢰도 회귀).
    # 두 검사를 합집합으로 유지: 정규식=head, 마커=전문.
    if _DEGRADED_PAT.search(content[:400]):
        return True
    low = content.lower()
    return any(marker in low for marker in _DEGRADED_MARKERS)


# ────────────────────────────────────────────────────────────────────
# 입력 로더
# ────────────────────────────────────────────────────────────────────
def load_prompts(filepath: str, brand_slug: Optional[str] = None) -> List[Dict]:
    # 프롬프트 정본은 Supabase prompts 테이블이지만, 03은 실행 캐시인 prompts.csv만 읽는다.
    # 감사 시작/CLI 실행 전 pipeline/tools/export_prompts.py로 DB -> CSV를 갱신한다.
    prompts = []
    with open(filepath, "r", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        fieldnames = {
            str(field or "").strip()
            for field in (reader.fieldnames or [])
            if str(field or "").strip()
        }
        analysis_contract_status = (
            "complete"
            if PROMPT_ANALYSIS_FIELDS.issubset(fieldnames)
            else "degraded_contract"
        )
        for row in reader:
            # Empty physical lines are harmless. Any non-empty malformed row is
            # retained so the paid-run boundary can reject it instead of silently
            # shrinking the denominator.
            if not any(str(value or "").strip() for value in row.values()):
                continue
            prompts.append(
                {
                    "prompt_id": (row.get("prompt_id") or "").strip(),
                    "category_code": (row.get("category_code") or "").strip().upper(),
                    "category": (row.get("category") or "").strip(),
                    "subcategory": (row.get("subcategory") or row.get("sub_angle") or "").strip(),
                    "prompt_text": (row.get("prompt_text") or "").strip(),
                    "target_competitor": (row.get("target_competitor") or "").strip(),
                    # M0-B: preserve upstream intent metadata verbatim.  These
                    # fields deliberately remain outside prompt_hash so a
                    # metadata-only correction never causes a paid provider
                    # response to be fetched again.
                    "intent_id": (row.get("intent_id") or "").strip(),
                    "intent_source": (row.get("intent_source") or "").strip(),
                    "source_volume": (row.get("source_volume") or "").strip(),
                    "is_longtail": (row.get("is_longtail") or "").strip(),
                    "lang": (row.get("lang") or "").strip().lower(),
                    "prompt_analysis_contract_status": analysis_contract_status,
                }
            )
    return prompts


def prompt_contract_error(prompts: List[Dict]) -> str:
    """Return a fail-closed error before any audit provider can be called."""
    if not prompts:
        return "프롬프트 행이 없습니다"
    seen: Set[str] = set()
    for row_number, prompt in enumerate(prompts, start=2):
        prompt_id = str(prompt.get("prompt_id") or "").strip()
        prompt_text = str(prompt.get("prompt_text") or "").strip()
        category_code = str(prompt.get("category_code") or "").strip().upper()
        target = str(prompt.get("target_competitor") or "").strip()
        if not prompt_id or not prompt_text:
            return f"prompts.csv {row_number}행 prompt_id/prompt_text 누락"
        if "|" in prompt_id:
            return f"prompts.csv {row_number}행 prompt_id에 예약 문자 '|' 사용"
        if prompt_id in seen:
            return f"prompts.csv prompt_id 중복: {prompt_id}"
        seen.add(prompt_id)
        if category_code not in ALLOWED_CATEGORY_CODES:
            return (
                f"prompts.csv {row_number}행 category_code 오류: "
                f"{category_code or '(blank)'}"
            )
        if category_code in {"H2H", "COMP_ONLY"} and not target:
            return (
                f"prompts.csv {row_number}행 {category_code}의 "
                "target_competitor 누락"
            )
    return ""


def prompt_analysis_contract_error(prompts: List[Dict]) -> str:
    """Reject a new paid run when the execution cache predates M0-B columns."""
    degraded = [
        str(prompt.get("prompt_id") or "").strip() or "(blank)"
        for prompt in prompts
        if prompt.get("prompt_analysis_contract_status") != "complete"
    ]
    if not degraded:
        valid_longtail = {"Y", "N", "T", "F", "TRUE", "FALSE", "1", "0"}
        for row_number, prompt in enumerate(prompts, start=2):
            lang = str(prompt.get("lang") or "").strip().lower()
            longtail = str(prompt.get("is_longtail") or "").strip().upper()
            if lang not in LANG_COUNTRY:
                return (
                    f"prompts.csv {row_number}행 lang 오류: {lang or '(blank)'}; "
                    f"허용값={','.join(sorted(LANG_COUNTRY))}"
                )
            if longtail not in valid_longtail:
                return (
                    f"prompts.csv {row_number}행 is_longtail 오류: "
                    f"{longtail or '(blank)'}"
                )
        return ""
    return (
        "prompts.csv에 M0-B intent 컬럼이 없습니다 "
        f"({', '.join(sorted(PROMPT_ANALYSIS_FIELDS))}); "
        "0012_prompt_intent_contract.sql 적용 후 export_prompts.py로 다시 내보내세요"
    )


def prompt_hash(prompt: Dict) -> str:
    canonical = {
        key: str(prompt.get(key, "")).strip()
        for key in (
            "prompt_id", "prompt_text", "category_code", "category",
            "subcategory", "target_competitor",
        )
    }
    payload = json.dumps(canonical, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _prompt_stratum(prompt: Dict) -> Tuple[str, str, str]:
    return (
        str(prompt.get("category_code") or prompt.get("category") or "").strip().upper(),
        str(prompt.get("subcategory") or "").strip().casefold(),
        str(prompt.get("target_competitor") or "").strip().casefold(),
    )


def _interleave_queues(queues: Dict[str, Deque]) -> Deque:
    output: Deque = deque()
    keys = sorted(queues)
    while keys:
        next_keys = []
        for key in keys:
            output.append(queues[key].popleft())
            if queues[key]:
                next_keys.append(key)
        keys = next_keys
    return output


def _hierarchical_bucket_order(buckets: Dict[Tuple[str, ...], Deque]) -> Deque:
    """Interleave each stratum dimension before taking a second item from a peer."""
    if not buckets:
        return deque()
    if len(next(iter(buckets))) == 0:
        return deque(next(iter(buckets.values())))
    grouped: Dict[str, Dict[Tuple[str, ...], Deque]] = defaultdict(dict)
    for key, values in buckets.items():
        grouped[key[0]][key[1:]] = values
    return _interleave_queues({
        key: _hierarchical_bucket_order(children) for key, children in grouped.items()
    })


def stratified_prompt_order(prompts: Iterable[Dict]) -> List[Dict]:
    """Deterministic round-robin across category/subcategory/competitor strata."""
    buckets: Dict[Tuple[str, str, str], Deque[Dict]] = defaultdict(deque)
    for prompt in sorted(prompts, key=lambda p: (str(p.get("prompt_id", "")), prompt_hash(p))):
        buckets[_prompt_stratum(prompt)].append(prompt)
    return list(_hierarchical_bucket_order(buckets))


def _repeat_routes(audit_settings: Dict, repeat_count: int) -> Dict[str, int]:
    configured = (
        audit_settings.get("category_repeat_count")
        or audit_settings.get("repeat_count_by_category")
        or getattr(config, "AUDIT_CATEGORY_REPEAT_COUNT", None)
    )
    if not isinstance(configured, dict):
        configured = {"H2H": repeat_count, "BRAND_ONLY": repeat_count, "*": 1}
    routes: Dict[str, int] = {}
    for key, value in configured.items():
        try:
            routes[str(key).strip().upper()] = min(repeat_count, max(1, int(value)))
        except (TypeError, ValueError):
            continue
    routes.setdefault("*", min(repeat_count, 1))
    return routes


def _repeat_for(prompt: Dict, routes: Dict[str, int]) -> int:
    category = str(prompt.get("category_code") or prompt.get("category") or "").strip().upper()
    return routes.get(category, routes.get("*", 1))


def stratified_task_order(tasks: Iterable[Tuple[str, Dict, int]]) -> List[Tuple[str, Dict, int]]:
    """Round-robin tasks across engine and prompt strata; repeats come after r1."""
    engine_buckets: Dict[str, Dict[Tuple[str, str, str], Deque[Tuple[str, Dict, int]]]] = defaultdict(
        lambda: defaultdict(deque)
    )
    for task in sorted(tasks, key=lambda t: (t[2], str(t[1].get("prompt_id", "")), t[0])):
        engine, prompt, _ = task
        engine_buckets[engine][_prompt_stratum(prompt)].append(task)
    return list(_interleave_queues({
        engine: _hierarchical_bucket_order(buckets) for engine, buckets in engine_buckets.items()
    }))


def build_call_plan(
    prompts: List[Dict],
    engine_names: Iterable[str],
    primary_engine: str,
    repeat_count: int,
    audit_settings: Dict,
    secondary_sample_override: Optional[int] = None,
) -> Tuple[List[Tuple[str, Dict, int]], Dict]:
    """Build the full deterministic plan before resume/max-calls filtering."""
    names = sorted(set(engine_names))
    if primary_engine in names:
        names.remove(primary_engine)
        names.insert(0, primary_engine)
    primary_full = bool(
        audit_settings.get("primary_full", getattr(config, "AUDIT_PRIMARY_FULL", True))
    )
    raw_sample = secondary_sample_override
    if raw_sample is None:
        raw_sample = audit_settings.get(
            "secondary_sample_size", getattr(config, "AUDIT_SECONDARY_SAMPLE_SIZE", 30)
        )
    try:
        secondary_sample = max(0, int(raw_sample))
    except (TypeError, ValueError):
        secondary_sample = 30
    routes = _repeat_routes(audit_settings, repeat_count)
    ordered_prompts = stratified_prompt_order(prompts)
    tasks: List[Tuple[str, Dict, int]] = []
    engine_meta: Dict[str, Dict] = {}
    for engine in names:
        use_full = engine == primary_engine and primary_full
        chosen = ordered_prompts if (use_full or secondary_sample == 0) else ordered_prompts[:secondary_sample]
        engine_meta[engine] = {
            "prompt_count": len(chosen),
            "full_prompt_set": len(chosen) == len(ordered_prompts),
        }
        for prompt in chosen:
            for run_number in range(1, _repeat_for(prompt, routes) + 1):
                tasks.append((engine, prompt, run_number))
    ordered_tasks = stratified_task_order(tasks)
    for engine in names:
        engine_meta[engine]["planned_calls"] = sum(1 for task in ordered_tasks if task[0] == engine)
    return ordered_tasks, {
        "primary_full": primary_full,
        "secondary_sample_size": secondary_sample,
        "category_repeat_count": routes,
        "engines": engine_meta,
    }


# ────────────────────────────────────────────────────────────────────
# usage 정규화
# ────────────────────────────────────────────────────────────────────
def _usage_openai_chat(usage) -> Dict:
    pd = getattr(usage, "prompt_tokens_details", None)
    cd = getattr(usage, "completion_tokens_details", None)
    return {
        "prompt_tokens": getattr(usage, "prompt_tokens", 0) or 0,
        "completion_tokens": getattr(usage, "completion_tokens", 0) or 0,
        "total_tokens": getattr(usage, "total_tokens", 0) or 0,
        "cached_tokens": (getattr(pd, "cached_tokens", 0) or 0) if pd else 0,
        "reasoning_tokens": (getattr(cd, "reasoning_tokens", 0) or 0) if cd else 0,
    }


def _usage_openai_resp(usage) -> Dict:
    return {
        "prompt_tokens": getattr(usage, "input_tokens", 0) or 0,
        "completion_tokens": getattr(usage, "output_tokens", 0) or 0,
        "total_tokens": getattr(usage, "total_tokens", 0) or 0,
        "cached_tokens": getattr(getattr(usage, "input_tokens_details", None), "cached_tokens", 0) or 0,
        "reasoning_tokens": getattr(getattr(usage, "output_tokens_details", None), "reasoning_tokens", 0) or 0,
    }


def _empty_usage() -> Dict:
    return {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0, "cached_tokens": 0, "reasoning_tokens": 0}


# ────────────────────────────────────────────────────────────────────
# 엔진 어댑터 — 각 함수는 legacy citations/fanout과 함께 M0-B 실행·관측 계약을 반환
# (web_search 가 켜진 상태로 "사용자 질문에 답하는" 역할)
# fanout_queries = 모델이 실제로 던진 검색 서브쿼리(query fan-out). 없으면 [].
# ────────────────────────────────────────────────────────────────────
def _dedupe_keep_order(items: List[str]) -> List[str]:
    seen, out = set(), []
    for it in items:
        s = (it or "").strip()
        if s and s not in seen:
            seen.add(s)
            out.append(s)
    return out


def _source_observation(
    url: str,
    title: str,
    stage: str,
    provider_semantics: str,
) -> Dict[str, str]:
    """Build one normalized, observed source item without collapsing stages."""
    return {
        "url": str(url or "").strip(),
        "title": str(title or "").strip(),
        "stage": stage,
        "provider_semantics": provider_semantics,
        "observation_status": "observed",
    }


def _append_legacy_citation(citations: List[Dict], seen: Set[str], url: str, title: str) -> None:
    """Keep the pre-M0 citations contract while source_observations becomes canonical."""
    normalized_url = str(url or "").strip()
    if normalized_url and normalized_url not in seen:
        seen.add(normalized_url)
        citations.append({"url": normalized_url, "title": str(title or "").strip()})


def _adapter_observation_fields(
    *,
    fanout: str,
    retrieval: str,
    citation: str,
    sources: Optional[List[Dict]] = None,
) -> Dict:
    return {
        "fanout_observation_status": fanout,
        "retrieval_observation_status": retrieval,
        "citation_observation_status": citation,
        "source_observations": list(sources or []),
    }


def call_openai(
    client: OpenAI,
    model: str,
    prompt_text: str,
    timeout_s: float,
    *,
    temperature: Optional[float] = None,
    seed: Optional[int] = None,
    country: Optional[str] = None,
    reasoning_effort: Optional[str] = None,
    max_output_tokens: int = 2048,
    max_tool_calls: int = 3,
) -> Dict:
    c = client.with_options(timeout=timeout_s)
    if "search-preview" in model.lower():
        # 주의: gpt-4o-search-preview 계열은 temperature 파라미터를 받지 않는다
        # (지원 안 하는 모델에 넘기면 400). seed 는 chat.completions 에서 지원.
        kwargs = dict(
            model=model,
            messages=[{"role": "user", "content": prompt_text}],
            web_search_options={},
            max_tokens=max_output_tokens,
        )
        if seed is not None:
            kwargs["seed"] = seed
        resp = c.chat.completions.create(**kwargs)
        msg = resp.choices[0].message
        citations, seen, source_observations = [], set(), []
        for a in getattr(msg, "annotations", None) or []:
            if getattr(a, "type", None) != "url_citation":
                continue
            uc = getattr(a, "url_citation", None)
            url = getattr(uc, "url", "") if uc else ""
            title = getattr(uc, "title", "") if uc else ""
            if url:
                source_observations.append(_source_observation(
                    url, title, "inline_citation",
                    "openai.chat.message.annotations.url_citation",
                ))
                _append_legacy_citation(citations, seen, url, title)
        return {
            "content": msg.content or "",
            "citations": citations,
            "fanout_queries": [],  # legacy search-preview 는 검색 쿼리를 노출하지 않음
            "search_calls": 1,
            "model_returned": getattr(resp, "model", model),
            "usage": _usage_openai_chat(resp.usage),
            **_execution_contract("openai", model),
            **_adapter_observation_fields(
                fanout="provider_hidden",
                retrieval="provider_hidden",
                citation="observed",
                sources=source_observations,
            ),
        }
    # gpt-5.x — Responses API
    # Responses API 는 temperature 를 지원하지만 seed 파라미터는 아직 받지 않는다.
    # 위치(국가)별 측정: country 가 있으면 web_search 툴에 user_location 부여(승인된 옵션).
    # legacy search-preview 경로는 포맷이 달라 위험하므로 미적용(Responses 경로만).
    web_search_tool: Dict = {"type": "web_search"}
    if country:
        web_search_tool["user_location"] = {"type": "approximate", "country": country}
    resp_kwargs = dict(
        model=model,
        input=prompt_text,
        tools=[web_search_tool],
        tool_choice="required",
        max_output_tokens=max_output_tokens,
        # Keep the server-side search fan-out within the same bound reserved
        # by BudgetTracker. (Legacy search-preview performs one search call.)
        max_tool_calls=max(1, int(max_tool_calls)),
        # 검색이 참조한 소스 목록 공개 요청 — Claude 의 web_search_tool_result 에
        # 대응하는 retrieval 관측면. 없으면 search_result stage 를 기록할 수 없다.
        include=["web_search_call.action.sources"],
    )
    if temperature is not None:
        resp_kwargs["temperature"] = temperature
    if reasoning_effort:
        resp_kwargs["reasoning"] = {"effort": reasoning_effort}
    resp = c.responses.create(**resp_kwargs)
    citations, seen, source_observations = [], set(), []
    fanout: List[str] = []
    search_calls = 0
    retrieval_surface_seen = False
    for item in getattr(resp, "output", None) or []:
        # web_search_call 아이템에 모델이 실제로 던진 검색 쿼리(query fan-out)와
        # include 로 요청한 참조 소스 목록(action.sources)이 담긴다.
        if getattr(item, "type", None) == "web_search_call":
            search_calls += 1
            action = getattr(item, "action", None)
            q = getattr(action, "query", None) if action else None
            if q:
                fanout.append(str(q))
            for s in (getattr(action, "sources", None) or []) if action else []:
                url = getattr(s, "url", None) or (s.get("url") if isinstance(s, dict) else None)
                if url:
                    retrieval_surface_seen = True
                    # sources 는 URL 만 공개한다 (title 없음 — 2026-07 실호출 확인).
                    source_observations.append(_source_observation(
                        url, "", "search_result",
                        "openai.web_search_call.action.sources",
                    ))
        for content in getattr(item, "content", None) or []:
            for a in getattr(content, "annotations", None) or []:
                if getattr(a, "type", None) != "url_citation":
                    continue
                url = getattr(a, "url", "") or ""
                title = getattr(a, "title", "") or ""
                if url:
                    source_observations.append(_source_observation(
                        url, title, "inline_citation",
                        "openai.responses.output.content.annotations.url_citation",
                    ))
                    _append_legacy_citation(citations, seen, url, title)
    if fanout:
        fanout_status = "observed"
    elif search_calls:
        fanout_status = "extraction_failed"
    else:
        fanout_status = "not_triggered"
    return {
        "content": resp.output_text or "",
        "citations": citations,
        "fanout_queries": _dedupe_keep_order(fanout),
        "search_calls": search_calls,
        "model_returned": getattr(resp, "model", model),
        "usage": _usage_openai_resp(resp.usage),
        **_execution_contract("openai", model),
        **_adapter_observation_fields(
            fanout=fanout_status,
            retrieval=(
                "observed"
                if retrieval_surface_seen
                else ("extraction_failed" if search_calls else "not_triggered")
            ),
            citation="observed",
            sources=source_observations,
        ),
    }


def call_anthropic(
    client,
    model: str,
    prompt_text: str,
    timeout_s: float,
    *,
    temperature: Optional[float] = None,
    seed: Optional[int] = None,
    country: Optional[str] = None,  # user_location (OpenAI 경로만 적용; 그 외 무시)
    web_search_max_uses: int = 10,
    effort: Optional[str] = None,
    max_output_tokens: int = 2048,
) -> Dict:
    # Anthropic Messages API 는 temperature 를 지원하지만 seed 는 받지 않는다.
    msg_kwargs = dict(
        model=model,
        max_tokens=max_output_tokens,
        system=ANTHROPIC_AUDIT_SYSTEM,
        messages=[{"role": "user", "content": prompt_text}],
        tools=[{
            "type": "web_search_20260318",
            "name": "web_search",
            # claude-haiku-4-5 does not support programmatic tool calling.
            # Restrict this server tool to direct model calls so the provider
            # does not select a programmatic-only default caller.
            "allowed_callers": ["direct"],
            "max_uses": web_search_max_uses,
            # response_inclusion="excluded" 를 주면 web_search_tool_result 블록이
            # 응답에서 빠져 인용 출처를 하나도 기록 못 한다(111콜 전부 인용 0건이었다).
            # 방법론은 인용 출처 계측이 핵심이므로 결과를 포함시킨다.
        }],
    )
    if temperature is not None:
        msg_kwargs["temperature"] = temperature
    if effort:
        msg_kwargs["output_config"] = {"effort": effort}
    resp = client.with_options(timeout=timeout_s).messages.create(**msg_kwargs)
    parts, citations, seen, fanout, search_errors = [], [], set(), [], []
    source_observations: List[Dict] = []
    retrieval_surface_seen = False
    search_calls = 0
    for block in getattr(resp, "content", None) or []:
        btype = getattr(block, "type", None)
        if btype == "server_tool_use":
            search_calls += 1
            # web_search 도구 호출 — input.query 에 검색 쿼리(fan-out)가 담긴다.
            binp = getattr(block, "input", None) or {}
            q = binp.get("query") if isinstance(binp, dict) else getattr(binp, "query", None)
            if q:
                fanout.append(str(q))
        if btype == "text":
            parts.append(getattr(block, "text", "") or "")
            for cit in getattr(block, "citations", None) or []:
                url = getattr(cit, "url", None)
                title = getattr(cit, "title", "") or ""
                if url:
                    source_observations.append(_source_observation(
                        url, title, "inline_citation", "anthropic.text.citations",
                    ))
                    _append_legacy_citation(citations, seen, url, title)
        elif btype == "web_search_tool_result":
            retrieval_surface_seen = True
            for r in _as_list(getattr(block, "content", None)):
                rtype = _obj_get(r, "type", "")
                if rtype == "web_search_tool_result_error":
                    search_errors.append(_obj_get(r, "error_code", "web_search_error"))
                    continue
                url = _obj_get(r, "url", None)
                title = _obj_get(r, "title", "") or ""
                if url:
                    source_observations.append(_source_observation(
                        url, title, "search_result", "anthropic.web_search_tool_result",
                    ))
    content = "".join(parts).strip()
    if search_errors:
        code = search_errors[0]
        raise SearchToolError(code, f"Anthropic web_search failed: {', '.join(search_errors)}")
    if is_search_degraded_response("anthropic", content):
        raise SearchToolError("search_degraded_response", "Claude exposed web-search limit/unavailable text")
    usage = resp.usage
    inp = getattr(usage, "input_tokens", 0) or 0
    out = getattr(usage, "output_tokens", 0) or 0
    if fanout:
        fanout_status = "observed"
    elif search_calls:
        fanout_status = "extraction_failed"
    else:
        fanout_status = "not_triggered"
    return {
        "content": content,
        "citations": citations,
        "fanout_queries": _dedupe_keep_order(fanout),
        "search_calls": search_calls,
        "model_returned": getattr(resp, "model", model),
        "usage": {
            "prompt_tokens": inp,
            "completion_tokens": out,
            "total_tokens": inp + out,
            "cached_tokens": getattr(usage, "cache_read_input_tokens", 0) or 0,
            "reasoning_tokens": 0,
        },
        **_execution_contract("anthropic", model),
        **_adapter_observation_fields(
            fanout=fanout_status,
            retrieval=(
                "observed"
                if retrieval_surface_seen
                else ("extraction_failed" if search_calls else "not_triggered")
            ),
            citation="observed",
            sources=source_observations,
        ),
    }


def call_gemini(
    client,
    model: str,
    prompt_text: str,
    timeout_s: float,
    *,
    temperature: Optional[float] = None,
    seed: Optional[int] = None,
    country: Optional[str] = None,  # user_location (OpenAI 경로만 적용; 그 외 무시)
    max_output_tokens: int = 2048,
    **_: Dict,
) -> Dict:
    from google.genai import types

    cfg_kwargs = dict(
        tools=[types.Tool(google_search=types.GoogleSearch())],
        http_options=types.HttpOptions(timeout=int(timeout_s * 1000)),
        max_output_tokens=max_output_tokens,
    )
    if temperature is not None:
        cfg_kwargs["temperature"] = temperature
    resp = client.models.generate_content(
        model=model,
        contents=prompt_text,
        config=types.GenerateContentConfig(**cfg_kwargs),
    )
    citations, seen, fanout = [], set(), []
    source_observations: List[Dict] = []
    fanout_surface_seen = False
    grounded = False
    for cand in getattr(resp, "candidates", None) or []:
        gm = getattr(cand, "grounding_metadata", None)
        # google_search 가 실제로 던진 검색어 목록 (query fan-out).
        web_search_queries = getattr(gm, "web_search_queries", None)
        if web_search_queries is not None:
            fanout_surface_seen = True
        for q in web_search_queries or []:
            if q:
                grounded = True
                fanout.append(str(q))
        for ch in getattr(gm, "grounding_chunks", None) or []:
            grounded = True
            web = getattr(ch, "web", None)
            url = getattr(web, "uri", None) if web else None
            title = (getattr(web, "title", "") if web else "") or ""
            if url:
                source_observations.append(_source_observation(
                    url, title, "grounding_chunk",
                    "gemini.grounding_metadata.grounding_chunks.web",
                ))
                _append_legacy_citation(citations, seen, url, title)
    um = getattr(resp, "usage_metadata", None)
    return {
        "content": getattr(resp, "text", "") or "",
        "citations": citations,
        "fanout_queries": _dedupe_keep_order(fanout),
        # Gemini grounds/bills per grounded prompt, not per fan-out query.
        "search_calls": int(grounded),
        "model_returned": model,
        "usage": {
            "prompt_tokens": getattr(um, "prompt_token_count", 0) or 0,
            "completion_tokens": getattr(um, "candidates_token_count", 0) or 0,
            "total_tokens": getattr(um, "total_token_count", 0) or 0,
            "cached_tokens": getattr(um, "cached_content_token_count", 0) or 0,
            "reasoning_tokens": 0,
        },
        **_execution_contract("gemini", model),
        **_adapter_observation_fields(
            fanout="observed" if fanout_surface_seen else "not_triggered",
            retrieval=("provider_hidden" if grounded or fanout_surface_seen else "not_triggered"),
            citation="observed",
            sources=source_observations,
        ),
    }


def call_perplexity(
    client: OpenAI,
    model: str,
    prompt_text: str,
    timeout_s: float,
    *,
    temperature: Optional[float] = None,
    seed: Optional[int] = None,
    country: Optional[str] = None,  # user_location (OpenAI 경로만 적용; 그 외 무시)
    max_output_tokens: int = 2048,
    **_: Dict,
) -> Dict:
    # Perplexity 는 OpenAI 호환 chat.completions — temperature 지원, seed 는 무시될 수 있으나
    # 호환 시그니처라 넘겨도 안전(미지원 시 서버가 무시).
    pcfg = dict(
        model=model,
        messages=[{"role": "user", "content": prompt_text}],
        max_tokens=max_output_tokens,
    )
    if temperature is not None:
        pcfg["temperature"] = temperature
    resp = client.with_options(timeout=timeout_s).chat.completions.create(**pcfg)
    msg = resp.choices[0].message
    citations, seen, source_observations = [], set(), []
    provider_citations = getattr(resp, "citations", None)
    for url in provider_citations or []:
        if isinstance(url, str) and url:
            source_observations.append(_source_observation(
                url, "", "provider_reference", "perplexity.citations",
            ))
            _append_legacy_citation(citations, seen, url, "")
    search_results = getattr(resp, "search_results", None)
    for sr in search_results or []:
        url = sr.get("url") if isinstance(sr, dict) else getattr(sr, "url", None)
        title = (sr.get("title") if isinstance(sr, dict) else getattr(sr, "title", "")) or ""
        if url:
            source_observations.append(_source_observation(
                url, title, "search_result", "perplexity.search_results",
            ))
    return {
        "content": msg.content or "",
        "citations": citations,
        "fanout_queries": [],  # Perplexity 는 검색 쿼리를 별도 노출하지 않음
        "search_calls": 1,
        "model_returned": getattr(resp, "model", model),
        "usage": _usage_openai_chat(resp.usage),
        **_execution_contract("perplexity", model),
        **_adapter_observation_fields(
            fanout="provider_hidden",
            retrieval="observed" if search_results is not None else "provider_hidden",
            citation="observed" if provider_citations is not None else "provider_hidden",
            sources=source_observations,
        ),
    }

def _render_ai_overview_blocks(blocks) -> str:
    """SearchApi ai_overview.text_blocks 를 평문으로 조립.

    markdown 필드가 목록/캐러셀 블록을 누락하는 케이스가 있어(2026-07 raw 실측),
    구조화 블록에서 직접 복원한다. 텍스트 키는 응답에 따라 answer/snippet/text/title 로 흔들린다.
    """
    parts: List[str] = []

    def text_of(node: Dict) -> str:
        for key in ("answer", "snippet", "text"):
            val = node.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
        return ""

    def render(node, depth: int = 0) -> None:
        if isinstance(node, str):
            if node.strip():
                parts.append(node.strip())
            return
        if not isinstance(node, dict):
            return
        if node.get("type") == "video":
            return
        title = node.get("title")
        body = text_of(node)
        prefix = "- " if depth > 0 else ""
        if isinstance(title, str) and title.strip() and title.strip() != body:
            parts.append(f"{prefix}{title.strip()}" + (f": {body}" if body else ""))
        elif body:
            parts.append(f"{prefix}{body}")
        for item in node.get("list") or []:
            render(item, depth + 1)
        for sub in node.get("text_blocks") or []:
            render(sub, depth)

    for block in blocks or []:
        render(block)
    return "\n".join(parts)


def _ai_overview_visible_len(text: str) -> int:
    """링크 URL·인용 번호를 제외한 실질 본문 길이 (markdown vs 조립본 공정 비교용)."""
    import re
    stripped = re.sub(r"\(https?://[^)]+\)|\[\d+\]", "", text or "")
    return len(stripped)


class AiOverviewFetchError(RuntimeError):
    """AI Overview 가 있다는 응답(page_token)을 받았는데 본문을 못 가져왔다."""


class SearchApiHTTPError(RuntimeError):
    """searchapi 가 HTTP 오류로 답했다. status_code 를 실어 classify_call_error 가 429·401 을 가른다.

    requests.HTTPError 문구에는 api_key 가 든 URL 이 들어 있어 envelope·manifest 로 새므로 쓰지 않는다.
    """

    def __init__(self, status_code: int, detail: str = ""):
        self.status_code = status_code
        super().__init__(f"searchapi HTTP {status_code}" + (f": {detail}" if detail else ""))


def _searchapi_error_detail(resp) -> str:
    """오류 응답 본문의 사람이 읽는 문구만(키 가림). 형식을 모르면 빈 문자열."""
    try:
        body = resp.json()
    except Exception:
        return ""
    message = (body.get("error") or body.get("message") or "") if isinstance(body, dict) else ""
    if isinstance(message, dict):
        message = message.get("message") or ""
    text = str(message or "")
    if SEARCHAPI_API_KEY_VAL:
        text = text.replace(SEARCHAPI_API_KEY_VAL, "[redacted]")
    return text[:200]


def call_searchapi(
    client,
    model: str,
    prompt_text: str,
    timeout_s: float,
    *,
    temperature: Optional[float] = None,
    seed: Optional[int] = None,
    country: Optional[str] = None,
    **_: Dict,
) -> Dict:
    import requests
    # SearchApi.io 구글 AI Overview API 연동
    url = "https://www.searchapi.io/api/v1/search"
    params = {
        "engine": "google",
        "q": prompt_text,
        "api_key": SEARCHAPI_API_KEY_VAL,
        "hl": "ko",
        "gl": "kr",
        "num": "10"
    }
    
    resp = requests.get(url, params=params, timeout=timeout_s)
    if not resp.ok:
        raise SearchApiHTTPError(int(resp.status_code), _searchapi_error_detail(resp))
    data = resp.json()
    
    ai_overview = data.get("ai_overview", {})
    
    # 2-Step Checking: 만약 text가 전혀 없고 page_token만 있다면 google_ai_overview 엔진 호출
    page_token = ai_overview.get("page_token")
    search_calls = 1
    if not ai_overview.get("markdown") and not ai_overview.get("text_blocks") and page_token:
        params_token = {
            "engine": "google_ai_overview",
            "page_token": page_token,
            "api_key": SEARCHAPI_API_KEY_VAL,
        }
        # 본문을 못 가져왔는데 빈 응답으로 두면 "AI Overview 없음"으로 잘못 기록된다. 실패로 남긴다.
        # requests 예외 문구에는 api_key 가 든 URL 이 있어 그대로 옮기지 않는다.
        try:
            resp_token = requests.get(url, params=params_token, timeout=timeout_s)
            search_calls += 1
            if not resp_token.ok:
                raise AiOverviewFetchError(f"google_ai_overview HTTP {resp_token.status_code}")
            ai_overview = resp_token.json()
        except AiOverviewFetchError:
            raise
        except Exception as e:
            raise AiOverviewFetchError(f"google_ai_overview {type(e).__name__}") from None
            
    # markdown 이 목록/캐러셀 블록을 누락하는 케이스가 있어, text_blocks 조립본과
    # 비교해 실질 본문이 더 많은 쪽을 채택한다 (링크 URL 은 길이 비교에서 제외).
    content = ai_overview.get("markdown") or ""
    blocks_text = _render_ai_overview_blocks(ai_overview.get("text_blocks"))
    if _ai_overview_visible_len(blocks_text) > _ai_overview_visible_len(content):
        content = blocks_text
        
    citations = []
    seen = set()
    source_observations: List[Dict] = []
    for ref in ai_overview.get("reference_links", []):
        url_link = ref.get("link") or ref.get("url") or ""
        title = ref.get("title") or ""
        if url_link:
            source_observations.append(_source_observation(
                url_link, title, "provider_reference",
                "searchapi.ai_overview.reference_links",
            ))
            _append_legacy_citation(citations, seen, url_link, title)
            
    return {
        "content": content,
        "citations": citations,
        # The submitted user question is the API request, not an AI-generated
        # retrieval fanout.  prompt_text already preserves that original query.
        "fanout_queries": [],
        "search_calls": search_calls,
        "model_returned": "google-ai-overview",
        "usage": {
            "prompt_tokens": 0,
            "completion_tokens": 0,
            "total_tokens": 0,
            "cached_tokens": 0,
            "reasoning_tokens": 0,
        },
        **_execution_contract("searchapi", model),
        **_adapter_observation_fields(
            fanout="provider_hidden",
            retrieval="provider_hidden",
            citation="observed",
            sources=source_observations,
        ),
    }


ADAPTERS = {
    "openai": call_openai,
    "anthropic": call_anthropic,
    "gemini": call_gemini,
    "perplexity": call_perplexity,
    "searchapi": call_searchapi,
}


# ────────────────────────────────────────────────────────────────────
# 엔진 가용성 / 클라이언트
# ────────────────────────────────────────────────────────────────────
def _key_ok(val: str, placeholder_prefixes=("sk-...", "sk-ant-...")) -> bool:
    return bool(val) and not any(val.startswith(p) for p in placeholder_prefixes)


def engine_availability(engine: str) -> Tuple[bool, str]:
    """(사용가능?, 사유). 키/SDK 누락 시 사유 문자열 반환 (silent 아님)."""
    if engine == "openai":
        return (_key_ok(OPENAI_API_KEY_VAL), "OPENAI_API_KEY 없음")
    if engine == "anthropic":
        if not _key_ok(ANTHROPIC_API_KEY_VAL):
            return (False, "ANTHROPIC_API_KEY 없음")
        try:
            import anthropic  # noqa: F401
        except Exception:
            return (False, "anthropic SDK 미설치 (pip install anthropic)")
        return (True, "")
    if engine == "gemini":
        if not _key_ok(GEMINI_API_KEY_VAL):
            return (False, "GEMINI_API_KEY 없음")
        try:
            import google.genai  # noqa: F401
        except Exception:
            return (False, "google-genai SDK 미설치 (pip install google-genai)")
        return (True, "")
    if engine == "perplexity":
        return (_key_ok(PERPLEXITY_API_KEY_VAL), "PERPLEXITY_API_KEY 없음")
    if engine == "searchapi":
        return (bool(SEARCHAPI_API_KEY_VAL), "SEARCHAPI_API_KEY 없음")
    return (False, f"알 수 없는 엔진: {engine}")


def make_client(engine: str):
    if engine == "openai":
        return OpenAI(api_key=OPENAI_API_KEY_VAL, max_retries=0)
    if engine == "anthropic":
        from anthropic import Anthropic

        return Anthropic(api_key=ANTHROPIC_API_KEY_VAL, max_retries=0)
    if engine == "perplexity":
        return OpenAI(
            api_key=PERPLEXITY_API_KEY_VAL,
            base_url="https://api.perplexity.ai",
            max_retries=0,
        )
    if engine == "gemini":
        from google import genai

        return genai.Client(api_key=GEMINI_API_KEY_VAL)
    if engine == "searchapi":
        return None
    raise ValueError(engine)


def resolve_engines(cli_engines: Optional[List[str]]) -> Dict[str, Dict]:
    """실제로 돌릴 엔진 확정. config.ENGINES + (선택)CLI 필터 + 키/SDK 가용성."""
    resolved: Dict[str, Dict] = {}
    requested = list(_ENGINES_CFG.keys())
    if cli_engines:
        requested = [e for e in requested if e in cli_engines]
        for e in cli_engines:
            if e not in _ENGINES_CFG:
                print(f"  ⚠️  --engines '{e}' 는 config.ENGINES 에 없음 — 무시")
    for engine in requested:
        cfg = dict(_ENGINES_CFG[engine])
        if not cfg.get("enabled", True):
            print(f"  ⏭  {engine}: config 에서 enabled=False — 스킵")
            continue
        model = str(cfg.get("model") or "").strip()
        try:
            max_output_tokens = int(cfg.get("max_output_tokens", 2048))
            if max_output_tokens <= 0 or max_output_tokens > 8192:
                raise ValueError
        except (TypeError, ValueError):
            print(f"  ⏭  {engine}: max_output_tokens는 1..8192여야 함 — 스킵")
            continue
        cfg["max_output_tokens"] = max_output_tokens
        try:
            from cost_utils import pricing_error
            price_problem = pricing_error(model, engine)
        except Exception as exc:  # pragma: no cover
            price_problem = f"비용 검증 실패: {exc}"
        if price_problem:
            print(f"  ⏭  {engine}: {price_problem} — 미정가 호출 차단")
            continue
        ok, reason = engine_availability(engine)
        if not ok:
            print(f"  ⏭  {engine}: {reason} — 스킵")
            continue
        try:
            client = make_client(engine)
        except Exception as e:  # pragma: no cover
            print(f"  ⏭  {engine}: 클라이언트 생성 실패 ({e}) — 스킵")
            continue
        resolved[engine] = {**cfg, "client": client}
    return resolved


# ────────────────────────────────────────────────────────────────────
# 비용 상한 + JSONL 원장. 미정가 엔진은 resolve_engines에서 차단된다.
# ────────────────────────────────────────────────────────────────────
class BudgetTracker:
    def __init__(self, limit_usd: float, prior_records: Optional[List[Dict]] = None):
        self.limit = float(limit_usd or 0.0)
        if not math.isfinite(self.limit) or self.limit < 0:
            raise ValueError("audit budget must be finite and nonnegative")
        self._condition = threading.Condition()
        self.active = self.limit > 0
        self.reserved = 0.0
        records = prior_records or []
        self.spent = sum(self._record_cost(record) for record in records)
        samples: Dict[str, List[float]] = defaultdict(list)
        for record in records:
            cost = self._record_cost(record)
            if cost > 0 and record.get("engine"):
                samples[str(record["engine"])].append(cost)
        self._avg_cost = {
            engine: sum(costs) / len(costs) for engine, costs in samples.items() if costs
        }

    @staticmethod
    def _record_cost(record: Dict) -> float:
        if record.get("cost_usd") is not None:
            value = float(record.get("cost_usd") or 0.0)
            if not math.isfinite(value) or value < 0:
                raise ValueError("invalid prior audit cost")
            return value
        try:
            from cost_utils import cost_audit_call
            usage = dict(record.get("usage") or {})
            usage.setdefault("search_calls", record.get("search_calls", 0))
            return cost_audit_call(
                str(record.get("engine") or ""),
                str(record.get("model_requested") or record.get("model_returned") or ""),
                usage,
            )
        except Exception:
            return 0.0

    def estimate(
        self,
        engine: str,
        model: str,
        prompt_text: str,
        max_output_tokens: int,
        search_calls_hint: int = 1,
    ) -> float:
        from cost_utils import cost_audit_call
        envelope_slack = 16_384
        system = ANTHROPIC_AUDIT_SYSTEM if engine == "anthropic" else ""
        input_token_bound = len((system + str(prompt_text or "")).encode("utf-8")) + envelope_slack
        upper_cost = cost_audit_call(engine, model, {
            "prompt_tokens": input_token_bound,
            "completion_tokens": max_output_tokens,
            "cached_tokens": 0,
            "search_calls": max(1, int(search_calls_hint)),
        }, strict=True)
        return max(0.000001, upper_cost)

    def try_reserve(
        self,
        engine: str,
        model: str,
        prompt_text: str,
        max_output_tokens: int,
        search_calls_hint: int = 1,
    ) -> Optional[float]:
        estimate = self.estimate(
            engine, model, prompt_text, max_output_tokens, search_calls_hint
        )
        if not self.active:
            return estimate
        with self._condition:
            while self.spent + self.reserved + estimate > self.limit:
                if self.spent + estimate > self.limit:
                    return None
                self._condition.wait()
            self.reserved += estimate
        return estimate

    def release(self, reserved_usd: float) -> None:
        if not reserved_usd:
            return
        with self._condition:
            self.reserved = max(0.0, self.reserved - reserved_usd)
            self._condition.notify_all()

    def add(self, engine: str, model: str, usage: Dict, reserved_usd: float = 0.0) -> float:
        from cost_utils import cost_audit_call
        cost = cost_audit_call(engine, model, usage, strict=True)
        if not math.isfinite(cost) or cost < 0:
            raise ValueError("invalid audit API cost")
        with self._condition:
            self.reserved = max(0.0, self.reserved - reserved_usd)
            self.spent += cost
            self._condition.notify_all()
        return cost

    def add_ambiguous(self, reserved_usd: float) -> float:
        """Commit a conservative reservation when provider billing is unknown."""
        cost = max(0.0, float(reserved_usd or 0.0))
        if not math.isfinite(cost):
            raise ValueError("invalid ambiguous audit reservation")
        with self._condition:
            self.reserved = max(0.0, self.reserved - cost)
            self.spent += cost
            self._condition.notify_all()
        return cost

    def exceeded(self) -> bool:
        if not self.active:
            return False
        with self._condition:
            return self.spent >= self.limit


# ────────────────────────────────────────────────────────────────────
# 봉투(envelope) 빌더 — 파싱과의 계약
# ────────────────────────────────────────────────────────────────────
def make_call_key(prompt_id: str, engine: str, run_number: int) -> str:
    return f"{prompt_id}|{engine}|{run_number}"


def engine_from_call_key(call_key: str) -> str:
    parts = str(call_key).rsplit("|", 2)
    return parts[1] if len(parts) == 3 else ""


def build_envelope(
    prompt: Dict,
    engine: str,
    cfg: Dict,
    run_number: int,
    run_id: str,
    *,
    status: str,
    result: Optional[Dict] = None,
    error: Optional[Dict] = None,
    attempts: int = 0,
    requested_at: str = "",
    completed_at: str = "",
    latency_ms: int = 0,
    cost_usd: float = 0.0,
) -> Dict:
    result = result or {}
    usage = dict(result.get("usage") or _empty_usage())
    usage["search_calls"] = int(result.get("search_calls", usage.get("search_calls", 0)) or 0)
    execution_contract = _execution_contract(engine, cfg.get("model", ""))
    intent_id = str(prompt.get("intent_id") or "").strip()
    attempted = attempts > 0 and not str(status).startswith("skipped_")
    missing_observation_status = "extraction_failed" if attempted else "not_triggered"
    return {
        "schema_version": RAW_SCHEMA_VERSION,
        "observation_contract_version": "m0b-v1",
        "prompt_analysis_contract_status": prompt.get(
            "prompt_analysis_contract_status", "degraded_contract"
        ),
        "run_id": run_id,
        "call_key": make_call_key(prompt["prompt_id"], engine, run_number),
        "prompt_hash": prompt_hash(prompt),
        # ── 04 가 소비하는 계약 필드 (top-level 유지) ──
        "prompt_id": prompt["prompt_id"],
        "run_number": run_number,
        "category_code": prompt.get("category_code", ""),
        "category": prompt.get("category", ""),
        "subcategory": prompt.get("subcategory", ""),
        "target_competitor": prompt.get("target_competitor", ""),
        "prompt_text": prompt["prompt_text"],
        # Prompt-analysis metadata is additive and intentionally excluded from
        # prompt_hash/resume identity.  analysis_intent_id makes legacy fallback
        # explicit instead of silently presenting prompt_id as a true intent.
        "intent_id": intent_id,
        "intent_source": prompt.get("intent_source", ""),
        "source_volume": prompt.get("source_volume", ""),
        "is_longtail": prompt.get("is_longtail", ""),
        "lang": prompt.get("lang", ""),
        "analysis_intent_id": intent_id or prompt["prompt_id"],
        "intent_fallback_used": not bool(intent_id),
        "response": result.get("content", ""),
        "citations": result.get("citations", []),
        "source_observations": result.get("source_observations", []),
        "fanout_queries": result.get("fanout_queries", []),  # 모델 검색 서브쿼리(query fan-out)
        "fanout_observation_status": result.get(
            "fanout_observation_status", missing_observation_status
        ),
        "retrieval_observation_status": result.get(
            "retrieval_observation_status", missing_observation_status
        ),
        "citation_observation_status": result.get(
            "citation_observation_status", missing_observation_status
        ),
        "search_calls": usage["search_calls"],
        # ── 메타 ──
        "engine": engine,
        "execution_surface": result.get(
            "execution_surface", execution_contract["execution_surface"]
        ),
        "api_product": result.get("api_product", execution_contract["api_product"]),
        "search_policy": result.get("search_policy", execution_contract["search_policy"]),
        "model_requested": cfg.get("model", ""),
        "model_returned": result.get("model_returned", ""),
        "transport": cfg.get("transport", "api"),
        "reliability": cfg.get("reliability", "api_clean"),
        "status": status,
        "attempts": attempts,
        "error": error,
        "usage": usage,
        "cost_usd": round(float(cost_usd or 0.0), 8),
        "seed": SEED_BASE + run_number - 1,
        "temperature": cfg.get("temperature", TEMPERATURE),
        "requested_at": requested_at,
        "completed_at": completed_at,
        "latency_ms": latency_ms,
    }


# ────────────────────────────────────────────────────────────────────
# 단일 콜 실행 (재시도/백오프/타임아웃/status)
# ────────────────────────────────────────────────────────────────────
def _is_timeout(e: Exception) -> bool:
    if _OpenAITimeout and isinstance(e, _OpenAITimeout):
        return True
    return "timeout" in str(e).lower() or "timed out" in str(e).lower()


# 같은 엔진에서 재시도 끝에 429 로 끝난 호출이 연달아 이만큼이면 그 엔진의 남은 호출을 건너뛴다.
RATE_LIMIT_CIRCUIT_STREAK = 3


def classify_call_error(error: Exception) -> Tuple[bool, bool, bool, str]:
    """Return (safe_retry, circuit_break, billing_ambiguous, normalized_code)."""
    if isinstance(error, AiOverviewFetchError):  # 이 호출만 실패. 실행을 멈출 일도 과금 불명도 아니다
        return False, False, False, "ai_overview_fetch_failed"
    text = f"{type(error).__name__}: {error}".lower()
    status = getattr(error, "status_code", None)
    if status is None:
        status = getattr(getattr(error, "response", None), "status_code", None)
    code = str(getattr(error, "code", "") or getattr(error, "type", "") or status or type(error).__name__)
    terminal_markers = (
        "insufficient_quota", "billing_hard_limit", "authentication", "unauthorized",
        "invalid api key", "invalid_api_key", "permission_denied", "permission denied",
        "invalid_request", "invalid request", "model_not_found", "model not found",
        "does not exist", "unknown model", "unsupported model", "nameerror",
    )
    if status in (400, 401, 403, 404, 422) or any(marker in text for marker in terminal_markers):
        return False, True, False, code
    # 크레딧이 바닥난 429 는 기다려도 풀리지 않는다. 재시도하지 않고 그 엔진을 끊는다.
    if status == 429 and "credit" in text:
        return False, True, False, "credit_exhausted"
    # A provider-declared rate limit rejects work before useful processing and
    # is the only automatic retry class. Timeouts/connections/5xx may have been
    # processed and billed even when no usage reached this process.
    if status == 429 or "rate limit" in text or "ratelimit" in text:
        return True, False, False, code
    if isinstance(error, SearchToolError):
        return False, False, True, error.code
    ambiguous_markers = (
        "timeout", "timed out", "overloaded", "temporarily",
        "connection", "server error", "internal error", "service unavailable",
    )
    ambiguous = (
        status in (408, 409)
        or (isinstance(status, int) and status >= 500)
        or _is_timeout(error)
        or any(marker in text for marker in ambiguous_markers)
    )
    # Unknown adapter/SDK exceptions are conservative: most occur while
    # decoding a provider response after dispatch.
    return False, False, True, code


def run_one_call(
    engine: str,
    cfg: Dict,
    semaphore: threading.Semaphore,
    prompt: Dict,
    run_number: int,
    run_id: str,
    budget: BudgetTracker,
    stop_for_budget: threading.Event,
    circuit_open: threading.Event,
    circuit_reason: Dict[str, str],
    circuit_lock: threading.Lock,
    reserved_usd: float = 0.0,
    max_attempts: int = 4,
    fixed_country: Optional[str] = None,
    rate_limit_streak: Optional[Dict[str, int]] = None,
) -> Dict:
    # 예산 초과로 이미 멈춘 상태면 호출하지 않고 기록만 남긴다 (silent 아님 — 요구사항 #3/#6)
    if stop_for_budget.is_set() and not reserved_usd:
        budget.release(reserved_usd)
        now = datetime.now().isoformat()
        return build_envelope(
            prompt, engine, cfg, run_number, run_id,
            status="skipped_budget", attempts=0, requested_at=now, completed_at=now,
            error={"type": "BudgetExceeded", "message": "예산 상한 도달 — 미호출"},
        )
    if circuit_open.is_set():
        budget.release(reserved_usd)
        now = datetime.now().isoformat()
        return build_envelope(
            prompt, engine, cfg, run_number, run_id,
            status="skipped_circuit", attempts=0, requested_at=now, completed_at=now,
            error={"type": "CircuitOpen", "message": circuit_reason.get(engine, "엔진 회로 차단")},
        )

    adapter = ADAPTERS[engine]
    timeout_s = float(cfg.get("timeout_s", 90))
    # [재현성 수정] manifest/envelope 에 기록하는 것과 동일한 sampling 파라미터를
    # 실제 API 호출에 전달한다. 기존엔 기록만 하고 호출엔 안 넘겨 기록↔실행이 불일치했다.
    # seed 는 run 마다 SEED_BASE + run_number - 1 (envelope 기록값과 일치).
    call_temperature = cfg.get("temperature", TEMPERATURE)
    call_seed = SEED_BASE + run_number - 1
    adapter_kwargs = {"temperature": call_temperature, "seed": call_seed}
    if engine == "openai" and cfg.get("reasoning_effort"):
        adapter_kwargs["reasoning_effort"] = cfg.get("reasoning_effort")
    if engine == "openai":
        adapter_kwargs["max_tool_calls"] = int(cfg.get("budget_search_calls") or 3)
    if engine == "anthropic" and cfg.get("effort"):
        adapter_kwargs["effort"] = cfg.get("effort")
    if engine == "anthropic":
        adapter_kwargs["web_search_max_uses"] = int(cfg.get("web_search_max_uses", 10))
    adapter_kwargs["max_output_tokens"] = int(cfg.get("max_output_tokens", 2048))
    backoff = 2.0
    last_err: Optional[Exception] = None
    last_retryable = False
    last_circuit = False
    last_ambiguous = False
    last_code = ""
    attempts = 0
    requested_at = datetime.now().isoformat()
    t0 = time.time()

    for attempt in range(1, max_attempts + 1):
        attempts = attempt
        try:
            with semaphore:
                result = adapter(
                    cfg["client"],
                    cfg["model"],
                    prompt["prompt_text"],
                    timeout_s,
                    **adapter_kwargs,
                    country=country_for_prompt(prompt, fixed_country),
                )
            latency = int((time.time() - t0) * 1000)
            content = (result.get("content") or "").strip()
            status = "success" if content else "empty"
            usage = dict(result.get("usage") or _empty_usage())
            usage["search_calls"] = int(result.get("search_calls", 0) or 0)
            if engine == "searchapi":
                usage_ok = usage["search_calls"] > 0
            else:
                usage_ok = (
                    int(usage.get("prompt_tokens", 0) or 0)
                    + int(usage.get("cached_tokens", 0) or 0) > 0
                    and int(usage.get("completion_tokens", 0) or 0) > 0
                )
            if not usage_ok:
                raise RuntimeError("provider usage ledger missing after dispatch")
            result["usage"] = usage
            if rate_limit_streak is not None:
                with circuit_lock:
                    rate_limit_streak[engine] = 0
            cost_usd = budget.add(engine, cfg["model"], usage, reserved_usd)
            reserved_usd = 0.0
            if budget.exceeded():
                stop_for_budget.set()
            return build_envelope(
                prompt, engine, cfg, run_number, run_id,
                status=status, result=result, attempts=attempt,
                requested_at=requested_at, completed_at=datetime.now().isoformat(),
                latency_ms=latency, cost_usd=cost_usd,
            )
        except Exception as e:  # noqa: BLE001
            last_err = e
            last_retryable, last_circuit, last_ambiguous, last_code = classify_call_error(e)
            if last_circuit:
                with circuit_lock:
                    circuit_reason.setdefault(engine, f"{last_code}: {str(e)[:240]}")
                circuit_open.set()
            if last_ambiguous:
                with circuit_lock:
                    circuit_reason.setdefault(
                        engine, f"billing ambiguous {last_code}: {str(e)[:200]}"
                    )
                circuit_open.set()
                break
            if last_retryable and attempt < max_attempts:
                time.sleep(backoff)
                backoff = min(backoff * 2, 60.0)
                continue
            break

    if last_retryable and rate_limit_streak is not None:
        # 재시도를 다 쓰고도 429 로 끝난 호출이 연달아 쌓이면 크레딧 소진·한도 초과로 본다.
        # 문구에 "credit" 이 없어도 나머지 호출을 하나씩 기다리며 버리지 않게 그 엔진을 끊는다.
        with circuit_lock:
            rate_limit_streak[engine] = rate_limit_streak.get(engine, 0) + 1
            streak = rate_limit_streak[engine]
            if streak >= RATE_LIMIT_CIRCUIT_STREAK:
                circuit_reason.setdefault(
                    engine, f"rate_limited: 429 연속 {streak}회 — 크레딧·호출 한도 확인 ({str(last_err)[:160]})"
                )
        if streak >= RATE_LIMIT_CIRCUIT_STREAK:
            circuit_open.set()

    latency = int((time.time() - t0) * 1000)
    if last_ambiguous:
        cost_usd = budget.add_ambiguous(reserved_usd)
        reserved_usd = 0.0
        if budget.exceeded():
            stop_for_budget.set()
        status = "ambiguous"
    else:
        budget.release(reserved_usd)
        cost_usd = 0.0
    if not last_ambiguous and isinstance(last_err, SearchToolError):
        status = "search_error"
    elif not last_ambiguous:
        status = "timeout" if (last_err and _is_timeout(last_err)) else "error"
    return build_envelope(
        prompt, engine, cfg, run_number, run_id,
        status=status, attempts=attempts,
        requested_at=requested_at, completed_at=datetime.now().isoformat(), latency_ms=latency,
        cost_usd=cost_usd,
        error={
            "type": type(last_err).__name__ if last_err else "Unknown",
            "code": last_code,
            "message": str(last_err)[:300] if last_err else "",
            "retryable": last_retryable,
            "circuit_break": last_circuit,
            "billing_ambiguous": last_ambiguous,
        },
    )


# ────────────────────────────────────────────────────────────────────
# JSONL 원천 저장 (append-only, thread-safe)
# ────────────────────────────────────────────────────────────────────
class JsonlWriter:
    def __init__(self, path: str):
        self.path = path
        self._lock = threading.Lock()
        os.makedirs(os.path.dirname(path), exist_ok=True)

    def append(self, record: Dict) -> None:
        line = json.dumps(record, ensure_ascii=False)
        with self._lock:
            with open(self.path, "a", encoding="utf-8") as f:
                f.write(line + "\n")
                f.flush()
                os.fsync(f.fileno())


def load_jsonl(path: str) -> List[Dict]:
    out = []
    if not os.path.exists(path):
        return out
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return out


def latest_by_call_key(records: List[Dict]) -> Dict[str, Dict]:
    latest: Dict[str, Dict] = {}
    for r in records:
        key = r.get("call_key")
        if key:
            latest[key] = r
    return latest


def engine_coverage(engine: str, *, selected: int, success: int, empty: int, minimum: float) -> Dict:
    """엔진별 응답 충족 판정. AI Overview 는 안 뜨는 질문이 정상이라 빈 응답도 관측된 것으로 센다."""
    not_shown = int(empty) if engine == "searchapi" else 0
    observed = success + not_shown
    rate = observed / selected if selected else None
    return {
        "selected_calls": selected,
        "success_calls": success,
        "not_shown_calls": not_shown,
        "rate": round(rate, 6) if rate is not None else None,
        "minimum": minimum,
        "usable": selected == 0 or (observed > 0 and rate >= minimum),
    }


def is_usable_success_record(record: Dict) -> bool:
    return (
        record.get("status") == "success"
        and not is_search_degraded_response(record.get("engine", ""), record.get("response", ""))
    )


def _record_matches_prompt(record: Dict, prompt_hashes: Optional[Dict[str, str]]) -> bool:
    if prompt_hashes is None:
        return True
    prompt_id = str(record.get("prompt_id") or "")
    return bool(prompt_id) and record.get("prompt_hash") == prompt_hashes.get(prompt_id)


def completed_success_keys(
    records: List[Dict], prompt_hashes: Optional[Dict[str, str]] = None
) -> Set[str]:
    return {
        key
        for key, record in latest_by_call_key(records).items()
        if is_usable_success_record(record) and _record_matches_prompt(record, prompt_hashes)
    }


# ────────────────────────────────────────────────────────────────────
# 다운스트림 호환 뷰 (성공분만) — call_key 당 최신 success 1건
# ────────────────────────────────────────────────────────────────────
def success_by_engine(
    records: List[Dict],
    allowed_call_keys: Optional[Set[str]] = None,
    prompt_hashes: Optional[Dict[str, str]] = None,
) -> Dict[str, List[Dict]]:
    latest = latest_by_call_key(records)
    by_engine: Dict[str, List[Dict]] = {}
    for key, r in latest.items():
        if allowed_call_keys is not None and key not in allowed_call_keys:
            continue
        if not _record_matches_prompt(r, prompt_hashes):
            continue
        if not is_usable_success_record(r):
            continue
        by_engine.setdefault(r.get("engine", "unknown"), []).append(r)
    for recs in by_engine.values():
        recs.sort(key=lambda x: (x.get("prompt_id", ""), x.get("run_number", 0)))
    return by_engine


def overlay_prompt_analysis_metadata(record: Dict, prompt: Optional[Dict]) -> Dict:
    """Return a raw compatibility row with today's analysis-only prompt metadata.

    Provider responses remain immutable in ``responses.jsonl``.  The per-engine
    JSON views, however, are analysis inputs and may safely reflect corrections
    to fields that are deliberately excluded from ``prompt_hash``.
    """
    current = dict(record)
    if prompt is None:
        for field in PROMPT_ANALYSIS_FIELDS:
            current[field] = ""
        current["prompt_analysis_contract_status"] = "degraded_contract"
    else:
        for field in PROMPT_ANALYSIS_FIELDS:
            current[field] = prompt.get(field, "")
        current["prompt_analysis_contract_status"] = (
            prompt.get("prompt_analysis_contract_status") or "degraded_contract"
        )
    intent_id = str(current.get("intent_id") or "").strip()
    current["analysis_intent_id"] = intent_id or str(
        current.get("prompt_id") or ""
    ).strip()
    current["intent_fallback_used"] = not bool(intent_id)
    return current


def refresh_prompt_analysis_metadata(
    records: List[Dict], prompts: List[Dict]
) -> List[Dict]:
    """Overlay current prompt metadata without changing provider-call identity."""
    prompt_by_id = {
        str(prompt.get("prompt_id") or "").strip(): prompt
        for prompt in prompts
        if str(prompt.get("prompt_id") or "").strip()
    }
    return [
        overlay_prompt_analysis_metadata(
            record,
            prompt_by_id.get(str(record.get("prompt_id") or "").strip()),
        )
        for record in records
    ]


def write_json(path: str, obj) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=f".{os.path.basename(path)}.", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except FileNotFoundError:
            pass
        raise


def atomic_write_text(path: str, value: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=f".{os.path.basename(path)}.", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(value)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except FileNotFoundError:
            pass
        raise


def make_run_id(brand_slug: str) -> str:
    safe_slug = re.sub(r"[^a-z0-9_-]+", "-", str(brand_slug).lower().encode("ascii", "ignore").decode())
    safe_slug = safe_slug.strip("-_")[:48] or "brand"
    return f"{datetime.now().strftime('%Y%m%d-%H%M%S-%f')}-{safe_slug}"


@contextmanager
def brand_run_lock(results_dir: str):
    """Prevent overlapping paid audit processes for the same brand."""
    os.makedirs(results_dir, exist_ok=True)
    path = os.path.join(results_dir, ".audit.lock")
    handle = open(path, "a+", encoding="utf-8")
    try:
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise BrandLockBusyError(f"이 브랜드의 audit가 이미 실행 중입니다: {path}") from exc
        handle.seek(0)
        handle.truncate()
        handle.write(f"pid={os.getpid()} started_at={datetime.now().isoformat()}\n")
        handle.flush()
        yield
    finally:
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        finally:
            handle.close()


class BrandLockBusyError(RuntimeError):
    pass


# ────────────────────────────────────────────────────────────────────
# main
# ────────────────────────────────────────────────────────────────────
def _execute(args, brand: Dict, brand_dir: str, results_dir: str) -> Tuple[int, str, str]:
    from cost_utils import expected_search_calls

    fixed_country = (getattr(args, "country", "") or "").strip().upper() or None
    try:
        if isinstance(args.max_calls, bool) or args.max_calls < 0 or args.max_calls > MAX_CLI_CALLS:
            raise ValueError(f"max_calls는 0..{MAX_CLI_CALLS} 범위여야 함")
        raw_budget = args.budget_usd if args.budget_usd is not None else BUDGET_USD
        if isinstance(raw_budget, bool):
            raise ValueError("budget_usd는 boolean이 아닌 숫자여야 함")
        budget_limit = float(raw_budget)
        if not math.isfinite(budget_limit) or budget_limit < 0:
            raise ValueError("budget_usd는 finite 0 이상이어야 함")
    except (TypeError, ValueError, OverflowError) as exc:
        print(f"안전하지 않은 실행 상한: {exc}")
        return 2, "", "invalid_execution_limit"

    prompts_file = os.path.join(brand_dir, "prompts.csv")
    runs_dir = os.path.join(results_dir, "runs")
    brand_slug = brand.get("brand_slug") or os.path.basename(brand_dir)
    prompts = load_prompts(prompts_file, brand_slug)
    contract_error = prompt_contract_error(prompts)
    if contract_error:
        print(f"프롬프트 계약 오류: {contract_error}")
        return 2, "", "invalid_prompt_contract"
    analysis_contract_error = prompt_analysis_contract_error(prompts)
    degraded_prompt_contract = any(
        prompt.get("prompt_analysis_contract_status") != "complete"
        for prompt in prompts
    )
    allow_degraded = getattr(args, "allow_degraded_prompt_contract", False)
    if analysis_contract_error and (not degraded_prompt_contract or not allow_degraded):
        print(f"프롬프트 분석 계약 오류: {analysis_contract_error}")
        return 2, "", "invalid_prompt_analysis_contract"
    if analysis_contract_error:
        print(f"  ⚠️  {analysis_contract_error} (명시적 legacy 분석 실행)")
    prompt_hashes = {p["prompt_id"]: prompt_hash(p) for p in prompts}

    audit_settings = brand.get("audit_settings") or {}
    try:
        repeat_count = max(1, int(audit_settings.get("repeat_count") or REPEAT_COUNT))
    except (TypeError, ValueError):
        repeat_count = REPEAT_COUNT
    cli_engines = [e.strip() for e in args.engines.split(",") if e.strip()] or None
    print(f"[{brand['brand_name']}] 프롬프트 {len(prompts)}개 · repeat cap={repeat_count}")

    # ── 사전 검정력/MDE 표 (W3) — 이 설계로 검출 가능한 최소 변화를 실행 전에 고지.
    #    실패해도 오딧을 막지 않는다 (정보성 출력).
    try:
        from power import print_mde_table
        print_mde_table(prompts, repeat_count, brand_dir)
    except Exception as _mde_err:  # pragma: no cover
        print(f"  (MDE 표 생략: {_mde_err})")
    print("엔진 확정:")
    engines = resolve_engines(cli_engines)
    if not engines:
        print("실행 가능한 엔진이 없습니다. 키/SDK/enabled/PRICING을 확인하세요.")
        return 2, "", "no_usable_engines"
    print("  ✅ 실행: " + ", ".join(f"{e}({c['model']}, x{c['max_concurrency']})" for e, c in engines.items()))
    primary = PRIMARY_ENGINE if PRIMARY_ENGINE in engines else sorted(engines)[0]
    desired_tasks, plan_meta = build_call_plan(
        prompts, engines, primary, repeat_count, audit_settings, args.secondary_sample
    )
    desired_keys = {make_call_key(p["prompt_id"], e, r) for e, p, r in desired_tasks}
    prompt_set_hash = hashlib.sha256("".join(sorted(prompt_hashes.values())).encode()).hexdigest()
    plan_hash = hashlib.sha256(
        "\n".join(f"{make_call_key(p['prompt_id'], e, r)}:{prompt_hash(p)}" for e, p, r in desired_tasks).encode()
    ).hexdigest()

    prior: List[Dict] = []
    if args.resume:
        if args.resume == "latest":
            ptr = os.path.join(results_dir, "latest_run.txt")
            if not os.path.exists(ptr):
                print("재개할 run 이 없습니다 (latest_run.txt 없음).")
                return 2, "", "resume_not_found"
            run_id = open(ptr, encoding="utf-8").read().strip()
        else:
            run_id = args.resume.strip()
        run_dir = resolve_run_dir(runs_dir, run_id)
        if not is_safe_run_id(run_id) or not run_dir:
            print(f"안전하지 않은 run_id: {run_id!r}")
            return 2, "", "invalid_run_id"
        jsonl_path = os.path.join(run_dir, "responses.jsonl")
        prior = load_jsonl(jsonl_path)
    else:
        run_id = make_run_id(brand_slug)
        run_dir = resolve_run_dir(runs_dir, run_id)
        if not run_dir:
            print(f"안전한 run 디렉터리를 만들 수 없습니다: {run_id!r}")
            return 2, "", "invalid_run_id"

    jsonl_path = os.path.join(run_dir, "responses.jsonl")
    os.makedirs(run_dir, exist_ok=True)
    writer = JsonlWriter(jsonl_path)
    matching_prior = [
        record for record in prior
        if record.get("call_key") in desired_keys and _record_matches_prompt(record, prompt_hashes)
    ]
    ambiguous_prior = [
        record for record in matching_prior if record.get("status") == "ambiguous"
    ]
    if ambiguous_prior and not args.allow_ambiguous_retry:
        print(
            "AMBIGUOUS_PAID_OUTCOME: 이전 03 API 호출의 과금 여부가 불명확함; "
            "공급자 원장 확인 후 --allow-ambiguous-retry 필요",
            file=sys.stderr,
        )
        return 6, run_id, "ambiguous_paid_outcome"
    done_keys = completed_success_keys(prior, prompt_hashes) & desired_keys
    if args.resume:
        stale = len(prior) - len(matching_prior)
        print(f"↻ 재개: run_id={run_id} · 성공 {len(done_keys)}콜 스킵 · stale/hash mismatch {stale}건 제외")
    else:
        print(f"▶ 신규 run_id={run_id} (과거 run 보존)")

    pending = [task for task in desired_tasks if make_call_key(task[1]["prompt_id"], task[0], task[2]) not in done_keys]
    invocation_tasks = pending[:args.max_calls] if args.max_calls > 0 else pending
    prior_selected = {record.get("call_key") for record in matching_prior if record.get("call_key")}
    selected_keys = prior_selected | done_keys | {
        make_call_key(prompt["prompt_id"], engine, run_number)
        for engine, prompt, run_number in invocation_tasks
    }
    if args.max_calls > 0:
        print(f"--max-calls={args.max_calls} → 층화 순서로 이번 실행 {len(invocation_tasks)}콜 선택")
    print(f"대기 콜 {len(invocation_tasks)} / 선택 {len(selected_keys)} / 전체 계획 {len(desired_tasks)}")
    prior_success_by_engine = success_by_engine(prior, selected_keys, prompt_hashes)
    budget = BudgetTracker(budget_limit, prior)
    # --budget-usd 는 "이번에 더 쓸 돈"이 아니라 이 run 의 누적 상한이다(재개분 포함).
    spent_before = budget.spent
    if budget.active and spent_before > budget.limit + 1e-9:
        print(
            f"  ⚠ --budget-usd ${budget.limit:.4f} 는 이 run 누적 상한인데 이미 ${spent_before:.4f} 를 썼습니다 — "
            f"새 콜은 하지 않습니다. 더 쓰려면 이미 쓴 금액에 이번 한도를 더해 주세요"
            f" (예: ${spent_before + 1:.2f} = 이미 쓴 금액 + $1)."
        )

    # ── 프로토콜 버전·질문세트 해시 스탬핑 (W9) ──
    # "어떤 방법으로, 정확히 어떤 질문세트로 잰 수치인지"를 산출물에 박제.
    # 질문세트가 1바이트라도 바뀌면 해시가 달라져 회차 간 비교 가능 여부를 기계 판정.
    protocol_version = getattr(config, "PROTOCOL_VERSION", "unversioned")
    question_set_sha256 = ""
    try:
        with open(prompts_file, "rb") as _pf:
            question_set_sha256 = hashlib.sha256(_pf.read()).hexdigest()
    except Exception:
        pass

    artifacts = {
        "responses_jsonl": "responses.jsonl",
        "raw_all": "raw_all.json",
        "raw_by_engine": {engine: f"raw_{engine}.json" for engine in engines},
        "audit_metadata": "audit_metadata.json",
    }
    audit_start = datetime.now().isoformat()
    previous_manifest_path = os.path.join(run_dir, "manifest.json")
    if os.path.exists(previous_manifest_path):
        try:
            with open(previous_manifest_path, encoding="utf-8") as f:
                audit_start = json.load(f).get("audit_start") or audit_start
        except (OSError, json.JSONDecodeError):
            pass
    initial_manifest = {
        "schema_version": RAW_SCHEMA_VERSION,
        "protocol_version": protocol_version,
        "question_set_sha256": question_set_sha256,
        "run_id": run_id,
        "brand_name": brand.get("brand_name", ""),
        "status": "running",
        "audit_start": audit_start,
        "repeat_count": repeat_count,
        "prompt_set_hash": prompt_set_hash,
        "plan_hash": plan_hash,
        "total_prompts": len(prompts),
        "planned_calls": len(desired_tasks),
        "selected_calls": len(selected_keys),
        "success_calls": sum(len(records) for records in prior_success_by_engine.values()),
        "primary_engine": primary,
        "run_scoped_downstream": bool(
            getattr(args, "run_scoped_only", False)
        ),
        "artifacts": artifacts,
        "plan": plan_meta,
        "budget": {
            "limit_usd": budget.limit,
            "spent_usd": round(budget.spent, 6),
            "active": budget.active,
            "stopped": budget.exceeded(),
            "over_limit": budget.active and budget.spent > budget.limit + 1e-9,
        },
        "engines": {
            engine: {
                "model_requested": cfg["model"],
                "planned_calls": plan_meta["engines"][engine]["planned_calls"],
                "selected_calls": sum(1 for key in selected_keys if engine_from_call_key(key) == engine),
                "success_calls": len(prior_success_by_engine.get(engine, [])),
            }
            for engine, cfg in engines.items()
        },
    }
    # Direct invocations expose the resumable run through the legacy pointer.
    # The orchestrator already owns the run id and commits this pointer only
    # after parsing and every dashboard scope validate.
    if not getattr(args, "run_scoped_only", False):
        atomic_write_text(os.path.join(results_dir, "latest_run.txt"), run_id)
    write_json(previous_manifest_path, initial_manifest)
    if invocation_tasks:
        print(f"AUDIT_PAID_START run_id={run_id}", flush=True)

    semaphores = {e: threading.Semaphore(max(1, int(c.get("max_concurrency", 4)))) for e, c in engines.items()}
    pool_size = max(1, min(sum(int(c.get("max_concurrency", 4)) for c in engines.values()), 32))
    if budget.active:
        pool_size = min(pool_size, max(1, int(getattr(config, "AUDIT_BUDGET_MAX_IN_FLIGHT", 2))))
    stop_for_budget = threading.Event()
    if budget.exceeded():
        stop_for_budget.set()
    if budget.active:
        print(f"  비용 원장: ${budget.spent:.4f} / ${budget.limit:.2f} (재개분 포함)")
    else:
        print("  비용 상한 비활성(BUDGET_USD=0); 실제 비용은 계속 기록")

    shutdown = threading.Event()
    previous_sigterm = signal.getsignal(signal.SIGTERM)
    def _sigterm_handler(_signum, _frame):
        print("SIGTERM 수신: 신규 콜 제출을 멈추고 in-flight 결과를 저장합니다.")
        shutdown.set()
    signal.signal(signal.SIGTERM, _sigterm_handler)

    circuit_events = {e: threading.Event() for e in engines}
    circuit_reason: Dict[str, str] = {}
    circuit_lock = threading.Lock()
    rate_limit_streak: Dict[str, int] = {}
    queue: Deque[Tuple[str, Dict, int]] = deque(invocation_tasks)
    completed_now = 0

    def persist_record(record: Dict, task: Tuple[str, Dict, int]) -> None:
        nonlocal completed_now
        writer.append(record)
        completed_now += 1
        engine, prompt, run_number = task
        status = record.get("status", "?")
        citations = len(record.get("citations") or [])
        extra = f", {citations}cit" if citations else ""
        print(
            f"[{completed_now}/{len(invocation_tasks)}] {engine}:{prompt['prompt_id']} r{run_number} "
            f"{status} ({record['usage']['total_tokens']}tok, ${record.get('cost_usd', 0):.5f}{extra})"
        )

    try:
        with ThreadPoolExecutor(max_workers=pool_size) as executor:
            in_flight: Dict = {}
            while queue or in_flight:
                while queue and len(in_flight) < pool_size and not shutdown.is_set():
                    engine, prompt, run_number = queue.popleft()
                    now = datetime.now().isoformat()
                    if circuit_events[engine].is_set():
                        persist_record(build_envelope(
                            prompt, engine, engines[engine], run_number, run_id,
                            status="skipped_circuit", attempts=0, requested_at=now, completed_at=now,
                            error={"type": "CircuitOpen", "message": circuit_reason.get(engine, "엔진 회로 차단")},
                        ), (engine, prompt, run_number))
                        continue
                    reservation = None if stop_for_budget.is_set() else budget.try_reserve(
                        engine,
                        engines[engine]["model"],
                        prompt["prompt_text"],
                        int(engines[engine].get("max_output_tokens", 2048)),
                        expected_search_calls(engine, engines[engine]),
                    )
                    if reservation is None:
                        stop_for_budget.set()
                        persist_record(build_envelope(
                            prompt, engine, engines[engine], run_number, run_id,
                            status="skipped_budget", attempts=0, requested_at=now, completed_at=now,
                            error={"type": "BudgetExceeded", "message": "비용 예약 후 상한 도달 — 미호출"},
                        ), (engine, prompt, run_number))
                        continue
                    future = executor.submit(
                        run_one_call, engine, engines[engine], semaphores[engine], prompt,
                        run_number, run_id, budget, stop_for_budget, circuit_events[engine],
                        circuit_reason, circuit_lock, reservation,
                        fixed_country=fixed_country, rate_limit_streak=rate_limit_streak,
                    )
                    in_flight[future] = (engine, prompt, run_number)
                if in_flight:
                    finished, _ = wait(set(in_flight), return_when=FIRST_COMPLETED)
                    for future in finished:
                        task = in_flight.pop(future)
                        engine, prompt, run_number = task
                        try:
                            record = future.result()
                        except Exception as exc:  # pragma: no cover
                            record = build_envelope(
                                prompt, engine, engines[engine], run_number, run_id, status="error",
                                error={"type": "RunnerCrash", "message": str(exc)[:300]},
                            )
                        persist_record(record, task)
                elif shutdown.is_set():
                    break
            if shutdown.is_set():
                while queue:
                    engine, prompt, run_number = queue.popleft()
                    now = datetime.now().isoformat()
                    persist_record(build_envelope(
                        prompt, engine, engines[engine], run_number, run_id,
                        status="skipped_shutdown", attempts=0, requested_at=now, completed_at=now,
                        error={"type": "ShutdownRequested", "message": "SIGTERM 후 미호출"},
                    ), (engine, prompt, run_number))
    finally:
        signal.signal(signal.SIGTERM, previous_sigterm)

    all_records = load_jsonl(jsonl_path)
    latest = latest_by_call_key([
        record for record in all_records
        if record.get("call_key") in selected_keys and _record_matches_prompt(record, prompt_hashes)
    ])
    by_engine = success_by_engine(all_records, selected_keys, prompt_hashes)
    by_engine = {
        engine: refresh_prompt_analysis_metadata(records, prompts)
        for engine, records in by_engine.items()
    }
    all_success = [
        record
        for engine in engines
        for record in by_engine.get(engine, [])
    ]
    for engine in engines:
        engine_rows = by_engine.get(engine, [])
        write_json(os.path.join(run_dir, f"raw_{engine}.json"), engine_rows)
    write_json(os.path.join(run_dir, "raw_all.json"), all_success)
    if not getattr(args, "run_scoped_only", False):
        for engine in engines:
            write_json(
                os.path.join(results_dir, f"raw_{engine}.json"),
                by_engine.get(engine, []),
            )
        write_json(os.path.join(results_dir, "raw_all.json"), all_success)
        # Direct/legacy invocations keep the canonical primary compatibility view.
        write_json(
            os.path.join(results_dir, "raw_responses.json"),
            by_engine.get(primary, []),
        )

    status_totals: Dict[str, Dict[str, int]] = {e: {} for e in engines}
    for record in latest.values():
        engine = record.get("engine", "unknown")
        status = record.get("status", "?")
        status_totals.setdefault(engine, {})
        status_totals[engine][status] = status_totals[engine].get(status, 0) + 1
    usage_totals: Dict[str, int] = {e: 0 for e in engines}
    search_totals: Dict[str, int] = {e: 0 for e in engines}
    cost_totals: Dict[str, float] = {e: 0.0 for e in engines}
    for record in all_records:
        engine = record.get("engine", "unknown")
        if engine not in engines:
            continue
        usage = record.get("usage", {}) or {}
        usage_totals[engine] += int(usage.get("total_tokens", 0) or 0)
        search_totals[engine] += int(usage.get("search_calls", record.get("search_calls", 0)) or 0)
        cost_totals[engine] += BudgetTracker._record_cost(record)

    try:
        min_coverage = float(args.min_coverage if args.min_coverage is not None else audit_settings.get(
            "min_coverage", getattr(config, "AUDIT_MIN_COVERAGE", 0.8)
        ))
    except (TypeError, ValueError):
        min_coverage = 0.8
    min_coverage = min(1.0, max(0.0, min_coverage))
    coverage: Dict[str, Dict] = {}
    usable = not shutdown.is_set()
    for engine in engines:
        selected = sum(1 for key in selected_keys if engine_from_call_key(key) == engine)
        success = len(by_engine.get(engine, []))
        coverage[engine] = engine_coverage(
            engine, selected=selected, success=success,
            empty=status_totals.get(engine, {}).get("empty", 0), minimum=min_coverage,
        )
        usable = usable and coverage[engine]["usable"]
    usable = usable and bool(selected_keys) and bool(by_engine.get(primary))
    # 이번 실행이 상한을 넘겨 쓴 경우만 못 쓰는 run 이다. 지난 실행분이 이미 상한을 넘었어도
    # 이번에 한 푼도 안 썼으면(성공분만 남은 재개) 결과는 그대로 쓸 수 있다.
    usable = usable and (
        not budget.active
        or budget.spent <= budget.limit + 1e-9
        or budget.spent <= spent_before + 1e-9
    )
    all_desired_success = desired_keys.issubset(completed_success_keys(all_records, prompt_hashes))
    final_status = "complete" if usable and all_desired_success else ("partial" if usable else "unusable")
    audit_end = datetime.now().isoformat()
    manifest = {
        **initial_manifest,
        "status": final_status,
        "audit_end": audit_end,
        "planned_calls": len(desired_tasks),
        "selected_calls": len(selected_keys),
        "success_calls": sum(len(records) for records in by_engine.values()),
        "coverage": coverage,
        "engines": {
            engine: {
                "model_requested": cfg["model"],
                "max_concurrency": cfg.get("max_concurrency"),
                "web_search_max_uses": cfg.get("web_search_max_uses") if engine == "anthropic" else None,
                "timeout_s": cfg.get("timeout_s"),
                "transport": cfg.get("transport", "api"),
                "reliability": cfg.get("reliability", "api_clean"),
                "planned_calls": plan_meta["engines"][engine]["planned_calls"],
                "selected_calls": coverage[engine]["selected_calls"],
                "success_calls": coverage[engine]["success_calls"],
                "status_counts": status_totals.get(engine, {}),
                "total_tokens": usage_totals[engine],
                "search_calls": search_totals[engine],
                "cost_usd": round(cost_totals[engine], 6),
                "circuit_break_reason": circuit_reason.get(engine),
            }
            for engine, cfg in engines.items()
        },
        "budget": {
            "limit_usd": budget.limit,
            "spent_usd": round(budget.spent, 6),
            "active": budget.active,
            "stopped": stop_for_budget.is_set(),
            "over_limit": budget.active and budget.spent > budget.limit + 1e-9,
        },
        "temperature": TEMPERATURE,
        "seed_base": SEED_BASE,
        "interrupted": shutdown.is_set(),
    }
    write_json(previous_manifest_path, manifest)
    pc = engines[primary]
    audit_metadata = {
        "brand_name": brand.get("brand_name", ""),
        "run_id": run_id,
        "audit_end": audit_end,
        # W9: 프로토콜 버전 + 질문세트 SHA-256 — 05/대시보드가 그대로 표기
        "protocol_version": protocol_version,
        "question_set_sha256": question_set_sha256,
        "model": pc.get("model", ""),
        "engine": primary,
        "temperature": TEMPERATURE,
        "seed_base": SEED_BASE,
        "repeat_count": repeat_count,
        "total_prompts": plan_meta["engines"][primary]["prompt_count"],
        "total_calls": coverage[primary]["selected_calls"],
        "total_responses": coverage[primary]["success_calls"],
        "total_tokens": usage_totals[primary],
        "search_calls": search_totals[primary],
        "cost_usd": round(cost_totals[primary], 6),
    }
    write_json(os.path.join(run_dir, "audit_metadata.json"), audit_metadata)
    if not getattr(args, "run_scoped_only", False):
        write_json(os.path.join(results_dir, "audit_metadata.json"), audit_metadata)

    print(f"\n종료: run_id={run_id} status={final_status}")
    for engine in engines:
        statuses = status_totals.get(engine, {})
        summary = ", ".join(f"{key}={value}" for key, value in sorted(statuses.items())) or "(없음)"
        print(f"  · {engine}: {coverage[engine]['success_calls']}/{coverage[engine]['selected_calls']} 성공 | {summary}")
    print(f"  비용: ${budget.spent:.4f}" + (f" / ${budget.limit:.2f}" if budget.active else ""))
    ambiguous_count = sum(
        1 for record in latest.values() if record.get("status") == "ambiguous"
    )
    if ambiguous_count:
        print(
            f"AMBIGUOUS_PAID_OUTCOME: 03 API 과금 여부 불명 {ambiguous_count}건; "
            "자동 재개 차단",
            file=sys.stderr,
        )
        return 6, run_id, "ambiguous_paid_outcome"
    if not usable:
        return 3, run_id, "coverage_or_primary_unusable"
    return 0, run_id, ""


def main() -> int:
    parser = argparse.ArgumentParser(description="GEO Audit Runner (multi-engine)")
    parser.add_argument("--brand", required=True, help="brand_config.json 경로")
    parser.add_argument("--engines", default="", help="콤마구분 엔진 필터 (기본: config enabled 전부)")
    parser.add_argument("--resume", default="", help="'latest' 또는 run_id — 멱등 재개")
    parser.add_argument("--max-calls", type=int, default=0, help="이번 실행 실제 API 호출 최대 N건 (0=무제한)")
    parser.add_argument("--secondary-sample", type=int, default=None, help="보조 엔진별 층화 프롬프트 수 (0=전체)")
    parser.add_argument("--min-coverage", type=float, default=None, help="선택 콜 최소 성공률 (0~1)")
    parser.add_argument(
        "--budget-usd", type=float, default=None,
        help="이 run 누적 비용 상한 USD — 재개 시 이미 쓴 금액을 포함한다. 더 쓰려면 '이미 쓴 금액 + 이번 한도'를 준다 (0=상한 비활성)",
    )
    parser.add_argument(
        "--country",
        default="",
        help=(
            "user_location 국가를 이 값으로 고정 (예: US). 브랜드가 여러 언어(en/es 등)"
            "로 같은 시장을 겨냥할 때 씀 — 미지정 시 기존 방식(prompt_id 접미사"
            "-EN/-JA/-ZH, 없으면 KR)을 그대로 따른다."
        ),
    )
    parser.add_argument(
        "--allow-ambiguous-retry",
        action="store_true",
        help="공급자 비용 원장을 확인한 뒤 ambiguous call_key 재호출을 명시 허용",
    )
    parser.add_argument(
        "--allow-degraded-prompt-contract",
        action="store_true",
        help="intent 컬럼 없는 legacy prompts.csv를 분석가용으로만 실행 (고객 publish는 차단)",
    )
    parser.add_argument(
        "--run-scoped-only",
        action="store_true",
        help=(
            "runs/<run_id> 원본만 기록하고 results/ 호환 별칭 갱신은 생략 "
            "(오케스트레이터가 전체 파이프라인 검증 후 발행)"
        ),
    )
    args = parser.parse_args()
    if args.max_calls < 0 or args.max_calls > MAX_CLI_CALLS:
        parser.error(f"--max-calls는 0..{MAX_CLI_CALLS} 범위여야 합니다")
    if args.secondary_sample is not None and (
        args.secondary_sample < 0 or args.secondary_sample > MAX_CLI_CALLS
    ):
        parser.error(f"--secondary-sample은 0..{MAX_CLI_CALLS} 범위여야 합니다")
    if args.min_coverage is not None and (
        not math.isfinite(args.min_coverage) or not 0 <= args.min_coverage <= 1
    ):
        parser.error("--min-coverage는 finite 0..1 범위여야 합니다")
    if args.budget_usd is not None and (
        not math.isfinite(args.budget_usd) or args.budget_usd < 0
    ):
        parser.error("--budget-usd는 finite 0 이상이어야 합니다")
    brand_dir = os.path.dirname(os.path.abspath(args.brand))
    results_dir = os.path.join(brand_dir, "results")
    run_id = ""
    reason = "unexpected_error"
    try:
        with brand_run_lock(results_dir):
            brand = load_brand_config(args.brand)
            code, run_id, reason = _execute(args, brand, brand_dir, results_dir)
    except BrandLockBusyError as exc:
        print(str(exc), file=sys.stderr)
        code, reason = 4, "brand_lock_busy"
    except Exception as exc:  # keep the dashboard contract even on an unexpected crash
        print(f"audit runner 예외 종료: {type(exc).__name__}: {exc}", file=sys.stderr)
        code, reason = 5, type(exc).__name__
        if not run_id:
            try:
                run_id = open(os.path.join(results_dir, "latest_run.txt"), encoding="utf-8").read().strip()
            except OSError:
                pass
    if code == 0:
        print(f"AUDIT_RUN_STATUS=success run_id={run_id}")
    else:
        safe_reason = re.sub(r"\s+", "_", reason or "failed")
        print(f"AUDIT_RUN_STATUS=failed run_id={run_id or '-'} reason={safe_reason}")
    return code


if __name__ == "__main__":
    sys.exit(main())
