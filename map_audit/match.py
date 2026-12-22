"""지도 검색 후보 중 '우리 병원' 고르기.

전화·상세 주소로는 고르지 않는다(그러면 틀린 전화·주소가 올라간 곳을 못 잡는다). 규칙:
1. 정규화한 상호(공백·괄호·지점 표기 제거)가 병원 이름·별칭과 같거나 서로 포함 관계이고,
2. 후보 주소의 시군구가 기준 주소의 시군구와 같다.
후보가 여럿이면 상호가 정확히 같은 것만 남기고, 그래도 여럿이면 기준에 지점명이 있을 때 지점명이 같은 것만 남긴다.
그래도 여럿이면 고르지 않고 ambiguous, 하나도 없으면 not_found.
"""
from __future__ import annotations

from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

from fact_watch import normalize as nz

MIN_NAME_LEN = 2


def _base(name: Any) -> Tuple[str, Optional[str]]:
    base, branch = nz.split_place_name(name)
    return base.lower(), nz.normalize_branch(branch)


def our_bases(reference: Mapping[str, Any]) -> List[str]:
    out: List[str] = []
    for name in reference.get("names") or []:
        base, _ = _base(name)
        if len(base) >= MIN_NAME_LEN and base not in out:
            out.append(base)
    return out


def reference_sigungu(reference: Mapping[str, Any]) -> Optional[str]:
    entry = (reference.get("fields") or {}).get("address") or {}
    if entry.get("state") != "ok" or not isinstance(entry.get("value"), Mapping):
        return None
    return entry["value"].get("sigungu") or None


def reference_region(reference: Mapping[str, Any]) -> Optional[str]:
    """검색어에 붙일 지역('서울 강남구'). 기준 주소에 시군구가 없으면 None."""
    entry = (reference.get("fields") or {}).get("address") or {}
    value = entry.get("value") if entry.get("state") == "ok" else None
    if not isinstance(value, Mapping) or not value.get("sigungu"):
        return None
    return " ".join(str(p) for p in (value.get("sido"), value.get("sigungu")) if p)


def _place_sigungu(place: Mapping[str, Any]) -> Optional[str]:
    for key in ("road_address", "address"):
        parsed = nz.parse_address(place.get(key) or "")
        if parsed and parsed.get("sigungu"):
            return parsed["sigungu"]
    return None


def _name_relation(place_name: Any, bases: Sequence[str]) -> Optional[str]:
    """'exact' | 'contains' | None"""
    base, _ = _base(place_name)
    if len(base) < MIN_NAME_LEN:
        return None
    if base in bases:
        return "exact"
    if any(b in base or base in b for b in bases):
        return "contains"
    return None


def pick(candidates: Sequence[Mapping[str, Any]], reference: Mapping[str, Any]
         ) -> Tuple[str, Optional[Dict[str, Any]], List[Dict[str, Any]]]:
    """(state, 고른 후보 또는 None, 조건을 통과한 후보들). state = ok | not_found | ambiguous."""
    bases = our_bases(reference)
    ref_gu = reference_sigungu(reference)
    passed: List[Tuple[str, Dict[str, Any]]] = []
    for cand in candidates:
        relation = _name_relation(cand.get("place_name"), bases)
        if relation is None:
            continue
        if nz.sigungu_compatible(_place_sigungu(cand), ref_gu) is not True:
            continue
        passed.append((relation, dict(cand)))
    if not passed:
        return "not_found", None, []
    pool = [c for r, c in passed if r == "exact"] or [c for _, c in passed]
    if len(pool) > 1:
        ours = nz.normalize_branch(reference.get("branch"))
        if ours:
            same = [c for c in pool if _base(c.get("place_name"))[1] == ours]
            if same:
                pool = same
    if len(pool) == 1:
        return "ok", pool[0], [c for _, c in passed]
    return "ambiguous", None, [c for _, c in passed]
