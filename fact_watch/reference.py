"""병원 확인 정보(기준) — 원자료 고르기, 구조화, 해시. I/O 없음.

읽는 순서(앞이 이긴다, 항목 단위):
  1. brand_onboarding.operator_facts  {key: [문자열, …]}
  2. brand_onboarding.customer_answers.items  (resolution confirmed/corrected/answered)
  3. brand_onboarding.research.items  (status confirmed 만)

2·3 의 결합 규칙은 대시보드 resolveFinalItems(dashboard/lib/onboarding/generate.ts)와 같다:
조사 confirmed 값이 바탕, 고객 confirmed 는 조사값 유지, corrected/answered 는 고객 값,
corrected 인데 값이 비면 조사값을 부정한 것(없음).
"""
from __future__ import annotations

import json
from typing import Any, Dict, List, Mapping, Optional, Tuple

from fact_watch import normalize as nz
from fact_watch.contracts import REFERENCE_VERSION, canonical_json, sha256_hex

# 원자료 key 목록. hours 는 hours·closed_days 두 항목이 함께 쓴다.
RAW_KEYS = ("address", "phone", "hours", "staff", "products", "specialty", "prices", "aliases")
OPERATOR_ONLY_KEYS = ("prices", "branch")


def _as_obj(value: Any) -> Any:
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            return None
    return value


def _lines(value: Any) -> List[str]:
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, (list, tuple)):
        return []
    return [str(v).strip() for v in value if isinstance(v, (str, int, float)) and str(v).strip()]


def _research_and_customer(onboarding_row: Mapping[str, Any]) -> Dict[str, Tuple[str, List[str]]]:
    """resolveFinalItems 와 같은 규칙. key → (source, raw)."""
    out: Dict[str, Tuple[str, List[str]]] = {}
    research = _as_obj(onboarding_row.get("research")) or {}
    answers = _as_obj(onboarding_row.get("customer_answers")) or {}
    for item in (research.get("items") if isinstance(research, Mapping) else None) or []:
        if not isinstance(item, Mapping):
            continue
        key = str(item.get("key") or "")
        value = _lines(item.get("value"))
        if key and item.get("status") == "confirmed" and value:
            out[key] = ("research", value)
    for answer in (answers.get("items") if isinstance(answers, Mapping) else None) or []:
        if not isinstance(answer, Mapping):
            continue
        key = str(answer.get("key") or "")
        resolution = answer.get("resolution")
        if not key or resolution not in ("confirmed", "corrected", "answered"):
            continue
        value = _lines(answer.get("value"))
        if resolution == "confirmed":
            if key in out:
                out[key] = ("customer", out[key][1])  # 고객이 조사값을 맞다고 확인
            continue
        if value:
            out[key] = ("customer", value)
        elif resolution == "corrected":
            out.pop(key, None)
    return out


def _names(onboarding_row: Mapping[str, Any], brand_config: Optional[Mapping[str, Any]],
           alias_lines: List[str]) -> List[str]:
    cands: List[str] = [str(onboarding_row.get("display_name") or "")]
    cfg = brand_config or {}
    cands.append(str(cfg.get("brand_name") or ""))
    for key in ("brand_keywords", "aliases", "name_variants"):
        cands.extend(_lines(cfg.get(key)))
    cands.extend(alias_lines)
    out: List[str] = []
    seen = set()
    for name in cands:
        name = nz.nfkc(name).strip()
        key = nz.compact(name)
        if len(key) < 2 or key in seen:
            continue
        seen.add(key)
        out.append(name)
    return sorted(out)


def resolve_raw_facts(onboarding_row: Mapping[str, Any], brand_config: Optional[Mapping[str, Any]] = None
                      ) -> Dict[str, Any]:
    """항목별 원자료와 출처를 고른다.

    반환: {"names": [...], "branch": str|None,
           "facts": {raw_key: {"source": "operator|customer|research", "raw": [str, …]}}}
    """
    row = onboarding_row or {}
    merged = _research_and_customer(row)
    operator = _as_obj(row.get("operator_facts")) or {}
    if not isinstance(operator, Mapping):
        operator = {}
    facts: Dict[str, Dict[str, Any]] = {}
    for key in RAW_KEYS:
        op = _lines(operator.get(key))
        if op:
            facts[key] = {"source": "operator", "raw": op}
        elif key not in OPERATOR_ONLY_KEYS and key in merged:
            source, raw = merged[key]
            facts[key] = {"source": source, "raw": list(raw)}
    branch_lines = _lines(operator.get("branch"))
    alias_lines = (facts.get("aliases") or {}).get("raw") or []
    return {
        "names": _names(row, brand_config, list(alias_lines)),
        "branch": nz.nfkc(branch_lines[0]).strip() if branch_lines else None,
        "facts": facts,
    }


def _entry(state: str, source: Optional[str], raw: List[str], value: Any) -> Dict[str, Any]:
    if state != "ok":
        value = None
    return {"state": state, "source": source if raw else None, "raw": list(raw), "value": value}


