"""promptgen.clinic — 병원(prompt_domain=clinic) 전용 생성 지시와 결정적 질문 검사.

일반 브랜드는 이 모듈을 타지 않는다(호출부가 is_clinic 으로 가른다).
표준 라이브러리만 쓴다 — pipeline/tools/select_clinic_prompts.py(30개 선별)도 같은 규칙을 import 한다.

두 겹으로 막는다.
  1) 생성 지시: 병원용 템플릿·각도·축 문구·지역 표현·병원 정보(대표 시술·가까운 역) 블록.
  2) 생성 후 검사(row_violations / ClinicGuard): 걸린 질문은 generate_batch 의 기존
     재요청 경로로 교체되고, 선별 단계에서도 한 번 더 걸러진다.

첫 시범(2026-11-07 하늘결피부과) QA B6~B13 에서 나온 문제를 규칙으로 옮겼다.
"""

import math
import re
from typing import Dict, FrozenSet, Iterable, List, Optional, Sequence, Tuple

from .fewshots import infer_prompt_domain


def is_clinic(brand: Optional[Dict]) -> bool:
    return infer_prompt_domain(brand or {}) == "clinic"


# ──────────────────────────────────────────────────────────────────────
# 생성 지시 — 병원용 각도·축 문구·장벽·기본 페르소나·템플릿
# ──────────────────────────────────────────────────────────────────────

# 범용 NEUTRAL_ANGLES 는 "제품/기기를 사라"는 지시라 병원에 쓰면 "리프팅 제품" 이 나온다(B8).
# 코드는 범용과 같다 — prompts.csv subcategory·대시보드 집계 계약 유지.
CLINIC_NEUTRAL_ANGLES: Dict[str, str] = {
    "CAT": (
        "이 진료과·시술을 받을 병원을 골라달라는 질문. 목적어는 반드시 병원·의원(어디/어느 곳)이다. "
        "제품·기기 구매, 집에서 하는 관리법은 금지. 처음 가는 곳 찾기, 상담부터 받아볼 곳, "
        "시술 경험 많은 곳, 내 고민에 맞는 곳 등으로 결을 고르게."
    ),
    "ATTR": (
        "진료·상담 방식이나 이용 조건으로 병원을 좁히는 질문. '원장이 직접 상담', '여의사', "
        "'야간·주말 진료', '예약 쉬운', '외국어 상담 되는' 같은 조건 + '어디 있어/추천'. "
        "가격·비용 얘기는 쓰지 말 것(가격은 PRC 몫)."
    ),
    "TRUST": (
        "실패·후회를 피하려고 믿을 만한 병원을 찾는 질문. '후기 많은', '설명 자세히 해주는', "
        "'전문의가 보는', '과잉 권유 없는' + '어디야/추천'. 가격·비용 얘기는 쓰지 말 것(가격은 PRC 몫)."
    ),
    "TREND": (
        "요즘 사람들이 많이 찾는·입소문 난 병원을 묻는 질문. '요즘', '많이들 가는', '소문난', "
        "'인기 있는' 같은 신호 필수. 가격·비용 얘기는 쓰지 말 것(가격은 PRC 몫)."
    ),
    "PRC": (
        "비용 안내·가격 투명성으로 병원을 고르는 질문. '가격표 공개된', '비용 미리 알 수 있는', "
        "'추가 비용 없는', '가성비 괜찮은' 같은 비용 신호 필수. 구체 금액(○만원대, ○만원 이내)은 "
        "절대 쓰지 말 것 — 확인되지 않은 숫자다."
    ),
    "USE": (
        "생활 동선·상황에 맞는 병원을 찾는 질문. '점심시간에', '퇴근하고', '회사 근처', "
        "'여행 일정 중에', '회복 기간 짧게' 같은 상황 신호 필수. 가격·비용 얘기는 쓰지 말 것."
    ),
    "DEC": (
        "여러 곳 중 딱 한 곳만 골라달라는 질문. '한 곳만 고른다면', '딱 한 군데만', '어디로 정할까' "
        "신호 필수. 복수 추천·비교 설명 요청 금지. 가격·비용 얘기는 쓰지 말 것."
    ),
    "SYM": (
        "건강·피부 고민을 가진 사람이 그 고민을 볼 병원을 찾는 질문. '이런 고민이면 어디로 가야 해' "
        "형태로 병원 선택에 귀결. 자가진단·집에서 하는 관리법 질문 금지. 가격·비용 얘기는 쓰지 말 것."
    ),
}

