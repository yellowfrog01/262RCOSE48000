"""대조기 — 구조화된 기준과 주장을 비교해 finding 을 만든다. 맞고 틀림은 여기(코드)가 정한다.

- 탈락한 주장(discard_reason 있음)은 건너뛴다.
- 같은 항목 + 같은 정규화 값은 한 finding 으로 묶는다(claims·sources 누적).
- 지점 규칙: 기준에 branch 가 있고, 묶인 주장 전부가 branch_mismatch 면 1·2단계를 3단계로 내린다.
- 지도 주장(origin.kind == "map")도 같은 함수로 처리한다(코드 검증 없이, name 항목 포함).

애매하면 needs_check 나 no_reference 로 떨어진다. wrong 은 확실히 읽힌 값끼리 어긋날 때만.
"""
from __future__ import annotations

import re
from typing import Any, Dict, Iterable, List, Mapping, Optional, Tuple

from fact_watch import normalize as nz
from fact_watch.contracts import (
    COMPARATOR_VERSION,
    FIELDS,
    KINDS,
    SEVERITY,
    canonical_json,
    finding_key,
    verdict_of,
)

_Result = Dict[str, Any]


def _result(verdict: str, kind: Optional[str] = None, claimed: str = "", reference: str = "",
            summary: str = "", note: Optional[str] = None) -> _Result:
    return {"verdict": verdict, "kind": kind, "claimed": claimed, "reference": reference,
            "summary": summary, "note": note}


def _no_ref(note: str, claimed: str = "") -> _Result:
    text = {
        "reference_missing": "병원 정보에 이 항목이 없어 비교하지 않았습니다.",
        "reference_unparsed": "병원 정보의 이 항목을 읽지 못해 비교하지 않았습니다.",
        "claim_unparsed": "AI 답변의 값을 읽지 못해 비교하지 않았습니다.",
        "not_comparable": "병원 정보와 비교할 수 있는 내용이 아닙니다.",
    }[note]
    return _result("no_reference", claimed=claimed, summary=text, note=note)


def _issue(kind: str, claimed: str, reference: str, summary: str) -> _Result:
    return _result(verdict_of(kind), kind, claimed, reference, summary)


def _ref_entry(reference: Mapping[str, Any], field: str) -> Tuple[Optional[str], Any]:
    entry = (reference.get("fields") or {}).get(field) or {}
    state = entry.get("state") or "missing"
    return state, entry.get("value")


def _ref_gate(reference: Mapping[str, Any], field: str) -> Optional[_Result]:
    state, _ = _ref_entry(reference, field)
    if state == "ok":
        return None
    return _no_ref("reference_unparsed" if state == "unparsed" else "reference_missing")


# ── 표시 ─────────────────────────────────────────────────────────────

def format_phone(digits: str) -> str:
    if re.fullmatch(r"1[5-8]\d{6}", digits):
        return f"{digits[:4]}-{digits[4:]}"
    if digits.startswith("02"):
        mid = digits[2:-4]
        return f"02-{mid}-{digits[-4:]}"
    return f"{digits[:3]}-{digits[3:-4]}-{digits[-4:]}"


def format_address(a: Mapping[str, Any]) -> str:
    parts = [a.get("sido"), a.get("sigungu")]
    if a.get("road"):
        parts += [a.get("road"), a.get("building_no")]
    elif a.get("dong"):
        parts += [a.get("dong"), a.get("jibun")]
    if a.get("floor"):
        f = str(a["floor"])
        parts.append(f"지하 {f[1:]}층" if f.startswith("B") else f"{f}층")
    if a.get("unit"):
        parts.append(f"{a['unit']}호")
    return " ".join(str(p) for p in parts if p)


def _days_label(days: List[str]) -> str:
    if list(days) == list(nz.WEEKDAYS):
        return "평일"
    if list(days) == ["sat", "sun"]:
        return "주말"
    return "·".join(nz.DAY_LABELS[d] for d in days)


def _group_days(items: List[Tuple[str, str]]) -> str:
    """[(day, 설명)] → '평일 11:00 시작, 토 10:00 시작'. 같은 설명의 요일을 묶는다."""
    order: List[str] = []
    by: Dict[str, List[str]] = {}
    for day, desc in items:
        if desc not in by:
            by[desc] = []
            order.append(desc)
        by[desc].append(day)
    return ", ".join(f"{_days_label(by[d])} {d}".strip() for d in order)


