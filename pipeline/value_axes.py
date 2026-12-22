"""파이프라인 공통 — 가치 축(value axis) 정의·검증·셀 플랜.

질문 생성(02)의 분류 뼈대. 4유형(NEUTRAL/H2H/COMP_ONLY/BRAND_ONLY)은
"누구를 묻는가"의 축으로 유지되고, 모든 질문은 추가로 "어떤 가치를
시험하는가"(value_axis)를 정확히 1개 갖는다.

축 구성 = 보편 축(고정 풀, 모든 브랜드 공통) + 브랜드 축(brand_config.value_axes,
팩트북/KB·리뷰에서 도출한 후보를 담당자가 확정). 보편 축은 브랜드에 유리한
질문만 생성되는 편향을 막는 대조군 역할이므로 끌 수 없다.

설계 문서: docs/value_axes_redesign_plan_20260726.md
"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional

# ──────────────────────────────────────────────────────────────────────
# 보편 축 — 카테고리 불문 소비자가 실제로 따지는 고정 5축.
# id 는 대시보드 계약(dashboard/lib/value-axes/contracts.ts)과 문자열로 일치해야
# 한다. question_focus 는 02 생성 프롬프트의 각도 문장으로 그대로 들어간다.
# ──────────────────────────────────────────────────────────────────────

UNIVERSAL_AXES: List[Dict[str, Any]] = [
    {
        "id": "effect",
        "label": "효과/성능",
        "kind": "universal",
        "question_focus": (
            "이 제품군이 약속한 효과가 실제로 나는지, 어느 정도 기간·조건에서 "
            "체감되는지를 따지는 질문. '진짜 효과 있어?', '얼마나 써야 달라져?', "
            "'효과 좋은 걸로 골라줘' 류."
        ),
        "keywords": ["효과", "성능", "체감", "결과", "개선", "변화", "확실", "잘 되는", "잘되는"],
    },
    {
        "id": "value",
        "label": "가격/가성비",
        "kind": "universal",
        "question_focus": (
            "예산·가격대·유지비·가성비로 제품을 고르는 질문. '00만원대에서', "
            "'가성비 좋은', '비싼 값을 하는지', '렌탈/구독이 나은지' 류. "
            "가격이 구매 판단의 중심이어야 한다."
        ),
        "keywords": ["가격", "가성비", "만원", "예산", "저렴", "비싸", "할인", "렌탈", "유지비", "구독"],
    },
    {
        "id": "safety",
        "label": "안전성/인증",
        "kind": "universal",
        "question_focus": (
            "몸·생활에 안전한지, 믿을 만한 인증·검증을 받았는지 따지는 질문. "
            "'부작용 없나', '인증 받은 걸로', '안전하게 쓸 수 있는' 류. "
            "특정 인증명을 미리 아는 듯 묻지 말고 소비자의 불안 관점에서 물을 것."
        ),
        "keywords": ["안전", "인증", "부작용", "검증", "허가", "자극", "위험", "믿을", "식약처", "KC"],
    },
    {
        "id": "usability",
        "label": "사용 편의",
        "kind": "universal",
        "question_focus": (
            "쓰기 쉬운지, 생활 속에서 꾸준히 쓸 수 있는지 따지는 질문. "
            "'간편한', '조용한', '관리 쉬운', '초보자도 되는', '바쁜데 짬짬이 쓸' 류."
        ),
        "keywords": ["편의", "간편", "쉬운", "편한", "관리", "세척", "소음", "조용", "휴대", "초보"],
    },
    {
        "id": "trust",
        "label": "신뢰/평판",
        "kind": "universal",
        "question_focus": (
            "실패·후회를 피하려고 평판과 실제 사용자 반응을 확인하는 질문. "
            "'후기 좋은', '재구매 많은', '실패 없는', 'AS·교환 문제 없는' 류."
        ),
        "keywords": ["후기", "리뷰", "평판", "재구매", "후회", "실패", "만족", "AS", "환불", "정품"],
    },
]

UNIVERSAL_AXIS_IDS = [axis["id"] for axis in UNIVERSAL_AXES]

# 오프라인 로컬 비즈니스(brand_config.location_tiers 설정된 브랜드) 전용 "효과" 축 오버라이드.
# 기본 question_focus는 "얼마나 써야 효과 나?" 류 순수 정보성 질문을 허용하는데, 이건
# 제품(케겔머신 등) 기준 설계라 온라인 제품엔 브랜드명이 답에 실릴 여지가 있지만
# 오프라인 지점(한의원 등)엔 AI가 특정 업체명을 낼 이유가 없는 질문이 되어버린다
# (2026-08-10, example_clinic 100개 생성분 육안 검토로 발견). location_tiers가 있는
# 브랜드만 이 축을 "장소 추천형"으로 바꾸고, 없는 브랜드는 UNIVERSAL_AXES 그대로 쓴다.
LOCAL_BUSINESS_EFFECT_FOCUS = (
    "효과 좋은 곳을 추천받거나 어떻게 고르는지 묻는 질문. '효과 좋은 데 추천해줘', "
    "'진짜 효과 확실한 곳 어디야', '효과 빠른 곳 알아?' 류로 반드시 장소를 골라달라는 "
    "형태여야 한다. '얼마나 다녀야 효과 나?'처럼 장소 추천 없이 순수 기간·정보만 묻는 "
    "질문은 피할 것 — 오프라인 지점 감사에서는 이런 질문에 AI가 특정 업체명을 답할 "
    "이유가 없어 감사 목적에 안 맞는다."
)

AXIS_ID_RE = re.compile(r"^[a-z][a-z0-9_]{1,31}$")

# 기본 매트릭스. audit_settings 로 브랜드별 조정 가능.
DEFAULT_TOTAL_PROMPTS = 100
# 카테고리 고정 비율 (2026-09-02 합의): 중립 최다 > 직접비교=경쟁단독 동률 > 자사 최소.
# 이전에는 H2H/COMP_ONLY 쿼터가 경쟁사 수에 비례해 먼저 깔리고 NEUTRAL 이 잔여를
# 받는 구조라, 경쟁사가 많은 브랜드일수록 중립이 하한까지 쪼그라들었다. 이제는
# 카테고리 예산을 비율로 먼저 확정하고, 그 예산을 축·경쟁사에 배분한다.
DEFAULT_CATEGORY_RATIOS = {
    "NEUTRAL": 45,
    "H2H": 20,
    "COMP_ONLY": 20,
    "BRAND_ONLY": 15,
}
MAX_BRAND_AXES = 5


class ValueAxisConfigError(ValueError):
    """brand_config.value_axes 가 계약을 위반해 생성을 진행할 수 없을 때."""


def _clean_keywords(raw: Any) -> List[str]:
    if not isinstance(raw, list):
        return []
    out: List[str] = []
    for item in raw:
        term = str(item or "").strip()
        if len(term) >= 2 and term not in out:
            out.append(term)
    return out


def _clamp_weight(raw: Any) -> int:
    try:
        weight = int(raw)
    except (TypeError, ValueError):
        return 2
    return max(1, min(3, weight))


def load_value_axes(brand: Dict[str, Any]) -> List[Dict[str, Any]]:
    """보편 5축 + brand_config.value_axes 의 확정 브랜드 축을 반환한다.

    브랜드 축 항목: {id, label, description?, evidence?, keywords?, weight?}
    - id: 소문자 슬러그, 보편 축과 충돌 금지 (권장 접두사 없음 — 그대로 저장)
    - weight: 1~3 사업 중요도(잔여 문항 배분에 사용), 기본 2
    잘못된 항목은 조용히 버리지 않고 실패시킨다 — 축은 질문셋의 뼈대라
    절반만 반영된 채 생성되면 안 된다.
    """
    axes: List[Dict[str, Any]] = []
    overrides = brand.get("value_axis_weights")
    weight_overrides = overrides if isinstance(overrides, dict) else {}
    is_local_business = bool(brand.get("location_tiers"))
    for base in UNIVERSAL_AXES:
        axis = dict(base)
        axis["weight"] = _clamp_weight(weight_overrides.get(base["id"], 2))
        if is_local_business and axis["id"] == "effect":
            axis["question_focus"] = LOCAL_BUSINESS_EFFECT_FOCUS
        axes.append(axis)

    raw = brand.get("value_axes")
    if raw in (None, ""):
        return axes
    if not isinstance(raw, list):
        raise ValueAxisConfigError("brand_config.value_axes must be a list")

    seen = set(UNIVERSAL_AXIS_IDS)
    brand_axes: List[Dict[str, Any]] = []
    for i, item in enumerate(raw):
        if not isinstance(item, dict):
            raise ValueAxisConfigError(f"value_axes[{i}] must be an object")
        axis_id = str(item.get("id") or "").strip()
        label = str(item.get("label") or "").strip()
        if not AXIS_ID_RE.fullmatch(axis_id):
            raise ValueAxisConfigError(
                f"value_axes[{i}].id must match {AXIS_ID_RE.pattern}: {axis_id!r}"
            )
        if axis_id in seen:
            raise ValueAxisConfigError(f"duplicate value axis id: {axis_id!r}")
        if not label:
            raise ValueAxisConfigError(f"value_axes[{i}].label is required")
        seen.add(axis_id)
        brand_axes.append({
            "id": axis_id,
            "label": label,
            "kind": "brand",
            "question_focus": str(item.get("description") or item.get("question_focus") or "").strip(),
            "evidence": str(item.get("evidence") or "").strip(),
            "keywords": _clean_keywords(item.get("keywords")),
            "weight": _clamp_weight(item.get("weight")),
        })
    if len(brand_axes) > MAX_BRAND_AXES:
        raise ValueAxisConfigError(
            f"too many brand value axes ({len(brand_axes)} > {MAX_BRAND_AXES})"
        )
    return axes + brand_axes


def axis_by_id(axes: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    return {axis["id"]: axis for axis in axes}


def match_axis_id(text: str, axes: List[Dict[str, Any]]) -> Optional[str]:
    """키워드 겹침이 가장 큰 축 id. 겹침이 없으면 None (강제 배정하지 않는다)."""
    haystack = str(text or "").lower()
    best_id: Optional[str] = None
    best_score = 0
    for axis in axes:
        score = sum(1 for kw in axis.get("keywords", []) if kw.lower() in haystack)
        if score > best_score:
            best_id = axis["id"]
            best_score = score
    return best_id


def bucket_vocab_by_axis(
    ranked_terms: List[str],
    axes: List[Dict[str, Any]],
    per_axis: int = 10,
) -> Dict[str, List[str]]:
    """리뷰 내용어 랭킹을 축별 어휘 팔레트로 버킷한다. 매칭 없는 어휘는 제외."""
    out: Dict[str, List[str]] = {}
    for axis in axes:
        seeds = [kw.lower() for kw in axis.get("keywords", [])]
        if not seeds:
            continue
        bucket = [t for t in ranked_terms if any(s in t.lower() for s in seeds)]
        if bucket:
            out[axis["id"]] = bucket[:per_axis]
    return out


# ──────────────────────────────────────────────────────────────────────
# 셀 플랜 — (유형 × 축 × 경쟁사) 단위의 생성 쿼터.
# ──────────────────────────────────────────────────────────────────────

def _matrix_settings(settings: Dict[str, Any]) -> Dict[str, Any]:
    def read_int(key: str, default: int, minimum: int = 0) -> int:
        try:
            value = int(settings.get(key, default))
        except (TypeError, ValueError):
            value = default
        return max(minimum, value)

    ratios = dict(DEFAULT_CATEGORY_RATIOS)
    configured = settings.get("category_ratios")
    if isinstance(configured, dict):
        for k in ratios:
            if k in configured:
                try:
                    ratios[k] = max(0, int(configured[k]))
                except (TypeError, ValueError):
                    pass
    # 비율 계약: 중립 최다 · 직접비교=경쟁단독 동률 · 자사 최소.
    # 브랜드별 오버라이드가 이 원칙을 깨면 설정 오류로 실패시킨다 —
    # 조용히 보정하면 "왜 이 비율로 나왔지"를 아무도 설명 못 하게 된다.
    if ratios["H2H"] != ratios["COMP_ONLY"]:
        raise ValueAxisConfigError(
            f"category_ratios: H2H({ratios['H2H']}) != COMP_ONLY({ratios['COMP_ONLY']}) — 동률이어야 한다"
        )
    if ratios["NEUTRAL"] <= ratios["H2H"]:
        raise ValueAxisConfigError(
            f"category_ratios: NEUTRAL({ratios['NEUTRAL']})은 H2H/COMP_ONLY({ratios['H2H']})보다 커야 한다"
        )
    if ratios["BRAND_ONLY"] >= ratios["H2H"]:
        raise ValueAxisConfigError(
            f"category_ratios: BRAND_ONLY({ratios['BRAND_ONLY']})는 H2H/COMP_ONLY({ratios['H2H']})보다 작아야 한다"
        )
    return {
        "total": read_int("total_prompts", DEFAULT_TOTAL_PROMPTS, 10),
        "ratios": ratios,
    }


def _spread_by_priority(budget: int, n_buckets: int) -> List[int]:
    """예산을 n개 버킷에 균등 배분하고 나머지는 앞(우선순위 상위)부터 1개씩."""
    if n_buckets <= 0 or budget <= 0:
        return [0] * max(0, n_buckets)
    base, rem = divmod(budget, n_buckets)
    return [base + (1 if i < rem else 0) for i in range(n_buckets)]


def build_axis_cell_plan(
    axes: List[Dict[str, Any]],
    competitor_names: List[str],
    settings: Dict[str, Any],
) -> Dict[str, Any]:
    """카테고리 고정 비율 예산을 셀 목록으로 편성한다.

      기본 비율(총량 100 기준): NEUTRAL 45 / H2H 20 / COMP_ONLY 20 / BRAND_ONLY 15.
      원칙(2026-09-02 합의): 중립 최다 · 직접비교=경쟁단독 동률 · 자사 최소.
      경쟁사·축이 몇 개든 카테고리 예산이 먼저 확정된다 — 경쟁사가 많다고
      중립이 잔여로 쪼그라드는 구조를 폐기했다.

      배분: NEUTRAL/BRAND_ONLY 예산은 축에 균등 + 나머지는 weight 우선순위
      상위 축부터 1개씩. H2H/COMP_ONLY 예산은 (우선순위 축 × 경쟁사) 쌍에
      균등 + 나머지는 상위 쌍부터. 경쟁사가 없으면 그 예산은 NEUTRAL 로 흡수.

    반환: {"cells": [...], "summary": {...}}  cell = {category_code, axis_id,
    competitor, count, kb_exposure}. kb_exposure 는 보편 축이면 "none"(브랜드
    지식 미노출), 브랜드 축이면 "brand".
    """
    if not axes:
        raise ValueAxisConfigError("value axes are empty")
    matrix = _matrix_settings(settings)
    total = matrix["total"]
    ratios = matrix["ratios"]
    n_axes = len(axes)
    n_comp = len(competitor_names)

    # 카테고리 예산: H2H/COMP_ONLY/BRAND_ONLY 는 내림(floor)으로 잡고 NEUTRAL 이
    # 반올림 잔여를 흡수한다 — 어떤 총량에서도 중립 최다 지위가 유지된다.
    scale = sum(ratios.values())
    h2h_budget = total * ratios["H2H"] // scale
    comp_only_budget = h2h_budget  # 계약: H2H == COMP_ONLY
    brand_only_budget = total * ratios["BRAND_ONLY"] // scale
    if n_comp == 0:
        h2h_budget = comp_only_budget = 0
    neutral_budget = total - h2h_budget - comp_only_budget - brand_only_budget
    if neutral_budget < n_axes:
        raise ValueAxisConfigError(
            f"NEUTRAL 예산({neutral_budget})이 축 수({n_axes})보다 작다 — "
            "total_prompts 를 키우거나 축을 줄여라"
        )

    # 축 우선순위: weight 내림차순 → 브랜드 축 우선 → 정의 순.
    priority = sorted(
        range(n_axes),
        key=lambda i: (-int(axes[i].get("weight", 2)), axes[i].get("kind") != "brand", i),
    )

    neutral_by_axis = [0] * n_axes
    for rank, cnt in enumerate(_spread_by_priority(neutral_budget, n_axes)):
        neutral_by_axis[priority[rank]] = cnt
    brand_only_by_axis = [0] * n_axes
    for rank, cnt in enumerate(_spread_by_priority(brand_only_budget, n_axes)):
        brand_only_by_axis[priority[rank]] = cnt

    # (축 × 경쟁사) 쌍 — 상위 축부터, 축 안에서는 경쟁사 정의 순.
    pairs = [(i, comp) for i in priority for comp in competitor_names]
    h2h_by_pair: Dict[Any, int] = {}
    comp_only_by_pair: Dict[Any, int] = {}
    if pairs:
        for pair, cnt in zip(pairs, _spread_by_priority(h2h_budget, len(pairs))):
            h2h_by_pair[pair] = cnt
        for pair, cnt in zip(pairs, _spread_by_priority(comp_only_budget, len(pairs))):
            comp_only_by_pair[pair] = cnt

    cells: List[Dict[str, Any]] = []
    for i, axis in enumerate(axes):
        exposure = "brand" if axis.get("kind") == "brand" else "none"
        if neutral_by_axis[i] > 0:
            cells.append({
                "category_code": "NEUTRAL",
                "axis_id": axis["id"],
                "competitor": "",
                "count": neutral_by_axis[i],
                "kb_exposure": exposure,
            })
        if brand_only_by_axis[i] > 0:
            cells.append({
                "category_code": "BRAND_ONLY",
                "axis_id": axis["id"],
                "competitor": "",
                "count": brand_only_by_axis[i],
                # 자사 지명 질문은 자사를 이미 아는 화자라 KB 노출이 편향이 아니다
                "kb_exposure": "brand",
            })
        for comp in competitor_names:
            h2h_count = h2h_by_pair.get((i, comp), 0)
            if h2h_count > 0:
                cells.append({
                    "category_code": "H2H",
                    "axis_id": axis["id"],
                    "competitor": comp,
                    "count": h2h_count,
                    "kb_exposure": exposure,
                })
            comp_only_count = comp_only_by_pair.get((i, comp), 0)
            if comp_only_count > 0:
                cells.append({
                    "category_code": "COMP_ONLY",
                    "axis_id": axis["id"],
                    "competitor": comp,
                    "count": comp_only_count,
                    "kb_exposure": exposure,
                })

    by_category: Dict[str, int] = {}
    for cell in cells:
        by_category[cell["category_code"]] = by_category.get(cell["category_code"], 0) + cell["count"]
    return {
        "cells": cells,
        "summary": {
            "total": sum(cell["count"] for cell in cells),
            "configured_total": total,
            "ratios": dict(ratios),
            "category_budgets": {
                "NEUTRAL": neutral_budget,
                "H2H": h2h_budget,
                "COMP_ONLY": comp_only_budget,
                "BRAND_ONLY": brand_only_budget,
            },
            "by_category": by_category,
            "axis_ids": [axis["id"] for axis in axes],
        },
    }