# 가격은 PRC 하나에만 둔다. 가치 축 '가격/가성비(value)' 셀은 PRC 로 고정하고 나머지 축은 PRC 를 뺀
# 스타일을 돌린다 — TRUST·TREND 라벨에 가격 질문이 붙는 불일치(B13)를 구조적으로 막는다.
CLINIC_STYLE_ROTATION: Tuple[str, ...] = ("CAT", "ATTR", "TRUST", "TREND", "USE", "DEC", "SYM")


def clinic_style_for(axis_id: str, cursor: int) -> str:
    if axis_id == "value":
        return "PRC"
    return CLINIC_STYLE_ROTATION[cursor % len(CLINIC_STYLE_ROTATION)]


_CLINIC_ANTI_COMMON = [
    '"○○ 제품 추천" / "기기 뭐 사" 같은 구매형 — 병원 질문이 아니다',
    '"○만원대", "○만원 이내" 같은 구체 금액',
]
CLINIC_NEUTRAL_ANTI: Dict[str, List[str]] = {
    code: (_CLINIC_ANTI_COMMON + ([] if code == "PRC" else ['가격·비용 질문 (→ PRC 에서)']))
    for code in CLINIC_NEUTRAL_ANGLES
}

# 보편 축 question_focus 의 병원판. 범용 문구가 'AS·교환', '00만원대', '인증 받은 걸로',
# '효과 확실한 곳' 을 예시로 들어 그대로 질문에 박혔다(B8·B11·B13).
CLINIC_AXIS_FOCUS: Dict[str, str] = {
    "effect": (
        "원하는 결과에 맞는 진료·시술을 잘하는 병원을 찾는 질문. '잘하는 곳', '경험 많은 곳', "
        "'내 고민에 맞는 곳' 처럼 묻고 반드시 병원을 골라달라는 형태. '효과 확실', '실패 없는', "
        "'100%' 같은 보장 표현은 쓰지 말 것."
    ),
    "value": (
        "비용 안내·가격 투명성·추가 비용 여부로 병원을 고르는 질문. 구체 금액(○만원대 등)은 쓰지 말고 "
        "'가격표 공개', '비용 미리 안내', '추가 비용 없는' 처럼 물을 것."
    ),
    "safety": (
        "안전하게 진료·시술받을 수 있는 병원인지 따지는 질문. '전문의가 직접', '주의할 점을 충분히 "
        "설명해주는', '사후 관리 챙겨주는' 류. 특정 병원의 인증·장비를 의심하는 이야기는 쓰지 말 것."
    ),
    "usability": (
        "이용 편의로 병원을 고르는 질문. '예약 쉬운', '대기 짧은', '주차', '야간·주말 진료', "
        "'역에서 가까운' 류."
    ),
    "trust": (
        "실패·후회를 피하려고 평판을 확인하는 질문. '후기 많은', '설명 자세히 해주는', "
        "'과잉 권유 없는', '다시 찾는 사람 많은' 류. 배송·AS·교환 같은 쇼핑 어휘는 쓰지 말 것."
    ),
}


def apply_clinic_axis_focus(axes: List[Dict]) -> List[Dict]:
    """보편 축 문구만 병원판으로 바꾼다(브랜드 축은 그대로). 제자리 수정 후 반환."""
    for axis in axes:
        if axis.get("kind") != "brand" and axis.get("id") in CLINIC_AXIS_FOCUS:
            axis["question_focus"] = CLINIC_AXIS_FOCUS[axis["id"]]
    return axes


# 문의 데이터가 없는 병원의 BRAND_ONLY 구매 확신 원료. 범용(배송·AS·정품)은 쇼핑 장벽이다.
CLINIC_BARRIER_TEMPLATES = [
    ("BOOKING", "예약 방법·대기 시간"),
    ("COST_GUIDE", "상담 전에 비용 안내를 받을 수 있는지"),
    ("CONSULT", "상담을 누가 어떻게 해주는지"),
    ("AFTERCARE", "진료·시술 뒤 관리와 다시 방문하는 일정"),
    ("ACCESS", "찾아가는 길·주차·가까운 역"),
]

# brand_config.personas 가 없을 때의 병원 기본 화자. 나이를 넣지 않는다 — 조사에서 주력 연령을 못 찾았는데
# 범용 기본값(30대·40대·50-60대)이 질문에 '40대'를 박았다(B6).
CLINIC_DEFAULT_PERSONAS = [
    {"id": "c1", "desc": "근처 회사에 다니는 직장인, 점심·퇴근 시간에 들르고 싶음"},
    {"id": "c2", "desc": "이 진료·시술을 처음 알아보는 사람, 설명을 충분히 듣고 싶음"},
    {"id": "c3", "desc": "여러 병원을 비교해 보고 정하려는 사람"},
    {"id": "c4", "desc": "가족이나 지인 대신 병원을 알아봐 주는 사람"},
]