# ── 항목별 값 ────────────────────────────────────────────────────────

_NEGATION = re.compile(r"안\s*(?:함|합니다|해요|한다)|하지\s*않|없(?:음|습니다|어요|다)|불가|취급하지|제공하지|진료하지\s*않")


def claim_value(field: str, raw_value: Any, value: Any = None, quote: Any = None) -> Any:
    """주장의 정규화 값. 원문(raw_value)을 코드가 다시 읽는 것이 우선이고, 못 읽으면 추출기가 준 value 를 쓴다.
    끝내 못 읽으면 None."""
    raw = str(raw_value or "")
    if field == "phone":
        return nz.normalize_phone(raw) or (nz.normalize_phone(value) if isinstance(value, str) else None)
    if field == "address":
        parsed = nz.parse_address(raw)
        if parsed:
            return parsed
        return nz.parse_address(value) if isinstance(value, str) else None
    if field == "hours":
        if quote and _non_hours_time(str(quote), raw):
            return None  # 예약·접수·상담·점심·주차 시각 — 진료시간 주장이 아니다
        state, parsed = nz.parse_hours([raw], default_days=None)
        if state != "ok" and quote:
            directed = _with_quote_direction(raw, str(quote))
            if directed:
                state, parsed = nz.parse_hours([directed], default_days=None)
        if state == "ok":
            return {k: v for k, v in parsed.items() if k != "lunch"} or None
        if _TIMES_RE.search(nz.nfkc(raw)):
            return None  # 원문에 시각이 있는데 읽지 못했다 — 추출기 value 로 방향을 정하지 않는다
        return _valid_hours(value)
    if field == "closed_days":
        if quote and _TIMES_RE.search(nz.nfkc(raw)) and _non_hours_time(str(quote), raw):
            return None
        state, parsed = nz.parse_hours([raw], default_days=None)
        if state == "ok":
            status = {d: ("closed" if parsed[d] is None else "open") for d in nz.DAY_KEYS if d in parsed}
            return status or None
        days = nz.parse_day_list(raw)
        if not days and isinstance(value, list) and value and all(d in nz.DAY_KEYS for d in value):
            days = [d for d in nz.DAY_KEYS if d in value]
        return {d: "closed" for d in days} if days else None
    if field == "staff":
        if isinstance(value, Mapping) and value.get("name"):
            name = nz.normalize_person_name(value.get("name"))
            if re.fullmatch(r"[가-힣]{2,4}", name):
                return {"name": name, "title": nz.normalize_title(value.get("title"))}
        parsed_staff = nz.parse_staff([raw])
        return dict(parsed_staff[0]) if len(parsed_staff) == 1 else None
    if field == "services":
        if isinstance(value, Mapping) and value.get("service"):
            service = nz.normalize_service(value.get("service"))
            offered = value.get("offered")
            if not isinstance(offered, bool):
                offered = not bool(_NEGATION.search(raw))
            return {"service": service, "offered": offered} if len(service) >= 2 else None
        if isinstance(value, str) and value.strip():
            service = nz.normalize_service(value)
            return {"service": service, "offered": not bool(_NEGATION.search(raw))} if len(service) >= 2 else None
        return None
    if field == "price":
        parsed_prices = nz.parse_price(raw)
        if len(parsed_prices) == 1:
            return parsed_prices[0]
        if isinstance(value, Mapping) and value.get("item") and isinstance(value.get("min"), int):
            hi = value.get("max") if isinstance(value.get("max"), int) else value["min"]
            return {"item": nz.normalize_item_name(value["item"]), "qty": value.get("qty"),
                    "min": value["min"], "max": hi}
        return None
    if field == "status":
        # 가장 무거운 판정이라 추출기 value 를 믿지 않는다. 원문에 상태 표현이 있어야 하고, 부정이면 open.
        detected = nz.detect_status(raw)
        if detected is None and quote:
            # raw 가 낱말뿐('이전')이면 인용문 문장에서 동사꼴을 찾는다.
            found = [nz.detect_status(sent) for sent in re.split(r"(?<=[.!?。])\s+|\n+", nz.nfkc(quote))]
            found = [f for f in found if f]
            detected = "open" if "open" in found else (found[0] if found else None)
        if detected:
            return detected
        return "open" if value == "open" else None
    if field == "name":
        base, branch = nz.split_place_name(raw)
        return {"base": base, "branch": nz.normalize_branch(branch)} if base else None
    return None


