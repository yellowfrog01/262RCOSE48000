"""promptgen.settings — 모델·버전·출력 스키마·카테고리 목표/라벨·NEUTRAL 각도·페르소나/지역 선택·길이/배치 상수.

02_generate_prompts.py 에서 분리(동작 불변). 엔트리포인트·main 은 02 에 남아 있다.
"""

import random
from pathlib import Path
from typing import Dict, List, Tuple

import config
from config import CLAUDE_MODEL

from .clinic import CLINIC_DEFAULT_PERSONAS, is_clinic

# 경로 정본 — 모듈이 promptgen/ 아래로 옮겨졌으므로 __file__ 기준 경로는 여기서만 계산한다.
PACKAGE_DIR = Path(__file__).resolve().parent      # pipeline/promptgen
PIPELINE_DIR = PACKAGE_DIR.parent                   # pipeline
ENTRYPOINT_FILE = PIPELINE_DIR / "02_generate_prompts.py"

PROMPT_GENERATION_MODEL = getattr(config, "PROMPT_GENERATION_MODEL", CLAUDE_MODEL)
PROMPT_LOCALIZATION_MODEL = getattr(config, "PROMPT_LOCALIZATION_MODEL", PROMPT_GENERATION_MODEL)

# v8: 가치 축(value axis) 기반 셀 단위 생성 — docs/value_axes_redesign_plan_20260726.md
PROMPT_GENERATOR_VERSION = "prompt-generator-v9"  # v9: 언어 혼합 네이티브 생성 + 경쟁사 프로필/고객 인사이트 주입


PROMPT_OUTPUT_FIELDS = [
    "prompt_id", "category_code", "category", "subcategory",
    "prompt_text", "target_competitor",
    "intent_id", "intent_source", "source_volume", "is_longtail", "lang",
    # v8: 이 질문이 시험하는 가치 축 id. 04는 DictReader라 무변경, 05가 승계.
    "value_axis",
    # 로컬 비즈니스용 지역 tier(brand_config.location_tiers 미설정 브랜드는 항상 빈 문자열).
    "location_tier",
    # [#4] 구매근접 메타 — subcategory 파생(명시값 우선). 04/05 는 DictReader 라 하위호환.
    "funnel_stage", "value_score",
    # [B] 산업 세그먼트 — 산업별 집계·커스터마이제이션 근거. DictReader 하위호환 append.
    "industry",
    # [v9] 비-ko 질문의 한국어 뜻(검수·대시보드 표시용). audit 은 prompt_text(원어)로 돈다.
    "prompt_text_ko",
]

PROMPT_REQUIRED_FIELDS = {"prompt_id", "category", "prompt_text"}


# ──────────────────────────────────────────────────────────────────────
# 카테고리 정의
# ──────────────────────────────────────────────────────────────────────

DEFAULT_CATEGORY_TARGETS = {
    "NEUTRAL":     94,  # CAT 52 + ATTR 9 + TRUST 6 + TREND 5 + PRC 6 + USE 6 + DEC 6 + SYM 4
    "H2H":         30,
    "COMP_ONLY":   30,
    "BRAND_ONLY":  15,
}

DEFAULT_BRAND_ONLY_REASSURANCE_RATIO = 0.35

DEFAULT_COMPETITOR_LIMIT = 5


CATEGORY_LABELS = {
    "NEUTRAL":     "중립",
    "H2H":         "직접 비교",
    "COMP_ONLY":   "경쟁사 대안",
    "BRAND_ONLY":  "브랜드 지명",
    # 내부 생성 배치용 라벨. CSV category_code 로는 쓰지 않고 BRAND_ONLY 하위유형으로 저장.
    "REASSURANCE": "브랜드 구매 확신",
}