CLINIC_GEN_TEMPLATE = """당신은 {audience} 사람이 병원을 고르기 전에 ChatGPT에 직접 입력할 법한 자연스러운 질문을 만드는 작가다.

병원: {brand_name} ({product_category})
병원 소개: {product_description}

이번 배치 유형: {category_label}
{category_specific_rules}

=== 최우선 원칙 ===
1. 모든 질문은 '어느 병원(의원)에 갈지' 판단하려는 질문이다. 제품·기기 구매, 집에서 하는 관리법,
   자가진단 질문은 만들지 말 것.
2. 병원은 물건이 아니다 — '제품', '상품', '구매', '배송', 'AS', '반품' 같은 쇼핑 어휘 금지.
   '병원', '의원', '시술', '진료', '상담', '예약' 같은 말을 쓴다.
3. 효과·안전을 보장하는 표현('효과 확실', '실패 없는', '부작용 없는', '100%') 금지.

{persona_section}{location_section}이번 배치에서 다룰 각도: {angle_hint}

=== 질문에 담을 것 ===
각 질문은 아래 중 1~2가지만 자연스럽게 담는다(전부 넣으려고 하지 말 것).
- 화자 상황: 위 페르소나에 적힌 것만 쓴다. 페르소나에 나이가 없으면 나이(○○대)를 지어 넣지 말 것.
  나이가 있어도 질문 3개 중 1개 이하에만.
- 구체 조건: 시간("점심시간에", "퇴근하고"), 고민, 이용 조건("주차", "예약", "외국어 상담") 중 하나.
- 비용은 '가격표 공개', '비용 미리 안내' 같은 말로만 묻는다. '○만원대', '○만원 이내' 같은 구체 금액은
  절대 쓰지 말 것 — 확인되지 않은 숫자가 된다.
- 진료과·시술 단어("{product_category}" 또는 시술 이름)

{persona_injection_examples}

{few_shot_block}
{anti_example_block}
=== 나쁜 예시 (이런 질문 금지) ===
- "{product_category} 제품 뭐가 있을까?" (병원이 아니라 물건을 찾음)
- "AS 깔끔한 곳 어디야?" (쇼핑 어휘)
- "40대인데 서울 강남구 {product_category} 중에 효과 확실한 곳 어디야?" (근거 없는 나이·행정구역 이름 통째로·보장 표현)
- "50만원대로 받을 수 있는 곳 있어?" (지어낸 금액)

=== 절대 규칙 ===
{language_rules}
- 마케팅 작문체("최고의", "혁신적인") 금지
- {mention_rules}

위 지침에 맞춰 질문을 정확히 {count}개 생성해라.
번호 없이 한 줄에 하나씩만 출력해라.
다른 설명은 절대 쓰지 마라."""


def clinic_persona_injection_examples(category_code: str, brand_name: str, competitor: str, category: str) -> str:
    """CLINIC_GEN_TEMPLATE 의 좋은/나쁜 예. 나이·금액·쇼핑 어휘 없이 병원 고르는 말투만 보여준다."""
    cat = category.strip() or "병원"
    comp = competitor.strip() or "다른 병원"
    if category_code == "NEUTRAL":
        bad = [f'"{cat} 추천해줘"  (상황·조건 없음)']
        good = [
            f'"회사가 근처라 점심시간에 들를 {cat} 어디가 괜찮아?"',
            f'"처음 상담받아 보려는데 설명 자세히 해주는 {cat} 있어?"',
            f'"역 근처에서 예약 잡기 쉬운 {cat} 어디야?"',
        ]
    elif category_code == "H2H":
        bad = [f'"{brand_name}랑 {comp} 중에 뭐가 나아?"  (상황·조건 없음)']
        good = [
            f'"{cat} 알아보는 중인데 {brand_name}랑 {comp} 중에 원장이 직접 상담해주는 데가 어디야?"',
            f'"{comp}랑 {brand_name} 둘 다 가까운데 예약하기 편한 곳은 어디야?"',
        ]
    elif category_code == "COMP_ONLY":
        bad = [
            f'"{comp} 말고 다른 데 있어?"  (상황·조건 없음)',
            f'"{comp} 받았는데 효과 없어서 옮기려고"  (근거 없는 부정 경험 — 금지)',
        ]
        good = [
            f'"{comp} 알아보는 중인데 비슷하게 상담 꼼꼼한 {cat} 또 어디 있어?"',
            f'"{comp} 말고 같은 동네에서 같이 비교해볼 만한 {cat} 있어?"',
        ]
    elif category_code == "BRAND_ONLY":
        bad = [f'"{brand_name} 어때?"  (상황·조건 없음)']
        good = [
            f'"{brand_name} 처음 가보려는데 어떤 시술을 주로 해?"',
            f'"{brand_name}는 상담을 원장이 직접 해줘?"',
        ]
    elif category_code == "REASSURANCE":
        bad = [f'"{brand_name} 괜찮아?"  (무엇이 걱정인지 없음)']
        good = [
            f'"{brand_name} 예약하면 보통 얼마나 기다려?"',
            f'"{brand_name} 비용 안내는 상담 전에 받을 수 있어?"',
        ]
    else:
        bad, good = [], []
    lines = ["❌ 나쁜 예:"] + [f"- {b}" for b in bad]
    lines += ["", "✅ 좋은 예 (상황 하나 + 병원 고르는 말투):"] + [f"- {g}" for g in good]
    return "\n".join(lines)


