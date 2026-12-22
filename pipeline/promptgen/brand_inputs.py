"""promptgen.brand_inputs — brand_config 해석(감사 설정·목표 수량·경쟁사·토큰)과 고객 인사이트/경쟁사 프로필 블록, 줄 정규화·(근사)중복 제거.

02_generate_prompts.py 에서 분리(동작 불변). 엔트리포인트·main 은 02 에 남아 있다.
"""

import re
from typing import Dict, List

from .settings import (
    DEFAULT_BRAND_ONLY_REASSURANCE_RATIO,
    DEFAULT_CATEGORY_TARGETS,
    DEFAULT_COMPETITOR_LIMIT,
)


def customer_insight_block(brand: Dict) -> str:
    """brand_config.customer_insight (문자열 또는 목록) → 모든 셀에 주입되는 실측 인사이트 블록.

    채널톡·CRM 등 실제 고객 데이터에서 확인된 사실(무엇을 묻는지, 어떤 이름으로 부르는지,
    어떤 조건이 붙는지)을 질문의 소재·조건·표현에 반영시킨다. 숫자·통계는 질문에 넣지 않는다.
    """
    raw = brand.get("customer_insight")
    if not raw:
        return ""
    items = [str(x).strip() for x in raw] if isinstance(raw, list) else [str(raw).strip()]
    items = [x for x in items if x][:14]
    if not items:
        return ""
    return (
        "[실제 고객 데이터(상담·매출)에서 확인된 사실 — 질문의 소재·조건·어휘를 여기에 맞춰라. "
        "통계 수치 자체를 질문에 쓰지 말고, 고객이 실제로 쓰는 이름·조건·걱정을 질문에 녹여라]\n"
        + "\n".join(f"- {x}" for x in items)
    )


def competitor_profile_for(brand: Dict, competitor_name: str) -> str:
    """brand_config.competitors[].profile (웹 조사로 확인한 경쟁사 특성) 반환. 없으면 ""."""
    target = normalize_for_match(competitor_name or "")
    for c in brand.get("competitors") or []:
        if not isinstance(c, dict):
            continue
        if normalize_for_match(str(c.get("name") or "")) == target:
            return str(c.get("profile") or "").strip()
    return ""


# ──────────────────────────────────────────────────────────────────────
# 헬퍼
# ──────────────────────────────────────────────────────────────────────

def get_audit_settings(brand: Dict) -> Dict:
    s = brand.get("audit_settings", {})
    return s if isinstance(s, dict) else {}


def competitors_optional(brand: Dict) -> bool:
    """audit_settings.allow_no_competitors — 경쟁사 없이 NEUTRAL·BRAND_ONLY 만으로 생성해도 되는가.

    옵트인이다. 기본은 경쟁사가 비면 잘못된 설정으로 보고 멈춘다.
    """
    return bool(get_audit_settings(brand).get("allow_no_competitors"))


def get_category_targets(brand: Dict) -> Dict[str, int]:
    s = get_audit_settings(brand)
    configured = s.get("category_targets", {}) if isinstance(s.get("category_targets"), dict) else {}
    targets = DEFAULT_CATEGORY_TARGETS.copy()
    for k, v in configured.items():
        if k in targets:
            targets[k] = int(v)
    legacy_reassurance = int(configured.get("REASSURANCE", 0) or 0)
    if legacy_reassurance > 0:
        # 구버전 설정 호환: 별도 상위 카테고리였던 REASSURANCE 목표는
        # BRAND_ONLY 전체 목표에 흡수하고, 아래 split helper에서 하위유형으로 배정한다.
        targets["BRAND_ONLY"] += legacy_reassurance
    return targets


def get_legacy_reassurance_target(brand: Dict) -> int:
    s = get_audit_settings(brand)
    configured = s.get("category_targets", {}) if isinstance(s.get("category_targets"), dict) else {}
    return max(0, int(configured.get("REASSURANCE", 0) or 0))


def get_brand_only_reassurance_target(brand: Dict, brand_only_target: int) -> int:
    """BRAND_ONLY 내부에서 구매 직전 불안 해소 질문이 차지할 수량.

    기본은 BRAND_ONLY 의 35%. 신규 설정 brand_only_reassurance_count 또는
    brand_only_reassurance_ratio 로 조정 가능하다. 구버전 category_targets.REASSURANCE
    값이 있으면 그 수량을 그대로 BRAND_ONLY 하위유형으로 유지한다.
    """
    if brand_only_target <= 0:
        return 0

    s = get_audit_settings(brand)
    if "brand_only_reassurance_count" in s:
        return min(brand_only_target, max(0, int(s.get("brand_only_reassurance_count") or 0)))

    legacy_target = get_legacy_reassurance_target(brand)
    if legacy_target > 0:
        return min(brand_only_target, legacy_target)

    ratio = s.get("brand_only_reassurance_ratio", DEFAULT_BRAND_ONLY_REASSURANCE_RATIO)
    try:
        ratio = float(ratio)
    except (TypeError, ValueError):
        ratio = DEFAULT_BRAND_ONLY_REASSURANCE_RATIO
    ratio = max(0.0, min(1.0, ratio))
    if ratio <= 0:
        return 0
    return min(brand_only_target, max(1, round(brand_only_target * ratio)))


