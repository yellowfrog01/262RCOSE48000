"""
GEO 파이프라인 설정 — 샘플

실제 키를 채워 `pipeline/config.py` 로 복사해 사용하세요.
`pipeline/config.py` 는 `.gitignore` 에 등록되어 있습니다.

환경변수로도 줄 수 있다(키를 파일에 쓰지 않는 운영 방식):
  CLINIC_DATA_DIR            병원 작업 폴더 루트. 기본 <repo>/brands
  SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY
  ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY / SEARCHAPI_API_KEY
  NAVER_CLIENT_ID / NAVER_CLIENT_SECRET / KAKAO_REST_API_KEY / GOOGLE_PLACES_API_KEY
                             지도 정보 점검(map_audit). 환경변수로만 읽는다(이 파일 값은 쓰지 않음)
  AUDIT_USER_AGENT           사이트 수집기의 User-Agent
"""

import os

# 병원 작업 폴더 루트(병원별 brand_config.json·results 등이 놓이는 곳).
CLINIC_DATA_DIR = os.environ.get(
    "CLINIC_DATA_DIR",
    os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "brands"),
)

# ========== API 키 ==========
# 03_run_audit.py 가 사용
OPENAI_API_KEY = ""

# 02_generate_prompts.py / 04_parse_responses.py / 06_neutral_brand_ranking.py 가 사용
ANTHROPIC_API_KEY = ""


# ========== 추가 감사 엔진 키 (03_run_audit.py) ==========
# Google Gemini (google-genai SDK 필요: pip install google-genai). 빈 문자열이면 엔진 자동 비활성.
GEMINI_API_KEY = ""
# Perplexity (OpenAI 호환 엔드포인트 — 별도 SDK 불필요). 빈 문자열이면 엔진 자동 비활성.
PERPLEXITY_API_KEY = ""
# SearchApi.io (구글 AI Overview 수집용). 빈 문자열이면 엔진 자동 비활성.
SEARCHAPI_API_KEY = ""

# 지도 정보 점검(map_audit) 키 — map_audit 은 환경변수로만 읽는다. 이름만 적어 둔다(빈 값 = 그 지도는 건너뜀).
NAVER_CLIENT_ID = ""
NAVER_CLIENT_SECRET = ""
KAKAO_REST_API_KEY = ""
GOOGLE_PLACES_API_KEY = ""  # 유료(Places API Text Search). 예산 게이트(stage=map_check)를 지난다

# Supabase 설정 (프롬프트 동기화 및 관리용). 빈 문자열이면 로컬 파일 폴백.
SUPABASE_URL = ""
SUPABASE_SERVICE_ROLE_KEY = ""
# 07_publish.py 안전장치. dev 프로젝트면 "dev", 운영 프로젝트면 "prod".
# 실행 시 --env 값과 반드시 일치해야 하며, prod publish는 --env prod를 명시해야 한다.
SUPABASE_ENV = "dev"


# ========== 모델 ==========
# 03_run_audit.py 가 사용 (실제 사용자 질문에 답하는 역할 — 웹서치 사용).
# gpt-4o-search-preview = Chat Completions + web_search_options (브랜드 호명 적극)
# gpt-5.x = Responses API + tools=[{"type":"web_search"}] (트렌드 가이드 톤)
MODEL = "gpt-5.4-mini"

# 레거시 Claude 기본값(06 등 별도 모델 미지정 단계의 fallback).
CLAUDE_MODEL = "claude-opus-4-8"

# 02 프롬프트 생성/다국어 현지화를 난이도에 맞게 분리한다.
# 모델별 실측 usage는 prompt_generation_report.json 의 usage_by_model 에 기록되어
# cost_utils 가 02 실비용/예상비용을 모델별 단가로 계산하는 데 쓰인다.
PROMPT_GENERATION_MODEL = "claude-sonnet-5"
PROMPT_LOCALIZATION_MODEL = "claude-haiku-5-5"

# 06 레거시 Claude ranking fallback 전용 저비용 모델.
# 미지정 시 PROMPT_LOCALIZATION_MODEL → 기본 haiku 순으로 fallback 한다(Opus 미사용).
RANKING_CLAUDE_MODEL = "claude-haiku-5-5"