def _address(raw: List[str]) -> Tuple[str, Any]:
    parsed = [a for a in (nz.parse_address(line) for line in raw) if a]
    if not parsed:
        return "unparsed", None
    full = [a for a in parsed if a["road"] or a["jibun"]]
    if full:
        keys = {(a["road"], a["building_no"], a["jibun"]) for a in full}
        roads = {(a["road"], a["building_no"]) for a in full if a["road"]}
        if len(roads) > 1 or (not roads and len(keys) > 1):
            return "unparsed", None  # 주소가 둘(이전 전후·여러 지점?) — 어느 쪽인지 모른다
        best = dict(next(a for a in full if a["road"]) if roads else full[0])
        # 다른 줄에만 있는 시군구·층·동을 보탠다(같은 주소의 보충 설명일 때만).
        for other in parsed:
            for key in ("sido", "sigungu", "floor", "unit", "dong"):
                if best.get(key) is None and other.get(key) is not None:
                    if key == "sigungu" and other is not best and nz.sigungu_compatible(best.get("sigungu"), other[key]) is False:
                        continue
                    best[key] = other[key]
        return "ok", best
    sigungus = {a["sigungu"] for a in parsed if a["sigungu"]}
    if len(sigungus) != 1:
        return "unparsed", None
    return "ok", dict(parsed[0])


def _staff(raw: List[str]) -> Tuple[str, Any]:
    staff = nz.parse_staff(raw)
    if not staff:
        return "unparsed", None
    return "ok", sorted(staff, key=lambda s: (s["name"], s["title"] or ""))


def _prices(raw: List[str]) -> Tuple[str, Any]:
    entries: List[Dict[str, Any]] = []
    for line in raw:
        entries.extend(nz.parse_price(line))
    if not entries:
        return "unparsed", None
    uniq = {canonical_json(e): e for e in entries}
    return "ok", [uniq[k] for k in sorted(uniq)]


def build_reference(raw_facts: Mapping[str, Any]) -> Dict[str, Any]:
    """원자료 → 구조화된 기준(reference_snapshot). 항목별 state ok|missing|unparsed."""
    facts: Mapping[str, Any] = raw_facts.get("facts") or {}

    def raw_of(key: str) -> Tuple[Optional[str], List[str]]:
        entry = facts.get(key) or {}
        return entry.get("source"), _lines(entry.get("raw"))

    fields: Dict[str, Dict[str, Any]] = {}

    src, raw = raw_of("phone")
    if not raw:
        fields["phone"] = _entry("missing", None, [], None)
    else:
        phones: List[str] = []
        for line in raw:
            phones.extend(p for p in nz.extract_phones(line) if p not in phones)
        fields["phone"] = _entry("ok" if phones else "unparsed", src, raw, sorted(phones))

    src, raw = raw_of("address")
    if not raw:
        fields["address"] = _entry("missing", None, [], None)
    else:
        state, value = _address(raw)
        fields["address"] = _entry(state, src, raw, value)

    src, raw = raw_of("hours")
    state, hours = nz.parse_hours(raw, default_days=nz.WEEKDAYS)
    fields["hours"] = _entry(state, src, raw, hours)
    fields["closed_days"] = _entry(state, src, raw, nz.closed_days_from_hours(hours) if state == "ok" else None)

    src, raw = raw_of("staff")
    if not raw:
        fields["staff"] = _entry("missing", None, [], None)
    else:
        state, value = _staff(raw)
        fields["staff"] = _entry(state, src, raw, value)

    p_src, p_raw = raw_of("products")
    s_src, s_raw = raw_of("specialty")
    services_raw = p_raw + [line for line in s_raw if line not in p_raw]
    if not services_raw:
        fields["services"] = _entry("missing", None, [], None)
    else:
        fields["services"] = _entry("ok", p_src or s_src, services_raw, sorted(set(services_raw)))

    src, raw = raw_of("prices")
    if not raw:
        fields["price"] = _entry("missing", None, [], None)
    else:
        state, value = _prices(raw)
        fields["price"] = _entry(state, src, raw, value)

    # 온보딩된 병원은 운영 중이다(계약: 기준은 '운영 중').
    fields["status"] = {"state": "ok", "source": "onboarding", "raw": [], "value": "open"}

    return {
        "version": REFERENCE_VERSION,
        "names": sorted(_lines(raw_facts.get("names"))),
        "branch": raw_facts.get("branch") or None,
        "fields": fields,
    }


def _hash_view(reference: Mapping[str, Any]) -> Dict[str, Any]:
    fields = reference.get("fields") or {}
    return {
        "version": reference.get("version"),
        "names": sorted(nz.compact(n) for n in reference.get("names") or []),
        "branch": nz.compact(reference.get("branch")) or None,
        "fields": {k: {"state": v.get("state"), "value": v.get("value")} for k, v in sorted(fields.items())},
    }


def reference_hash(reference: Mapping[str, Any]) -> str:
    """구조화된 기준의 sha256. 원문 표기(raw)·출처(source)는 넣지 않는다 — 뜻이 같으면 해시가 같다."""
    return sha256_hex(canonical_json(_hash_view(reference)))


def reference_from_onboarding(onboarding_row: Mapping[str, Any], brand_config: Optional[Mapping[str, Any]] = None
                              ) -> Dict[str, Any]:
    """resolve_raw_facts → build_reference 한 번에."""
    return build_reference(resolve_raw_facts(onboarding_row, brand_config))


def fields_ok(reference: Mapping[str, Any]) -> List[str]:
    """state ok 인 항목 이름(운영자 화면·실행기 '확인 못 함' 구분용)."""
    return [k for k, v in (reference.get("fields") or {}).items() if (v or {}).get("state") == "ok"]