def get_competitors(brand: Dict) -> List[Dict]:
    """
    Returns list of competitor dicts with 'name', 'keywords', 'tokens' where
    tokens = [name] + keywords (dedupe preserved).
    """
    s = get_audit_settings(brand)
    limit = int(s.get("competitor_limit", DEFAULT_COMPETITOR_LIMIT) or DEFAULT_COMPETITOR_LIMIT)
    raw = brand.get("competitors", [])
    out = []
    for c in raw:
        if not isinstance(c, dict):
            continue
        name = c.get("name", "").strip()
        if not name:
            continue
        kws = [str(k).strip() for k in (c.get("keywords") or []) if str(k).strip()]
        tokens = [name] + [k for k in kws if k != name]
        out.append({"name": name, "keywords": kws, "tokens": tokens})
    return out[:limit]


def get_competitor_names(brand: Dict) -> List[str]:
    """Backward-compat helper — returns primary names only."""
    return [c["name"] for c in get_competitors(brand)]


def flatten_tokens(competitors: List[Dict]) -> List[str]:
    """모든 경쟁사의 모든 토큰(name + aliases)을 하나의 리스트로."""
    out = []
    for c in competitors:
        out.extend(c["tokens"])
    return out


def get_brand_name_tokens(brand: Dict) -> List[str]:
    tokens = [brand.get("brand_name", "") or "", brand.get("brand_name_en", "") or ""]
    tokens.extend(brand.get("brand_keywords") or [])
    return [t for t in tokens if t]


def normalize_prompt_line(line: str) -> str:
    """Strip number/bullet prefixes only if they form a list marker.

    절대로 본문 첫 단어의 숫자(예: '30대 직장인인데')를 잘라내지 말 것 — 페르소나
    주입 후 자주 발생하는 데이터 손상 원인. '1. ' / '- ' / '* ' 패턴만 제거한다.
    """
    s = line.strip()
    # 1) 숫자.닫는기호 형태의 번호 매김: "1.", "2)", "3 -" 만 제거
    s = re.sub(r'^\s*\d+\s*[\.\)]\s+', "", s)
    # 2) 따옴표 / 불릿 / 별표 / 닫는괄호 같은 leading 토큰만 제거 (digit 절대 포함 X)
    s = re.sub(r'^\s*["\'\-\*\)]+\s*', "", s)
    if s.endswith('"') or s.endswith("'"):
        s = s.rstrip('"\'')
    s = re.sub(r"\s+", " ", s)
    return s.strip()


def split_lines(text: str) -> List[str]:
    out = []
    for raw in text.split("\n"):
        n = normalize_prompt_line(raw)
        if n:
            out.append(n)
    return out


def dedupe_keep_order(prompts: List[str]) -> List[str]:
    """표층 문자열 기준 중복 제거 (대소문자/공백 정규화). 먼저 들어온 게 우선."""
    seen = set()
    out = []
    for p in prompts:
        key = re.sub(r"\s+", "", p.lower())
        if key and key not in seen:
            seen.add(key)
            out.append(p)
    return out


NEAR_DUP_JACCARD = 0.85  # 문자 bigram Jaccard 임계 — 이 이상이면 같은 질문의 변형으로 본다


def _char_bigrams(text: str) -> set:
    s = re.sub(r"\s+", "", text.lower())
    return {s[i:i + 2] for i in range(len(s) - 1)} if len(s) >= 2 else {s}


def dedupe_near(prompts: List[str], threshold: float = NEAR_DUP_JACCARD) -> List[str]:
    """근사 중복 제거 — 문자 bigram Jaccard 유사도 기반.

    표층 dedupe 는 한 글자만 달라도 통과시키는데(예: '뭐 있어?' vs '뭐 있나?'),
    질문 다양성을 위해 거의 같은 변형은 하나만 남긴다. O(n²)지만 배치 크기가
    수십 개 수준이라 무시 가능. 형태소 분석 없는 근사치라 임계는 보수적으로 0.85.
    """
    kept: List[str] = []
    kept_grams: List[set] = []
    for p in prompts:
        g = _char_bigrams(p)
        dup = False
        for kg in kept_grams:
            union = len(g | kg)
            if union and len(g & kg) / union >= threshold:
                dup = True
                break
        if not dup:
            kept.append(p)
            kept_grams.append(g)
    return kept


def normalize_for_match(text: str) -> str:
    return re.sub(r"\s+", "", text.lower())


def contains_any(text: str, needles: List[str]) -> bool:
    t = normalize_for_match(text)
    for n in needles:
        if not n:
            continue
        if normalize_for_match(n) in t:
            return True
    return False


def allocate_targets_to(total: int, targets: List[str]) -> Dict[str, int]:
    """총합을 대상 리스트에 균등 분배. 나머지는 앞에서부터 +1."""
    if not targets:
        return {}
    base = total // len(targets)
    remainder = total % len(targets)
    out = {}
    for i, t in enumerate(targets):
        out[t] = base + (1 if i < remainder else 0)
    return out