# 04_parse_responses.py 전용 — 응답 파싱/분류.
# 기본은 저비용 haiku, H2H 직접 비교만 sonnet으로 라우팅한다.
# 2026-10-17 haiku-4-5 → haiku-5-5: Opus 5.5 판정 대비 핵심 지표 일치 94%→97%, 비용 약 1/5
# (pipeline/tools/eval/parser_model_compare.py). llmo_check 판정·brand_term_filter 도 이 값을 쓴다.
PARSER_CLAUDE_MODEL = "claude-haiku-5-5"
PARSER_MODEL_BY_CATEGORY = {
    "H2H": "claude-sonnet-5",
    "*": "claude-haiku-5-5",
}


# ========== 실행 옵션 ==========
# 프롬프트 1개당 몇 번 반복 호출할지 (결과 분산 측정용)
REPEAT_COUNT = 2

# 03 CallPlan. primary는 전체, secondary는 strata round-robin 표본만 측정한다.
# secondary_sample_size=0은 모든 엔진의 전체 프롬프트를 의미한다.
AUDIT_PRIMARY_FULL = True
AUDIT_SECONDARY_SAMPLE_SIZE = 30
AUDIT_CATEGORY_REPEAT_COUNT = {"H2H": 2, "BRAND_ONLY": 2, "*": 1}
AUDIT_MIN_COVERAGE = 0.8
AUDIT_BUDGET_RESERVE_MULTIPLIER = 1.5
AUDIT_BUDGET_MAX_IN_FLIGHT = 2

# API 호출 간 대기 시간 (초). 웹서치 모델은 응답이 느리므로 1.0 권장
REQUEST_DELAY = 1.0

# 03_run_audit.py 병렬 worker 수 (레거시 단일 엔진 경로 호환용 — 엔진별 동시성은 ENGINES 참조)
MAX_WORKERS = 8


# ========== 멀티 엔진 감사 설정 (03_run_audit.py) ==========
# 각 엔진은 "웹검색이 켜진 상태로 사용자 질문에 답하는" 역할.
#   - max_concurrency: 엔진별 동시 호출 상한 (rate limit 보호)
#   - timeout_s: 콜당 타임아웃(초). 초과 시 status="timeout" 으로 기록
#   - budget_search_calls: 예산 사전 예약에 쓸 호출당 검색 상한(생략 시 엔진별 보수 기본값)
#   - reliability: raw 에 박히는 신뢰도 플래그. API=api_clean.
#   - enabled: False 면 스킵. 키/SDK 가 없어도 자동 스킵(경고 출력, silent 아님).
# 이 블록이 비어 있으면 03 이 단일 엔진(PRIMARY_ENGINE) 으로 fallback 한다 — 멀티 엔진을
# 쓰려면 반드시 채워야 한다.
# 키 집합은 common/registry.json 의 collection="api" 엔진과 같아야 한다(tests/test_registry_parity.py).
# rufus(Amazon)는 API 가 없어 03 이 호출하지 않는다 — pipeline/rufus_collect.py 로 브라우저 수집.
ENGINES = {
    "openai": {
        "enabled": True,
        "model": "gpt-5.4-mini",  # Responses API + web_search (단가는 PRICING 에 있어야 한다)
        "max_concurrency": 8,
        "timeout_s": 90,
        "transport": "api",
        "reliability": "api_clean",
    },
    "anthropic": {
        "enabled": True,
        # 2026-10-17 haiku-4-5 → haiku-5-5. adaptive thinking 이 출력 예산을 나눠 써서 상한을 올린다.
        "model": "claude-haiku-5-5",
        "max_output_tokens": 8192,
        "web_search_max_uses": 10,          # 비교/추천형 질문은 3회 검색으로 쉽게 max_uses_exceeded 발생
        "max_concurrency": 2,               # 서버 web_search rate-limit 보호
        "timeout_s": 120,
        "transport": "api",
        "reliability": "api_clean",
    },
    "gemini": {
        "enabled": True,                   # 키/SDK 없으면 런타임에 자동 스킵
        "model": "gemini-2.5-flash-lite",  # google_search grounding
        "max_concurrency": 4,
        "timeout_s": 90,
        "transport": "api",
        "reliability": "api_clean",
    },
    "perplexity": {
        "enabled": True,                   # 키 없으면 런타임에 자동 스킵
        "model": "sonar-pro",              # 웹검색 네이티브
        "max_concurrency": 4,
        "timeout_s": 90,
        "transport": "api",
        "reliability": "api_clean",
    },
    "searchapi": {
        "enabled": True,
        "model": "google-ai-overview",
        "max_concurrency": 2,
        "timeout_s": 60,
        "transport": "api",
        "reliability": "api_clean",
    },
}