# ── 진료시간 주장의 시각 방향·종류(인용문으로 판단) ────────────────────────

_TIMES_RE = nz._TIME_RE  # noqa: SLF001 - 같은 패키지
_CLAUSE_SPLIT = re.compile(r"[.,/|;\n!?。]")
_OPEN_WORDS = re.compile(r"엽니다|열어|열고|열립|열며|문\s*을?\s*열|오픈|시작|부터|개원|open", re.IGNORECASE)
_CLOSE_WORDS = re.compile(r"닫|마감|종료|까지|끝|마칩|마치|마쳐|클로즈|close", re.IGNORECASE)
_DAY_RANGE_WORDS = re.compile(r"(?:[월화수목금토일](?:요일)?|평일|주말)\s*(?:부터|까지|에서)")
_NON_HOURS_WORDS = re.compile(r"예약|접수|상담|전화|점심|휴게|브레이크|주차|문의")
_HOURS_WORDS = re.compile(r"진료|운영|영업|오픈|문\s*을?\s*(?:열|닫)|open", re.IGNORECASE)


def _clock_key(m: "re.Match[str]") -> Optional[Tuple[int, int]]:
    t = nz._read_time(m)  # noqa: SLF001
    return (t.hour % 12, t.minute) if t is not None else None


def _raw_clocks(raw: str) -> List[Tuple[int, int]]:
    return [k for k in (_clock_key(m) for m in _TIMES_RE.finditer(nz.nfkc(raw))) if k is not None]


def _time_segments(quote: str, raw: str) -> List[str]:
    """인용문에서 raw 의 시각과 같은 시각마다, 그 시각이 속한 마디(문장부호로 자름)에서 앞뒤 다른 시각까지의 글."""
    wanted = set(_raw_clocks(raw))
    out: List[str] = []
    for clause in _CLAUSE_SPLIT.split(nz.nfkc(quote)):
        times = list(_TIMES_RE.finditer(clause))
        for idx, m in enumerate(times):
            if _clock_key(m) not in wanted:
                continue
            start = times[idx - 1].end() if idx > 0 else 0
            end = times[idx + 1].start() if idx + 1 < len(times) else len(clause)
            out.append(clause[start:end])
    return out


def _non_hours_time(quote: str, raw: str) -> bool:
    """raw 의 시각이 인용문에서 예약·접수·상담·전화·점심·주차 같은 말에 붙어 있고 진료·운영 말은 없으면 True."""
    if not _raw_clocks(raw):
        return False
    wanted = set(_raw_clocks(raw))
    for clause in _CLAUSE_SPLIT.split(nz.nfkc(quote)):
        if not any(_clock_key(m) in wanted for m in _TIMES_RE.finditer(clause)):
            continue
        if _NON_HOURS_WORDS.search(clause) and not _HOURS_WORDS.search(clause):
            return True
    return False


def _with_quote_direction(raw: str, quote: str) -> Optional[str]:
    """raw 에 시각이 하나뿐이고 방향(부터·까지·~)이 없으면, 인용문에서 그 시각 주변의 방향 낱말로 정해
    raw 에 '부터'·'까지'를 붙인 문자열을 돌려준다. 방향 낱말이 없거나 양쪽 다 있으면 None(추측하지 않는다)."""
    s = nz.nfkc(raw)
    times = list(_TIMES_RE.finditer(s))
    if len(times) != 1 or re.search(r"[~\-]|부터|까지|에서", s):
        return None
    directions = set()
    for seg in _time_segments(quote, raw):
        seg = _DAY_RANGE_WORDS.sub(" ", seg)
        if _OPEN_WORDS.search(seg):
            directions.add("부터")
        if _CLOSE_WORDS.search(seg):
            directions.add("까지")
    if len(directions) != 1:
        return None
    m = times[0]
    return s[: m.end()] + directions.pop() + s[m.end():]