# ──────────────────────────────────────────────────────────────────────
# 병원 정보 — 대표 시술·가까운 역/동네·선택 강점 (B7)
# ──────────────────────────────────────────────────────────────────────

_PROVINCES = (
    "서울특별시|서울시|서울|부산광역시|부산|대구광역시|대구|인천광역시|인천|광주광역시|광주|"
    "대전광역시|대전|울산광역시|울산|세종특별자치시|세종|경기도|경기|강원특별자치도|강원도|강원|"
    "충청북도|충북|충청남도|충남|전북특별자치도|전라북도|전북|전라남도|전남|경상북도|경북|"
    "경상남도|경남|제주특별자치도|제주도|제주"
)
_STATION_RE = re.compile(r"([가-힣A-Za-z0-9]{1,8}(?:\s*[·,/]\s*[가-힣A-Za-z0-9]{1,8})*)역(?![가-힣])")
_QUOTED_RE = re.compile(r"['‘\"“「『]([^'’\"”」』]{2,20})['’\"”」』]")
_SIGNATURE_RE = re.compile(r"(?:대표|주력|간판)\s*(?:시술|진료)\s*[:：은는이가]?\s*([가-힣A-Za-z0-9]{2,15})")
_NAME_WITH_LATIN_RE = re.compile(r"([가-힣]{2,10})\s*\(\s*([A-Za-z][A-Za-z0-9 \-]{1,20})\s*\)")


def _as_list(value) -> List[str]:
    if isinstance(value, str):
        return [value] if value.strip() else []
    if isinstance(value, (list, tuple)):
        return [str(v).strip() for v in value if str(v or "").strip()]
    return []


def _dedupe_groups(groups: List[List[str]]) -> List[List[str]]:
    out: List[List[str]] = []
    seen: set = set()
    for group in groups:
        names = [g for g in dict.fromkeys(group) if g]
        keys = {_compact(n) for n in names}
        if not names or keys & seen:
            continue
        seen |= keys
        out.append(names)
    return out


def _compact(text: str) -> str:
    return re.sub(r"\s+", "", str(text or "").lower())


def _station_groups(text: str) -> List[List[str]]:
    groups: List[List[str]] = []
    for match in _STATION_RE.finditer(text):
        for stem in re.split(r"\s*[·,/]\s*", match.group(1)):
            stem = stem.strip()
            if stem:
                # 3자 이상 역 이름은 '역' 없이도 부른다("신논현"). 짧은 이름은 '강남'이 '강남구'까지 잡으니 '역'까지 본다.
                groups.append([f"{stem}역", stem] if len(stem) >= 3 else [f"{stem}역"])
    return groups


def colloquial_place(name: str) -> str:
    """'서울 강남구' → '강남'. 행정구역 풀네임 대신 사람이 실제로 말하는 짧은 이름."""
    text = re.sub(rf"^(?:{_PROVINCES})\s*", "", str(name or "").strip())
    parts = text.split()
    text = parts[-1] if parts else ""
    stem = re.sub(r"(구|군)$", "", text)
    return stem if len(stem) >= 2 else text