# 04/05 등 단일 엔진 다운스트림이 읽는 results/raw_responses.json 을 채울 기준 엔진.
PRIMARY_ENGINE = "openai"

# ========== 측정 프로토콜 버전 ==========
# audit_metadata.json (03) / summary.json (05) 에 질문세트 SHA-256 과 함께 스탬핑.
# 버전 로그: 2.0.0=DEFF CI · 2.0.0-retro=스탬프 이전 오딧 백필 라벨
#            2.1.0=패널 DiD(panel.py)+MDE(power.py)+스탬핑
PROTOCOL_VERSION = "2.1.0"

# ========== 레퍼런스 패널 (panel.py 가 사용) ==========
# 엔진 드리프트 통제용 비고객 레퍼런스 브랜드 슬러그 목록 (API 호출 없음 — 지정만).
PANEL_BRANDS: list = []

# raw 봉투 스키마 버전 (파싱 에이전트와의 계약). 필드 추가/변경 시 올린다.
RAW_SCHEMA_VERSION = "2.0"

# 메타데이터 기록용 — 실제 API 호출에는 직접 전달되지 않음
SEED_BASE = 1000
TEMPERATURE = 1.0


# ========== 비용 추정 (cost_utils.py 가 사용) ==========
# 단가 (USD per 1M tokens, search_call은 호출당). 필수 단가가 비면 03은 해당 엔진을 차단한다.
# 모델 변경 시 공식 가격표를 확인해 함께 갱신한다.
PRICING: dict = {
    # 형식 예시:
    # "gpt-5.4-mini": {"input": 0.5, "cached_input": 0.05, "output": 2.0, "search_call": 0.025},
    # "claude-sonnet-4-6": {"input": 3.0, "cache_read": 0.3, "cache_write": 3.75, "output": 15.0},
    "gpt-5.4-mini": {"input": 0.75, "cached_input": 0.075, "output": 4.5, "search_call": 0.01},
    "claude-haiku-4-5": {"input": 1.0, "cache_read": 0.1, "cache_write": 1.25, "output": 5.0, "search_call": 0.01},
    # 프롬프트 100K 토큰 이하 요율(초과 시 $0.50/$2.50). 04 파서 프롬프트는 ~5K 토큰이라 항상 이 구간.
    "claude-haiku-5-5": {"input": 0.1, "cache_read": 0.01, "cache_write": 0.125, "output": 0.5, "search_call": 0.01},
    "claude-sonnet-5": {"input": 2.0, "cache_read": 0.2, "cache_write": 2.5, "output": 10.0},
    # 온보딩 조사(intake/research.py). 웹검색 1,000회당 $10 = 회당 $0.01, web_fetch 는 토큰 외 무료.
    "claude-sonnet-5-5": {"input": 2.0, "cache_read": 0.2, "cache_write": 2.5, "output": 10.0, "search_call": 0.01},
    "claude-opus-4-8": {"input": 5.0, "cache_read": 0.5, "cache_write": 6.25, "output": 25.0},
    "gemini-2.5-flash-lite": {"input": 0.1, "cached_input": 0.01, "output": 0.4, "search_call": 0.035},
    "sonar-pro": {"input": 3.0, "cached_input": 0.0, "output": 15.0, "search_call": 0.006},
    "google-ai-overview": {"input": 0.0, "cached_input": 0.0, "output": 0.0, "search_call": 0.003},
}

# 사이클당 예산 한도 (USD) — cost-estimate API endpoint 가 참조
BUDGET_USD = 5.0


# ========== Tech / Blog Audit (3-B / 3-C) ==========
# 결정적 수집기(tech_audit/ · blog_audit/)가 사용. 모두 안전 기본값이라
# 키가 없어도 graceful 하게 동작한다(수집기는 LLM 호출 0 → API 키 불필요).
#
# 주의: REQUEST_DELAY 는 위(실행 옵션)에서 이미 정의됨 — 수집기도 그 값을 재사용한다.

# HTTP fetch (tech_audit/fetch.py, blog_audit/crawl.py)
# 병원 사이트를 읽는 수집기의 이름. 상품 이름이 정해지면 환경변수 AUDIT_USER_AGENT 로 바꾼다.
HTTP_USER_AGENT = os.environ.get("AUDIT_USER_AGENT", "Mozilla/5.0 (compatible; SiteAudit/1.0)")
HTTP_TIMEOUT_S = 15
HTTP_MAX_RETRIES = 2