# NEUTRAL 내부 서브분류 (코드, 라벨, 할당, 각도 설명)
# 코드는 prompts.csv의 subcategory 필드로 전파된다 — 대시보드에서 분리 집계.
# CAT: 카테고리 일반 / ATTR: 속성 필터·내부 비교 / TRUST: 신뢰성·실패회피
# TREND: 트렌드·대중성 / PRC: 가격 / USE: 유스케이스 / DEC: 구매의도 단일선택 / SYM: 증상·상황
#
# ── 전역 제약 (모든 유형에 선행 적용) ──────────────────────
# 모든 질문은 그 답이 '살 수 있는 구체적 제품(제품군 내 개별 상품) 추천'으로
# 귀결되어야 한다. 답이 행동·방법·솔루션 종류(운동법, 스트레칭, 시술 종류,
# 무료 팁, 사용법)로 닫히면 폐기한다. 동사가 '추천/사다/고르다'여도 목적어가
# 행동이면(예: '케겔운동 추천') 폐기. 판정 기준은 동사가 아니라 '답의 귀결'이다.
# 이 제약을 통과하지 못하는 질문은 어느 유형이든 생성 금지.
NEUTRAL_ANGLES = [
    ("CAT", "카테고리 일반", 52,
     "이 카테고리에서 '어떤 제품을 살지' 골라달라는 질문. 목적어는 반드시 "
     "*제품/기기*('케겔머신 추천')여야 하며 *행동*('케겔운동 추천')은 금지. "
     "축이 고르게: 입문자 선택, 가성비, 편의성, 조용함, 집에서 혼자 사용, "
     "꾸준함 고민, 부모님·선물 상황(선물·생일 맥락 20% 이하), '내 상황에 맞는지' 탐색. "
     "제품 설명의 핵심 효용·목적에 직결된 것만(케겔머신인데 '전신 다이어트', "
     "구강청결제인데 '잇몸 시술' 등 거리 먼 주제 금지)."),

    ("ATTR", "속성 필터·내부 비교", 9,
     "특정 속성·기능으로 제품을 좁혀 추천받거나, **카테고리 내부의 두 방식을 비교**하는 질문. "
     "필터형: '무선인 거', '소음 적은 거', '○○ 기능 있는 거' + '추천/뭐 있어'. "
     "내부 비교형: '전동 vs 수동 케겔머신', '워시형 vs 가글형 뭐가 나아' 처럼 "
     "**비교 양쪽이 모두 같은 제품군 내부**일 때만 허용(답이 개별 제품으로 귀결됨). "
     "한쪽이라도 행동/외부 솔루션(운동·시술)이면 ATTR 아님 → ALT로 분류해 제외."),

    ("TRUST", "신뢰성·실패회피", 6,
     "실패·후회를 피해 안전한 제품을 추천받는 질문. "
     "'후회 안 할 거', '무난한 거', '실패 없는', '리뷰 좋은' + '추천/골라줘' 필수. "
     "'살 때 뭘 봐야 해' 류 체크리스트(속성 나열로 닫힘) 금지 — 구체 제품 추천을 요구할 것."),

    ("TREND", "트렌드·대중성", 5,
     "요즘 많이 쓰이는·인기 있는 *제품*을 추천받는 질문. 목적어는 '쓰는 제품'으로 고정. "
     "'요즘 많이 쓰는 거', '다들 사는 거', '인기 있는 거', '베스트셀러' + 제품 추천 요구. "
     "'요즘 어떻게 관리해' 같은 행동 질문은 금지(방법론으로 닫힘). "
     "AI가 대중성을 추천 근거로 자주 인용해 브랜드 호명 동기가 높은 유형."),

    ("PRC", "가격 기반", 6,
     "예산·가격대·가성비로 *제품*을 고르는 질문. '1만원대로', '5만원 이하', '비싼 거', "
     "'할인 자주 하는', '가성비 좋은' 시그널 필수. 가격이 *구매* 맥락이어야 하며 "
     "'돈 안 들이고 하는 법' 같은 무료 방법은 금지."),

    ("USE", "유스케이스", 6,
     "특정 상황·시간·장소·대상에서 쓸 *제품*을 찾는 질문. '출근 전에', '여행 갈 때', "
     "'사무실에서', '저녁에만', '아이도 쓸 수 있는', '휴대용으로' 시그널 필수. "
     "맥락 + 제품 탐색이어야 하며 '여행 가서 푸는 법' 같은 행동 질문은 금지."),

    ("DEC", "구매의도 단일선택", 6,
     "여러 후보 중 딱 하나 *제품*만 꼽아달라는 질문. '하나만 추천', '단 하나만', "
     "'딱 한 개만', '베스트 1개', '지금 바로 살 거' 시그널 필수. "
     "'하나만 하라면 무슨 운동' 같은 행동 단일선택 금지. 복수 추천·비교·설명 요청 금지."),

    ("SYM", "증상·상황형", 4,
     "불편·증상을 겪는 화자가 **그래서 어떤 제품을 사면 도움되는지** 묻는 질문. "
     "반드시 '뭐 사면/어떤 제품이 도움돼'로 제품 추천에 귀결시킬 것. "
     "'뭐 하면 도움돼'(행동), '집에서 해볼 거'(솔루션 나열), '이 증상 뭐야'(진단) 모두 금지."),

    # ALT(솔루션 대안 비교)는 유형에서 제거.
    # 카테고리 '간' 비교(운동 vs 케겔머신)는 답이 카테고리 수준("A가 나아")에서 닫혀
    # 개별 제품·브랜드가 호명되지 않으므로 전역 제약 위반. 분모만 키우는 노이즈라 폐지.
    # 카테고리 '내부' 비교(전동 vs 수동)는 ATTR가 흡수함.
]