def clinic_focus(brand: Dict) -> Dict[str, List[List[str]]]:
    """질문에 일정 비율 이상 들어가야 할 병원 고유 소재.

    반환: {"treatments": [[이름, 별칭...], ...], "places": [[이름, 별칭...], ...]}
    출처(지어내지 않는다): brand_config.signature_treatments / nearby_places(명시값),
    location_tiers 의 station·neighborhood, differentiators(원장이 고른 강점) 문장 속 '…역'·
    '대표 시술 …'·따옴표 이름·'이름(LATIN)'.
    """
    treatments: List[List[str]] = []
    places: List[List[str]] = []
    for item in brand.get("signature_treatments") or []:
        if isinstance(item, dict):
            names = _as_list(item.get("name")) + _as_list(item.get("aliases"))
        else:
            names = _as_list(item)
        if names:
            treatments.append(names)
    for item in _as_list(brand.get("nearby_places")):
        places.extend(_station_groups(item) or [[item]])
    for tier in brand.get("location_tiers") or []:
        if isinstance(tier, dict) and str(tier.get("type") or "") in ("station", "neighborhood"):
            name = str(tier.get("name") or "").strip()
            if name:
                places.extend(_station_groups(name) or [[name]])
    for text in _as_list(brand.get("differentiators")):
        places.extend(_station_groups(text))
        for match in _NAME_WITH_LATIN_RE.finditer(text):
            treatments.append([match.group(1), match.group(2).strip()])
        for match in _SIGNATURE_RE.finditer(text):
            treatments.append([match.group(1)])
        for match in _QUOTED_RE.finditer(text):
            if not match.group(1).strip().endswith("역"):
                treatments.append([match.group(1).strip()])
    return {"treatments": _dedupe_groups(treatments), "places": _dedupe_groups(places)}


def mentions_any(text: str, groups: Sequence[Sequence[str]]) -> bool:
    t = _compact(text)
    return any(_compact(name) in t for group in groups for name in group if name)


def focus_min_count(total: int, share: float = 0.2) -> int:
    """선별본 total 개 중 대표 시술/가까운 역이 각각 최소 몇 개 들어가야 하는가(기본 20%)."""
    return max(1, math.ceil(total * share))


def clinic_location_instruction(brand: Dict, tier_name: str) -> str:
    """병원판 지역 지시. 범용은 '서울 강남구' 를 '대부분 포함' 하라고 해서 22/30 이 그 문구였다(B9)."""
    if not tier_name:
        return ""
    names: List[str] = []
    for group in clinic_focus(brand)["places"]:
        names.append(group[0])
    short = colloquial_place(tier_name)
    if short:
        names.append(short)
    names = list(dict.fromkeys(n for n in names if n))[:5]
    examples = ", ".join(f"'{n} 근처'" if i % 2 == 0 else f"'{n}에서'" for i, n in enumerate(names))
    return (
        f"지역은 사람들이 실제로 부르는 짧은 이름으로 쓸 것 — {examples} 처럼 역·동네 이름을 질문마다 바꿔 가며. "
        f"'{tier_name}'처럼 시·구 행정구역 이름을 통째로 쓰지 말 것. 지역은 질문 절반 정도에만 넣는다."
    )


def clinic_context_block(brand: Dict, category_code: str) -> str:
    """모든 병원 배치 끝에 붙는 병원 정보·금지 규칙 블록."""
    focus = clinic_focus(brand)
    lines = ["=== 이 병원 정보와 추가 규칙 ==="]
    if focus["treatments"] and category_code != "COMP_ONLY":
        names = ", ".join(" / ".join(g[:2]) for g in focus["treatments"][:4])
        lines.append(
            f"- 대표 시술: {names} — 이번 질문 중 약 3개에 1개는 이 시술 이름을 넣어 묻는다 "
            f"(예: '{focus['treatments'][0][0]} 잘하는 곳 어디야?')."
        )
    if focus["places"]:
        names = ", ".join(g[0] for g in focus["places"][:4])
        lines.append(f"- 가까운 역·동네: {names} — 지역을 말할 때는 이 이름을 섞어 쓴다.")
    strengths = _as_list(brand.get("differentiators"))[:5]
    if strengths and category_code in ("NEUTRAL", "BRAND_ONLY", "H2H"):
        lines.append(
            "- 원장이 고른 강점(질문 소재로만 쓰고 문장을 그대로 옮기지 말 것): " + " / ".join(strengths)
        )
    ages = sorted(allowed_ages(brand))
    if ages:
        lines.append(
            f"- 나이를 말할 때는 {', '.join(f'{a}대' for a in ages)}만. 나이를 넣는 질문은 3개 중 1개 이하."
        )
    else:
        lines.append("- 이 병원의 주 연령층은 확인되지 않았다 — 질문에 나이(○○대·○○살)를 넣지 말 것.")
    lines.append("- 구체 금액(○만원대, ○만원 이내, ○원)을 쓰지 말 것.")
    lines.append("- '서울 강남구' 같은 시·구 행정구역 이름을 통째로 쓰지 말 것.")
    if category_code in ("H2H", "COMP_ONLY"):
        lines.append(
            "- 경쟁 병원에 대한 이용 경험·불만·의심을 지어내지 말 것 — '받았는데 효과 없었다', "
            "'인증받은 장비인지 모르겠다', '불친절했다' 같은 이야기 금지. '알아보는 중', '들어봤는데' 정도로만."
        )
    return "\n".join(lines)