# 페이지 샘플링 (tech_audit/sampling.py)
# 기본 representative 모드는 main + PDP/카테고리/게시판/콘텐츠/정책/기타를
# 템플릿별로 뽑는다. full 모드는 호출 시 별도 max_pages 상한을 반드시 명시한다.
TECH_SAMPLE_PER_TYPE = 3       # 대표 모드의 페이지 타입별 템플릿 상한
TECH_MAX_PAGES = 19            # main + 6개 타입 × 3개 표본 상한
SITEMAP_MAX_URLS = 2000        # sitemap에서 읽을 URL 상한
SITEMAP_MAX_DEPTH = 2          # sitemapindex 재귀 깊이

# 페이지타입 분류 토큰 (경로 부분문자열, 플랫폼별 조정 가능)
PDP_PATH_TOKENS = ["/product", "/products/", "/goods", "/item", "product_no", "/p/"]
CATEGORY_PATH_TOKENS = [
    "/category", "/collections", "/catalog", "/shop",
    "/product/list", "/products/list", "/goods/list", "/item/list",
]
BOARD_PATH_TOKENS = [
    "/board", "/article", "/blog", "/news", "/notice", "/bbs",
    "/community", "/qna", "/review",
]
CONTENT_PATH_TOKENS = [
    "/about", "/brand", "/company", "/contact", "/content", "/contents",
    "/customer", "/doc", "/faq", "/guide", "/help", "/page", "/pages",
    "/service", "/story", "/support",
]
POLICY_PATH_TOKENS = [
    "/agreement", "/doc/antiemail", "/doc/private", "/legal",
    "/policies", "/policy", "/privacy",
    "/refund", "/shipping-policy", "/terms",
]

# robots.txt에서 전면 차단 여부를 별도로 확인할 AI 검색/사용자 fetch crawler.
# 학습 전용 제어(GPTBot, Google-Extended)는 사업자 정책 선택이라 기본 점수에 넣지 않는다.
AI_SEARCH_CRAWLERS = [
    "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "PerplexityBot",
]

# 보안 헤더 점검 대상 (tech_audit/checks.py — 존재 여부만 관찰, 심각도는 agent 판정)
SECURITY_HEADERS = [
    "strict-transport-security",
    "content-security-policy",
    "x-frame-options",
    "x-content-type-options",
    "referrer-policy",
    "permissions-policy",
]

# 블로그 감지/크롤 (tech_audit/discovery.py, blog_audit/)
BLOG_HOST_SIGNATURES = ["blog.naver.com", "tistory.com", "brunch.co.kr"]
BLOG_MAX_POSTS = 30            # 크롤할 최근 글 상한
BLOG_DUP_THRESHOLD = 0.85     # near-duplicate Jaccard/ratio 임계

# 완전자동 오케스트레이터 (audit_pipeline/run.py)
AUDIT_JUDGE_MODEL = "sonnet"   # 판정(headless claude --agent)에 쓸 모델 (비용 제어)
AUDIT_LLM_JUDGE_ENABLED = False # 기본은 결정적 판정만 실행; 필요한 경우만 opt-in
AUDIT_JUDGE_TIMEOUT_S = 600    # 판정 1건 타임아웃
AUDIT_MAX_FAILS = 3            # 같은 intake 에 한 단계가 N회 실패하면 포기 종결(비용 누수 방지)
AUDIT_REPORT_ENABLED = True    # tech/blog(/GEO) 완료 후 report-agent 통합 리포트 자동 작성
AUDIT_REPORT_MODEL = "haiku"   # 통합 리포트는 저비용 모델 사용
GEO_STEP_TIMEOUT_S = 3600      # GEO 진단(02~06) 한 스텝 타임아웃
# GEO 자동 실행은 brand_config.json 의 옵트인 게이트로 켠다 (기본 OFF):
#   "geo_audit": {"enabled": true, "max_calls": 40, "max_cost_usd": 5.0,
#                  "engines": "", "regenerate_prompts": false}
# CLAUDE_BIN = "/Users/<you>/.local/bin/claude"   # launchd 에서 PATH 문제 시 절대경로 지정

# Intake 정규화 자동 단계 (intake/process.py — poll 직후 headless intake-agent)
INTAKE_JUDGE_MODEL = "sonnet"  # 정규화에 쓸 모델
INTAKE_JUDGE_TIMEOUT_S = 600   # 폴더 1건 타임아웃
INTAKE_MAX_FAILS = 3           # N회 실패 시 .needs_human 으로 종결
INTAKE_MAX_PER_RUN = 5         # 폴링 1주기당 처리 폴더 상한 (LLM 비용 상한)