def select_neutral_segments(neutral_alloc, segments):
    """세그먼트 분리 비용 절감(B, 장수령 교수). settings.neutral_segments 에 선택한
    subcategory 코드만 남겨, 불필요한 세그먼트를 아예 생성·측정하지 않는다(비용↓).
    빈 목록/미설정이면 전체 유지(현 동작 불변). neutral_alloc=[(code,label,n,angle)…]."""
    seg = {str(s).upper() for s in (segments or []) if str(s).strip()}
    if not seg:
        return neutral_alloc
    return [x for x in neutral_alloc if str(x[0]).upper() in seg]


# 범용 fallback 페르소나 — brand_config.json의 `personas` 가 없을 때만 사용.
# 도메인 특화 페르소나(예: "40대 산후 5년차")는 brand_config에 정의해야
# 페르소나 주입 효과가 정상적으로 나옴.
DEFAULT_PERSONAS = [
    {"id": "p1", "desc": "30대 직장인, 시간 부족, 가성비 중시"},
    {"id": "p2", "desc": "40대 가족 구성원, 가족과 함께 쓸 제품 고민"},
    {"id": "p3", "desc": "20대 입문자, 자극 적고 무난한 선택 선호"},
    {"id": "p4", "desc": "1인 가구 거주자, 집에서 혼자 사용, 사용 편의성 중시"},
    {"id": "p5", "desc": "50-60대 어른 선물 구매자, 사용 간편함 우선"},
]


def get_personas(brand: Dict) -> List[Dict]:
    """brand_config.personas 가 있으면 그것을, 없으면 DEFAULT_PERSONAS 사용."""
    bp = brand.get("personas")
    if isinstance(bp, list) and bp:
        out = []
        for p in bp:
            if isinstance(p, dict) and p.get("desc"):
                item = {"id": str(p.get("id", "")), "desc": str(p["desc"])}
                # [v9] 언어는 페르소나에 묶인다 — langs 가 있으면 그 언어로만 이 화자의 질문을 만든다.
                langs = p.get("langs") or ([p["lang"]] if p.get("lang") else [])
                if isinstance(langs, str):
                    langs = [langs]
                langs = [str(l).strip().lower() for l in (langs or []) if str(l).strip()]
                if langs:
                    item["langs"] = langs
                try:
                    w = float(p.get("weight", 1) or 1)
                except Exception:
                    w = 1.0
                item["weight"] = w if w > 0 else 1.0
                out.append(item)
        if out:
            return out
    # 병원은 나이 없는 기본 화자 — 범용 기본값의 '40대' 등이 근거 없이 질문에 박힌다(시범 QA B6).
    return CLINIC_DEFAULT_PERSONAS if is_clinic(brand) else DEFAULT_PERSONAS


def get_location_tiers(brand: Dict) -> List[Dict]:
    """brand_config.location_tiers — 오프라인/로컬 비즈니스(지점·매장)용 지역 가중치.

    없으면 빈 리스트를 반환해 완전히 no-op이다 — 이 필드가 없는 기존 브랜드는
    동작이 전혀 바뀌지 않는다. 형식:
      [{"name": "구월동", "type": "neighborhood|district|city|station", "weight": 8}, ...]
    좁은 지역(동)일수록 weight를 높게 주는 걸 권장한다 — 넓은 지역(시)은 AI가
    브랜드 단위로만 답하는 경우가 많아 지점을 구분하는 질문이 잘 안 나오기 때문.
    """
    tiers = brand.get("location_tiers")
    if not isinstance(tiers, list):
        return []
    out: List[Dict] = []
    for t in tiers:
        # type="none" tier(name 불필요)는 "지역 미언급" 추첨 슬롯 — 지역 언급 비율을
        # 브랜드별로 낮추고 싶을 때 옵트인으로 넣는다(예: 지역 내 경쟁이 약해
        # 일반론 질문 비중을 높여야 하는 브랜드). 미설정 브랜드는 기존 동작 그대로.
        if isinstance(t, dict) and (t.get("name") or str(t.get("type", "")) == "none"):
            out.append({
                "name": str(t.get("name", "")),
                "type": str(t.get("type", "")),
                "weight": t.get("weight", 1),
            })
    return out