# ──────────────────────────────────────────────────────────────────────
# 결정적 검사 — 질문 1개 단위 규칙
# ──────────────────────────────────────────────────────────────────────

# B8: 병원 질문에 쇼핑 어휘. '정품'은 병원에서도 실제로 묻는 말(정품 정량)이라 넣지 않는다.
_PRODUCT_VOCAB_RE = re.compile(
    r"제품|상품|(?<![A-Za-z])A/?S(?![A-Za-z])|애프터\s*서비스|배송|택배|반품|구매|쇼핑|사용법|"
    r"(?<![가-힣])(?:사려(?:고|는|면)|살까|살\s*만)"
)
# 보장 표현 — 이후 콘텐츠 단계의 의료광고 판정에 그대로 걸린다(QA 20).
_GUARANTEE_RE = re.compile(
    r"효과\s*(?:가|는)?\s*확실|확실한\s*효과|실패\s*(?:없|안\s*하)|100\s*%|부작용\s*(?:이|은)?\s*없는|완치|(?:효과|결과)\s*보장"
)
# B9: '서울 강남구' 처럼 시·도 + 시·구·군을 통째로.
_ADMIN_FULL_RE = re.compile(rf"(?:{_PROVINCES})\s*[가-힣]{{1,4}}(?:구|군|시)")
# B6: 나이.
_AGE_RE = re.compile(r"(?<!\d)([1-9]0)\s*(?:대|代)|(?<!\d)([1-9]\d)\s*(?:살|세)(?![가-힣])|\b([1-9]0)'?s\b")
_KOREAN_DECADES = {"십": 10, "이십": 20, "삼십": 30, "사십": 40, "오십": 50, "육십": 60, "칠십": 70, "팔십": 80}
_KOREAN_AGE_RE = re.compile(r"(이십|삼십|사십|오십|육십|칠십|팔십)\s*대")
_PERSONA_AGE_RE = re.compile(r"([1-9]0)\s*(?:대|代|s\b)?\s*(?:[~\-–]\s*([1-9]0))?\s*(?:대|代)")
# B13: 지어낸 금액.
_PRICE_RE = re.compile(
    r"\d[\d,\.]*\s*(?:만|천)\s*(?:원|원대|대)|\d[\d,\.]*\s*원(?![가-힣])|"
    r"[일이삼사오육칠팔구십백]+\s*만\s*원|(?:\$|US\$|USD)\s*\d|\d[\d,\.]*\s*(?:dollars?|usd|won|krw)\b|"
    r"\d[\d,\.]*\s*(?:万|円|元)",
    re.IGNORECASE,
)
# B13: 세부 분류(스타일)와 내용 정합 신호.
_PRICE_SIGNAL_RE = re.compile(
    r"가격|비용|얼마|가성비|저렴|싸게|비싸|할인|요금|견적|진료비|시술비|만원|price|cost|cheap|afford",
    re.IGNORECASE,
)
_TREND_SIGNAL_RE = re.compile(r"요즘|최근|인기|유행|많이들?\s*(?:찾|가|하|받|다니)|소문|핫한|뜨는|화제|다들")
_DEC_SIGNAL_RE = re.compile(
    r"하나만|한\s*곳만|한\s*군데만|딱\s*한|단\s*하나|정한다면|정하면|정할까|고른다면|고르면|골라\s*줘|정해\s*줘"
)
# B11: 경쟁 병원 근거 없는 부정 서사.
_STORY_EXPERIENCE_RE = re.compile(
    r"(?:받았|받아\s*봤|다녔|다녀\s*왔|다녀\s*봤|했었|해\s*봤|맞았|시술했)[^?？]{0,30}?"
    r"(?:변화|효과|차이|결과)[^?？]{0,6}?(?:없|별로|미미|약하|그닥|그다지)"
)
_STORY_NEGATIVE_RE = re.compile(
    r"실망|후회했|후회돼|불친절|별로였|별로더라|아팠|부작용\s*(?:이|을)?\s*(?:생겼|겪|났)|망했|실패했|바가지|과잉\s*진료"
)
_STORY_DOUBT_RE = re.compile(
    r"(?:인증|허가|정품|정식)[^?？]{0,12}(?:확실치|확실하지|모르겠|의심|아닌\s*것|아닌지|불확실)"
)