def _valid_hours(value: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(value, Mapping) or not value:
        return None
    out: Dict[str, Any] = {}
    for day, v in value.items():
        if day not in nz.DAY_KEYS:
            if day == "lunch":
                continue
            return None
        if v is None:
            out[day] = None
            continue
        if not isinstance(v, Mapping):
            return None
        o, c = v.get("open"), v.get("close")
        for t in (o, c):
            if t is not None and nz.time_to_minutes(t) is None:
                return None
        out[day] = {"open": o, "close": c}
    return out or None


# ── 항목별 대조 ──────────────────────────────────────────────────────

def _cmp_phone(reference: Mapping[str, Any], value: str) -> _Result:
    _, phones = _ref_entry(reference, "phone")
    shown = format_phone(value)
    ref_text = ", ".join(format_phone(p) for p in phones)
    if value in phones:
        return _result("match", claimed=shown, reference=ref_text, summary="병원 정보의 번호와 같습니다.")
    if nz.is_virtual_phone(value):
        return _issue("partial", shown, ref_text,
                      f"AI·지도가 안내한 번호({shown})는 안심번호(050x)로 보여 병원 번호와 직접 비교할 수 없습니다. 확인이 필요합니다.")
    return _issue("phone_wrong", shown, ref_text,
                  f"AI가 안내한 전화번호({shown})가 병원 정보의 번호({ref_text})와 다릅니다.")


def _cmp_address(reference: Mapping[str, Any], c: Mapping[str, Any]) -> _Result:
    _, r = _ref_entry(reference, "address")
    claimed, ref_text = format_address(c), format_address(r)
    wrong = lambda why: _issue("address_wrong", claimed, ref_text,  # noqa: E731
                               f"AI가 안내한 주소의 {why}이(가) 병원 정보와 다릅니다.")
    partial = lambda why: _issue("partial", claimed, ref_text, why)  # noqa: E731
    if c.get("sido") and r.get("sido") and c["sido"] != r["sido"]:
        return wrong("시·도")
    if nz.sigungu_compatible(c.get("sigungu"), r.get("sigungu")) is False:
        return wrong("시·군·구")
    compared = bool(c.get("sigungu") and r.get("sigungu"))
    if c.get("road"):
        if not r.get("road"):
            return partial("병원 정보에 도로명 주소가 없어 일부만 비교했습니다. 확인이 필요합니다.")
        if nz.compact(c["road"]) != nz.compact(r["road"]):
            return wrong("도로명")
        compared = True
        cb, rb = c.get("building_no"), r.get("building_no")
        if cb and rb and cb != rb:
            if cb.split("-")[0] != rb.split("-")[0] or ("-" in cb and "-" in rb):
                return wrong("건물번호")
            return partial("건물 부번호가 한쪽에만 있어 확인이 필요합니다.")
    elif c.get("jibun") or (c.get("dong") and not c.get("sigungu")):
        # 지번 주소는 시군구·동까지만 비교하고 나머지는 확인 필요.
        if c.get("dong") and r.get("dong") and c["dong"] != r["dong"]:
            return partial("AI가 말한 동 이름이 병원 정보와 다릅니다(법정동·행정동 차이일 수 있습니다). 확인이 필요합니다.")
        if c.get("jibun") and r.get("jibun") and c.get("dong") == r.get("dong"):
            if c["jibun"] == r["jibun"]:
                return _result("match", claimed=claimed, reference=ref_text, summary="병원 정보의 주소와 같습니다.")
            return wrong("지번")
        return partial("지번 주소라 시·군·구와 동까지만 비교했습니다. 확인이 필요합니다.")
    if c.get("floor") and r.get("floor") and c["floor"] != r["floor"]:
        return _issue("floor_unit_diff", claimed, ref_text, "층이 병원 정보와 다릅니다. 확인이 필요합니다.")
    if c.get("unit") and r.get("unit") and c["unit"] != r["unit"]:
        return _issue("floor_unit_diff", claimed, ref_text, "호수가 병원 정보와 다릅니다. 확인이 필요합니다.")
    if not compared:
        return _no_ref("not_comparable", claimed)
    return _result("match", claimed=claimed, reference=ref_text, summary="병원 정보의 주소와 같습니다.")


def claim_day_groups(field: str, raw_value: Any) -> Dict[str, Tuple[str, ...]]:
    """주장 원문에서 요일마다 그 요일을 가리킨 묶음('평일' → 월~금). 원문을 못 읽으면 {}(요일마다 단정으로 본다)."""
    raw = str(raw_value or "")
    state, _, groups = nz.parse_hours_detail([raw], default_days=None)
    if state == "ok":
        return groups
    if field == "closed_days":
        return nz.parse_day_list_detail(raw)
    return {}


def _hours_issues(claim_days: Mapping[str, Any], ref: Mapping[str, Any], *, status_only: bool = False,
                  groups: Optional[Mapping[str, Tuple[str, ...]]] = None
                  ) -> Tuple[int, List[Tuple[str, str, str, str]]]:
    """(비교한 요일 수, [(kind, day, 주장 설명, 기준 설명)]).

    '평일 10~19' 처럼 묶어 말한 주장은, 묶음 안에 기준과 맞는 요일이 있으면 어긋나는 요일(예: 목요일 휴진)을
    틀림이 아니라 partial(확인 필요)로 둔다. 병원 정보 자체도 '평일 10~19, 목 휴진' 처럼 묶어 쓰기 때문이다.
    """
    groups = groups or {}
    compared = 0
    issues: List[Tuple[str, str, str, str]] = []

    def is_closed(v: Any) -> bool:
        return v is None or v == "closed"

    def agreement(day: str, claimed_closed: bool) -> Tuple[int, int]:
        """(묶음 안에서 기준과 맞는 요일 수, 비교 가능한 요일 수)."""
        agree = total = 0
        for other in groups.get(day, (day,)):
            if other in ref and other in claim_days:
                total += 1
                agree += is_closed(ref[other]) == claimed_closed
        return agree, total

    def time_exception(day: str, attr: str, kind: str) -> Optional[str]:
        """시각 차이에도 같은 과반 규칙: 묶음 안에서 그 시각이 맞는 요일이 과반이면 이 요일은 비교하지 않는다."""
        if len(groups.get(day, (day,))) <= 1:
            return kind
        agree = total = 0
        for other in groups.get(day, (day,)):
            c2, r2 = claim_days.get(other), ref.get(other)
            if other not in claim_days or other not in ref or is_closed(c2) or is_closed(r2):
                continue
            cm, rm = nz.time_to_minutes(c2.get(attr)), nz.time_to_minutes(r2.get(attr))
            if cm is None or rm is None:
                continue
            total += 1
            agree += abs(cm - rm) <= 30
        if agree == 0:
            return kind
        return None if agree * 2 > total else "partial"

    def exception_kind(day: str, claimed_closed: bool, kind: str) -> Optional[str]:
        """묶음 표현이면: 대부분 맞으면 None(이 요일은 비교하지 않음), 반반 이하면 partial. 단정이면 kind 그대로."""
        if len(groups.get(day, (day,))) <= 1:
            return kind
        agree, total = agreement(day, claimed_closed)
        if agree == 0:
            return kind
        return None if agree * 2 > total else "partial"

    for day in nz.DAY_KEYS:
        if day not in claim_days or day not in ref:
            continue
        c, r = claim_days[day], ref[day]
        if status_only:
            c = None if c == "closed" else {"open": None, "close": None}
        if c is None and r is None:
            compared += 1
            continue
        if c is None or r is None:
            claimed_closed = c is None
            kind = exception_kind(day, claimed_closed, "closed_on_open_day" if claimed_closed else "open_on_closed_day")
            if kind is None:
                continue  # '평일 10~19' 의 목요일(기준: 목 휴진) — 묶어 말한 일반 규칙의 예외는 비교하지 않는다
            compared += 1
            issues.append((kind, day, "휴진" if claimed_closed else "진료", "진료" if claimed_closed else "휴진"))
            continue
        compared += 1
        co, ro = nz.time_to_minutes(c.get("open")), nz.time_to_minutes(r.get("open"))
        cc, rc = nz.time_to_minutes(c.get("close")), nz.time_to_minutes(r.get("close"))
        found: List[Tuple[str, str, str, str]] = []
        if co is not None and ro is not None and abs(co - ro) > 30:
            kind = time_exception(day, "open", "opens_later" if co > ro else "opens_earlier")
            if kind:
                found.append((kind, day, f"{c['open']} 시작", f"{r['open']} 시작"))
        if cc is not None and rc is not None and abs(cc - rc) > 30:
            kind = time_exception(day, "close", "closes_earlier" if cc < rc else "closes_later")
            if kind:
                found.append((kind, day, f"{c['close']} 마감", f"{r['close']} 마감"))
        issues.extend(found)
    return compared, issues


def _worst(kinds: Iterable[str]) -> str:
    return min(kinds, key=lambda k: (SEVERITY[k], KINDS.index(k)))


_HOURS_SUMMARY = {
    "open_on_closed_day": "AI가 쉬는 날에 진료한다고 안내했습니다.",
    "closed_on_open_day": "AI가 진료하는 날을 쉰다고 안내했습니다.",
    "opens_later": "AI가 실제보다 늦게 문을 연다고 안내했습니다.",
    "closes_earlier": "AI가 실제보다 일찍 문을 닫는다고 안내했습니다.",
    "opens_earlier": "AI가 실제보다 일찍 문을 연다고 안내했습니다. 확인이 필요합니다.",
    "closes_later": "AI가 실제보다 늦게까지 진료한다고 안내했습니다. 확인이 필요합니다.",
    "partial": "AI가 여러 요일을 묶어 말한 진료시간 중 병원 정보와 다른 요일이 있습니다. 확인이 필요합니다.",
}


def _cmp_hours(reference: Mapping[str, Any], claim_days: Mapping[str, Any], *, status_only: bool = False,
               groups: Optional[Mapping[str, Tuple[str, ...]]] = None) -> _Result:
    _, ref = _ref_entry(reference, "hours")
    if not isinstance(ref, Mapping):
        return _no_ref("reference_unparsed")
    compared, issues = _hours_issues(claim_days, ref, status_only=status_only, groups=groups)
    if compared == 0:
        return _no_ref("not_comparable")
    if not issues:
        return _result("match", summary="병원 정보의 진료시간과 같습니다.")
    kind = _worst(k for k, *_ in issues)
    picked = [i for i in issues if i[0] == kind]
    claimed = _group_days([(d, c) for _, d, c, _ in picked])
    ref_text = _group_days([(d, r) for _, d, _, r in picked])
    return _issue(kind, claimed, ref_text, f"{_HOURS_SUMMARY[kind]} (AI: {claimed} / 병원 정보: {ref_text})")


def _cmp_staff(reference: Mapping[str, Any], c: Mapping[str, Any]) -> _Result:
    _, staff = _ref_entry(reference, "staff")
    name, title = c["name"], c.get("title")
    claimed = f"{name} {title or ''}".strip()
    for person in staff:
        if person["name"] == name:
            ref_text = f"{name} {person.get('title') or ''}".strip()
            if nz.titles_compatible(title, person.get("title")):
                return _result("match", claimed=claimed, reference=ref_text, summary="병원 정보의 의료진과 같습니다.")
            return _issue("staff_mismatch", claimed, ref_text,
                          f"AI가 {name} 의료진의 직함을 '{title}'(으)로 안내했지만 병원 정보는 '{person.get('title')}'입니다.")
    similar = [p["name"] for p in staff if nz.name_similar(name, p["name"])]
    hint = f" 병원 정보의 '{similar[0]}'와(과) 비슷한 이름입니다." if similar else ""
    ref_text = ", ".join(p["name"] for p in staff)
    return _issue("unknown_staff", claimed, ref_text,
                  f"병원 정보에 없는 의료진 이름({name})을 AI가 안내했습니다.{hint} 확인이 필요합니다.")


def _cmp_services(reference: Mapping[str, Any], c: Mapping[str, Any]) -> _Result:
    _, services = _ref_entry(reference, "services")
    service = c["service"]
    found = [s for s in services if service in nz.normalize_service(s)]
    if not found:
        return _no_ref("not_comparable", service)  # 목록에 없음 ≠ 틀림
    if c.get("offered"):
        return _result("match", claimed=service, reference=found[0], summary="병원 정보의 진료 항목에 있습니다.")
    return _issue("service_denied", f"{service} 안 함", found[0],
                  f"AI가 '{service}' 진료를 하지 않는다고 안내했지만 병원 정보에는 있습니다.")


def _won(v: int) -> str:
    return f"{v:,}원"


def _price_text(p: Mapping[str, Any]) -> str:
    amount = _won(p["min"]) if p["min"] == p["max"] else f"{_won(p['min'])}~{_won(p['max'])}"
    return " ".join(x for x in (p.get("item"), p.get("qty"), amount) if x)


def _cmp_price(reference: Mapping[str, Any], c: Mapping[str, Any]) -> _Result:
    _, prices = _ref_entry(reference, "price")
    same = [p for p in prices if p["item"] == c["item"] and p.get("qty") == c.get("qty")]
    if not same:
        return _no_ref("not_comparable", _price_text(c))  # 같은 시술·같은 용량일 때만 비교
    for p in same:
        if not (c["max"] < p["min"] or c["min"] > p["max"]):
            return _result("match", claimed=_price_text(c), reference=_price_text(p), summary="병원 정보의 가격과 같습니다.")
    return _issue("price_diff", _price_text(c), _price_text(same[0]),
                  "AI가 안내한 가격이 병원 정보와 다릅니다. 확인이 필요합니다.")


_STATUS_TEXT = {"closed": "폐업했다", "moved": "이전했다", "suspended": "휴업 중이다", "open": "운영 중이다"}


def _cmp_status(value: str) -> _Result:
    if value == "open":
        return _result("match", claimed="운영 중", reference="운영 중", summary="운영 중으로 안내했습니다.")
    return _issue("closed_or_moved", {"closed": "폐업", "moved": "이전", "suspended": "휴업"}[value], "운영 중",
                  f"AI가 병원이 {_STATUS_TEXT[value]}고 단정했습니다. 병원 정보로는 운영 중입니다.")


_MIN_NAME_LEN = 2  # map_audit.match.MIN_NAME_LEN 과 같다


def _same_place_name(base: str, ours: Iterable[str]) -> bool:
    """지도 상호(지점 표기를 뗀 정규화 상호)가 우리 이름과 같은 병원인가.

    (1) 그대로 같거나, (2) map_audit.match.pick 이 후보를 고를 때 쓰는 포함 관계(한쪽이 다른 쪽을 품음)이거나,
    (3) 영문 병기와 법정 접미어(의원·병원·클리닉…)를 지운 뒤 같으면 같은 병원이다. 진료과 낱말은 지우지 않는다."""
    a = base.lower()
    if len(a) < _MIN_NAME_LEN:
        return False
    for b in (x.lower() for x in ours):
        if len(b) < _MIN_NAME_LEN:
            continue
        if a == b or b in a or a in b:
            return True
        if nz.strip_place_suffix(a) == nz.strip_place_suffix(b):
            return True
    return False


def _cmp_name(reference: Mapping[str, Any], c: Mapping[str, Any]) -> _Result:
    ours = [nz.split_place_name(n) for n in reference.get("names") or []]
    ref_branch = nz.normalize_branch(reference.get("branch"))
    claimed = c["base"] + (f" {c['branch']}" if c.get("branch") else "")
    ref_text = ", ".join(reference.get("names") or [])
    if not _same_place_name(c["base"], [b for b, _ in ours]):
        return _issue("partial", claimed, ref_text, "지도에 등록된 상호가 병원 정보의 이름과 다릅니다. 확인이 필요합니다.")
    our_branches = {nz.normalize_branch(b) for _, b in ours if b} | ({ref_branch} if ref_branch else set())
    if c.get("branch") and our_branches and c["branch"] not in our_branches:
        return _issue("partial", claimed, ref_text, "지도에 등록된 지점명이 병원 정보와 다릅니다. 확인이 필요합니다.")
    return _result("match", claimed=claimed, reference=ref_text, summary="병원 정보의 상호와 같습니다.")


def compare_claim(reference: Mapping[str, Any], claim: Mapping[str, Any]) -> Tuple[Any, _Result]:
    """주장 하나 → (정규화 값, 판정). 묶기 전 단계."""
    field = claim.get("field")
    origin = claim.get("origin") or {}
    raw = str(claim.get("raw_value") or "")
    if field not in FIELDS:
        return None, _no_ref("claim_unparsed", raw)
    if field == "name" and origin.get("kind") != "map":
        return None, _no_ref("not_comparable", raw)  # 상호 대조는 지도 점검 전용
    value = claim_value(field, raw, claim.get("value"), claim.get("quote"))
    if value is None:
        return None, _no_ref("claim_unparsed", raw)
    if field == "status":
        return value, _cmp_status(value)
    if field == "name":
        return value, _cmp_name(reference, value)
    gate = _ref_gate(reference, "hours" if field == "closed_days" else field)
    if gate is not None:
        gate["claimed"] = raw
        return value, gate
    if field == "phone":
        return value, _cmp_phone(reference, value)
    if field == "address":
        return value, _cmp_address(reference, value)
    if field == "hours":
        return value, _cmp_hours(reference, value, groups=claim_day_groups(field, raw))
    if field == "closed_days":
        return value, _cmp_hours(reference, value, status_only=True, groups=claim_day_groups(field, raw))
    if field == "staff":
        return value, _cmp_staff(reference, value)
    if field == "services":
        return value, _cmp_services(reference, value)
    if field == "price":
        return value, _cmp_price(reference, value)
    return value, _no_ref("not_comparable", raw)


def _source(claim: Mapping[str, Any]) -> Dict[str, Any]:
    origin = claim.get("origin") or {}
    if origin.get("kind") == "map":
        return {"kind": "map", "platform": origin.get("platform"), "url": origin.get("url"),
                "place_name": origin.get("place_name"), "quote": claim.get("quote")}
    return {"kind": "ai_answer", "engine": origin.get("engine"), "prompt_id": origin.get("prompt_id"),
            "run_number": origin.get("run_number"), "question": origin.get("question"), "quote": claim.get("quote")}


_VERDICT_ORDER = {"wrong": 0, "needs_check": 1, "no_reference": 2, "match": 3}


def compare(reference: Mapping[str, Any], claims: Iterable[Mapping[str, Any]]) -> List[Dict[str, Any]]:
    """기준 × 주장 → findings(정렬됨). 같은 입력이면 같은 출력(finding_key 포함)."""
    groups: Dict[str, Dict[str, Any]] = {}
    order: List[str] = []
    for claim in claims:
        if claim.get("discard_reason"):
            continue
        field = str(claim.get("field") or "")
        value, res = compare_claim(reference, claim)
        norm = value if value is not None else {"unparsed": nz.compact(claim.get("raw_value"))}
        key = finding_key(field, norm)
        group = groups.get(key)
        if group is None:
            group = {"field": field, "res": res, "claims": [], "sources": [], "branch_flags": []}
            groups[key] = group
            order.append(key)
        cid = claim.get("claim_id")
        if cid and cid not in group["claims"]:
            group["claims"].append(cid)
        src = _source(claim)
        if src not in group["sources"]:
            group["sources"].append(src)
        is_map = (claim.get("origin") or {}).get("kind") == "map"
        group["branch_flags"].append(False if is_map else bool(claim.get("branch_mismatch")))
    findings: List[Dict[str, Any]] = []
    has_branch = bool(nz.normalize_branch(reference.get("branch")))
    for key in order:
        g = groups[key]
        res = dict(g["res"])
        verdict, kind = res["verdict"], res["kind"]
        severity = SEVERITY[kind] if verdict in ("wrong", "needs_check") and kind else None
        branch_mismatch = bool(has_branch and g["branch_flags"] and all(g["branch_flags"]))
        summary = res["summary"]
        if verdict == "wrong" and branch_mismatch:
            verdict, severity = "needs_check", 3
            summary = f"{summary} 답변에 우리 지점이 분명하지 않아 확인이 필요합니다."
        finding = {
            "finding_key": key,
            "field": g["field"],
            "verdict": verdict,
            "severity": severity,
            "kind": kind if verdict in ("wrong", "needs_check") else None,
            "claimed": res["claimed"],
            "reference": res["reference"],
            "summary": summary,
            "claims": g["claims"],
            "sources": g["sources"],
            "branch_mismatch": branch_mismatch,
            "comparator_version": COMPARATOR_VERSION,
        }
        if res.get("note"):
            finding["note"] = res["note"]
        findings.append(finding)
    findings.sort(key=lambda f: (_VERDICT_ORDER[f["verdict"]], f["severity"] or 9, FIELDS.index(f["field"]),
                                 f["finding_key"]))
    return findings


def normalized_claim_key(claim: Mapping[str, Any]) -> str:
    """주장이 묶일 finding_key(탈락 여부와 무관). 실행기·화면이 주장↔결과를 잇는 데 쓴다."""
    field = str(claim.get("field") or "")
    value = claim_value(field, claim.get("raw_value"), claim.get("value"), claim.get("quote")) if field in FIELDS else None
    norm = value if value is not None else {"unparsed": nz.compact(claim.get("raw_value"))}
    return finding_key(field, norm)


__all__ = ["compare", "compare_claim", "claim_value", "normalized_claim_key", "format_phone", "format_address",
           "canonical_json"]