def pick_location(tiers: List[Dict], cursor: int) -> Tuple[str, str]:
    """가중치 기반으로 지역 tier 하나를 골라 (LLM 지시문, tier 이름) 반환.

    tiers 가 비어있으면 ("", "") — 로컬 비즈니스가 아닌 브랜드는 완전히 no-op.

    [수정] 최초 구현은 weight만큼 반복한 고정 순서 리스트를 커서로 순회했는데,
    카테고리별 호출 횟수가 전체 순환주기(sum of weights)보다 적으면(예: NEUTRAL 10회
    vs 주기 18) 뒤쪽에 배치한 tier(예: 인천/역세권)가 그 카테고리에서 전혀 안 뽑히는
    버그가 있었다(실측: NEUTRAL 60개 중 인천/역세권 0개). cursor를 시드로 삼아
    가중치 기반 랜덤 추첨으로 바꿔 호출 횟수가 적어도 모든 tier가 매번 뽑힐 기회를
    갖도록 한다 — 상위 프로세스에서 이미 random.seed(args.seed)를 고정하므로 재현성은
    유지된다.
    """
    if not tiers:
        return "", ""
    names = [str(t.get("name", "")) for t in tiers]
    weights = [max(1, int(t.get("weight") or 1)) for t in tiers]
    if not names:
        return "", ""
    tier = random.choices(tiers, weights=weights, k=1)[0]
    name = str(tier.get("name", ""))
    kind = str(tier.get("type", ""))
    if kind == "none" or not name:
        # "지역 미언급" 슬롯이 뽑힘 — 지역 지시문 없이 일반론 질문으로 생성.
        return "", ""
    hint = "역 인근" if kind == "station" else "지역"
    instruction = (
        f"'{name}'({hint})을 자연스러운 지역 표현으로 포함해라 "
        f"(예: '{name}에', '{name} 근처', '{name}에서'). 매 질문 필수는 아니지만 대부분 포함할 것."
    )
    return instruction, name


def pick_personas(personas: List[Dict], cursor: int, k: int = 3) -> str:
    """배치당 페르소나 k개를 라운드로빈으로 골라 혼합 지시문으로 반환.

    기존엔 배치당 1개만 주입해 배치 내 페르소나가 획일화됐고
    (few-shot 의 연령 혼합과도 모순), 이제 k개를 섞어 '질문마다 골고루
    번갈아 사용'하도록 지시한다.
    """
    if not personas:
        return ""
    k = min(k, len(personas))
    chosen = [personas[(cursor + i) % len(personas)]["desc"] for i in range(k)]
    if len(chosen) == 1:
        return chosen[0]
    lines = [f"  {i+1}) {d}" for i, d in enumerate(chosen)]
    return (
        "아래 페르소나들을 질문마다 골고루 번갈아 사용 (한 페르소나에 몰지 말 것):\n"
        + "\n".join(lines)
    )


# 품질 필터 파라미터 — 페르소나·조건 주입으로 길이가 늘어남 (v2.1 평균 ≈ 60자)
LENGTH_MIN = 20        # 공백 제외 최소

LENGTH_MAX = 130       # 공백 제외 최대

OVERSAMPLE_RATIO = 1.5 # 오버샘플링 배수 (필터 drop 대비)

MAX_RETRY = 2          # 목표 미달 시 추가 생성 횟수 (청크 횟수와 별개) — v9: 소형 언어 셀 안정화로 1→2

MIN_ASK_PER_CALL = 4   # 호출당 최소 요청 수 — count=1 셀도 후보 4개는 받아 필터 생존율 확보

# 한 LLM 호출에서 요청하는 질문 수 상한.
# 근거: 평균 60자 한국어 질문 ≈ 90~120 output tokens. CAT 배치(목표 57 × 1.5배
# 오버샘플 = 86개)를 한 번에 요청하면 max_tokens를 초과해 뒷부분이 잘리고,
# 잘린 마지막 줄이 불완전 질문으로 섞여 들어간다. 35개 × ~120tok ≈ 4.2K로 안전권.
MAX_PER_CALL = 35

GEN_MAX_TOKENS = 6000  # call_llm 출력 상한 (MAX_PER_CALL 기준 여유 포함)


ALLOWED_TAIL_TOKENS = [
    "지", "야", "까", "네", "어", "나", "해",
    # 반말 요청형 어미 — few-shot('추천해줘', '골라줘', '뽑아줘')과 스타일 지시가
    # 요구하는 형태라 필터가 거부하면 셀 단위 생성이 전멸한다. 존댓말은 FORMAL_TOKENS 담당.
    "줘",
    "추천", "뭐", "뭐야", "어때", "있어", "있음",
    "됨", "가능", "궁금", "고민", "고민중",
]


FORMAL_TOKENS = ["습니다", "십시오", "바랍니다", "주세요", "주실", "알려주세요"]