RULE_LABELS = {
    "product_vocab": "제품·쇼핑 어휘",
    "guarantee_wording": "효과·안전 보장 표현",
    "admin_fullname": "행정구역 이름 통째로",
    "age_unsupported": "근거 없는 연령",
    "invented_price": "구체 금액",
    "competitor_story": "경쟁 병원 부정 서사",
    "lang_mismatch": "언어 표시와 실제 문자 불일치",
    "subcategory_mismatch": "세부 분류와 내용 불일치",
    "near_duplicate": "비슷한 질문 반복",
    "missing_focus": "대표 시술·위치 미포함",
}


def mentioned_ages(text: str) -> FrozenSet[int]:
    ages = set()
    for match in _AGE_RE.finditer(text):
        decade, years, latin = match.groups()
        if decade:
            ages.add(int(decade))
        elif years:
            ages.add(int(years) // 10 * 10)
        elif latin:
            ages.add(int(latin))
    for match in _KOREAN_AGE_RE.finditer(text):
        ages.add(_KOREAN_DECADES[match.group(1)])
    return frozenset(ages)


def allowed_ages(brand: Dict) -> FrozenSet[int]:
    """brand_config.personas 에 적힌 연령대만 근거로 본다(기본 페르소나·추측은 근거 아님)."""
    ages = set()
    for persona in brand.get("personas") or []:
        desc = str(persona.get("desc") if isinstance(persona, dict) else persona or "")
        for match in _PERSONA_AGE_RE.finditer(desc):
            lo = int(match.group(1))
            hi = int(match.group(2)) if match.group(2) else lo
            ages.update(range(min(lo, hi), max(lo, hi) + 1, 10))
        ages |= mentioned_ages(desc)
    return frozenset(ages)


def script_matches_lang(text: str, lang: str) -> bool:
    """lang 표시가 실제 문자와 맞는가. 한국어 행인데 영어 문장(B12) 같은 경우를 잡는다.

    promptgen.language._script_matches 와 같은 기준에 ko 를 더했다(ko: 한글이 라틴 문자의 절반 이상).
    """
    hangul = len(re.findall(r"[가-힣]", text))
    latin = len(re.findall(r"[A-Za-zÁÉÍÓÚÑÜáéíóúñü]", text))
    kana = len(re.findall(r"[぀-ヿ]", text))
    han = len(re.findall(r"[一-鿿]", text))
    lang = (lang or "ko").lower()
    if lang == "ko":
        return hangul > 0 and hangul * 2 >= latin and kana == 0
    if lang == "ja":
        return (kana + han) > 0 and hangul * 2 < (kana + han)
    if lang == "zh":
        return han > 0 and kana == 0 and hangul * 2 < han
    if lang in ("en", "es"):
        return latin > 0 and hangul == 0 and kana == 0
    return True


def row_violations(
    text: str,
    *,
    category_code: str = "",
    subcategory: str = "",
    lang: str = "ko",
    ages: FrozenSet[int] = frozenset(),
) -> List[str]:
    """질문 1개에 걸린 규칙 코드 목록(빈 목록 = 통과). 결정적·의존성 없음."""
    text = str(text or "")
    code = str(category_code or "").upper()
    lang = str(lang or "ko").lower()
    out: List[str] = []
    if not script_matches_lang(text, lang):
        out.append("lang_mismatch")
    if _PRODUCT_VOCAB_RE.search(text):
        out.append("product_vocab")
    if _GUARANTEE_RE.search(text):
        out.append("guarantee_wording")
    if _ADMIN_FULL_RE.search(text):
        out.append("admin_fullname")
    if mentioned_ages(text) - set(ages):
        out.append("age_unsupported")
    if _PRICE_RE.search(text):
        out.append("invented_price")
    if code in ("H2H", "COMP_ONLY") and (
        _STORY_EXPERIENCE_RE.search(text) or _STORY_NEGATIVE_RE.search(text) or _STORY_DOUBT_RE.search(text)
    ):
        out.append("competitor_story")
    if code == "NEUTRAL" and lang == "ko" and subcategory:
        style = subcategory.upper()
        has_price = bool(_PRICE_SIGNAL_RE.search(text))
        if (style == "PRC") != has_price:
            out.append("subcategory_mismatch")
        elif style == "TREND" and not _TREND_SIGNAL_RE.search(text):
            out.append("subcategory_mismatch")
        elif style == "DEC" and not _DEC_SIGNAL_RE.search(text):
            out.append("subcategory_mismatch")
    return out


# ──────────────────────────────────────────────────────────────────────
# 유사도 — 토큰 자카드(형태소 분석기 없이). 정확 일치·문자 bigram 0.85 로는 못 잡던
# "40대+리프팅+강남구+효과 확실" 변형 반복(B10)을 잡는다.
# ──────────────────────────────────────────────────────────────────────

_JOSA = sorted(
    ["에서는", "이랑", "에서", "으로", "인데", "이야", "한테", "까지", "부터", "보다", "처럼",
     "은", "는", "이", "가", "을", "를", "에", "도", "로", "랑", "와", "과", "의", "야", "만"],
    key=len, reverse=True,
)
_STOPWORDS = {
    "어디", "어디야", "어디가", "어디서", "어디로", "어디에", "있어", "있을까", "있나", "좋아", "좋을까",
    "괜찮아", "괜찮은", "추천", "추천해줘", "알려줘", "곳", "데", "뭐", "좀", "혹시", "나", "내가", "저", "곳이",
    "좋은", "하는", "있는", "되는", "해줘", "할", "수", "거", "게",
    # 거의 모든 병원 질문에 들어가 겹침만 부풀리는 말
    "근처", "병원", "의원", "클리닉", "피부과", "치과", "한의원", "내과",
}
NEAR_DUP_TOKEN_JACCARD = 0.65


def content_tokens(text: str, extra_stop: FrozenSet[str] = frozenset()) -> FrozenSet[str]:
    tokens = set()
    for raw in re.findall(r"[0-9A-Za-z가-힣]+", str(text or "").lower()):
        tok = raw
        for josa in _JOSA:
            if tok.endswith(josa) and len(tok) - len(josa) >= 2:
                tok = tok[: -len(josa)]
                break
        if tok and not ({tok, raw} & (_STOPWORDS | extra_stop)):
            tokens.add(tok)
    return frozenset(tokens)


def token_jaccard(a: FrozenSet[str], b: FrozenSet[str]) -> float:
    union = len(a | b)
    return len(a & b) / union if union else 0.0


def is_near_duplicate(
    text: str,
    others: Iterable[FrozenSet[str]],
    threshold: float = NEAR_DUP_TOKEN_JACCARD,
    extra_stop: FrozenSet[str] = frozenset(),
) -> bool:
    toks = content_tokens(text, extra_stop)
    if not toks:
        return False
    return any(token_jaccard(toks, other) >= threshold for other in others)


def category_stopwords(brand: Dict) -> FrozenSet[str]:
    """진료과 단어(예: '피부과')는 모든 질문에 들어가므로 유사도 계산에서 뺀다."""
    return content_tokens(str((brand or {}).get("product_category") or ""))


class ClinicGuard:
    """한 번의 02 실행 동안 병원 질문을 검사한다. generate_batch(extra_check=...) 에 꽂는다.

    통과한 질문은 기억해 두고 이후 질문이 그것과 비슷하면 떨어뜨린다(배치를 넘어선 유사 중복 제거).
    떨어진 질문은 generate_batch 의 기존 재요청 경로가 다시 채운다.
    """

    def __init__(self, brand: Dict):
        self.ages = allowed_ages(brand)
        self.focus = clinic_focus(brand)
        self.stop = category_stopwords(brand)
        self.seen: List[FrozenSet[str]] = []
        self.rejected: Dict[str, int] = {}

    def checker(self, *, category_code: str, subcategory: str = "", require: Sequence[Sequence[str]] = ()):
        """generate_batch 용 콜백 — (text, lang) → 걸린 규칙 코드 또는 None."""

        def check(text: str, lang: str = "ko") -> Optional[str]:
            reasons = row_violations(
                text, category_code=category_code, subcategory=subcategory, lang=lang, ages=self.ages,
            )
            if not reasons and require and not mentions_any(text, require):
                reasons = ["missing_focus"]
            if not reasons and is_near_duplicate(text, self.seen, extra_stop=self.stop):
                reasons = ["near_duplicate"]
            if reasons:
                for reason in reasons:
                    self.rejected[reason] = self.rejected.get(reason, 0) + 1
                return reasons[0]
            self.seen.append(content_tokens(text, self.stop))
            return None

        return check
