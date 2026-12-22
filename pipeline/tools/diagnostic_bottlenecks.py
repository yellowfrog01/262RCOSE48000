"""Deterministic coarse bottleneck diagnostics for GEO audit outcomes.

The module deliberately stays downstream of the existing parser.  It consumes
only fields already present in parsed results, makes no provider/LLM calls, and
keeps observed facts separate from diagnostic hypotheses.

Public API:

``build_bottleneck_portfolio(rows)``
    Return JSON-serialisable scope metrics, at most four B1..B4 cards, explicit
    unassessable records, and data-quality counts.

``build_scope_metrics(rows)``
    Return just the eligible category/subcategory scope metrics and coverage
    records.  This is useful for analyst exports and tests.
"""

from __future__ import annotations

import json
from collections import defaultdict
from statistics import mean
from typing import Callable, Dict, List, Optional, Sequence, Tuple


SCHEMA_VERSION = "diagnostic_bottlenecks_v1"

SUPPORTED_CATEGORIES = ("NEUTRAL", "BRAND_ONLY", "COMP_ONLY", "H2H")
CATEGORY_ORDER = {code: index for index, code in enumerate(SUPPORTED_CATEGORIES)}
CATEGORY_LABELS = {
    "NEUTRAL": "중립 질문",
    "BRAND_ONLY": "브랜드 지명 질문",
    "COMP_ONLY": "경쟁사 대안 질문",
    "H2H": "직접 비교 질문",
}

BOTTLENECK_LABELS = {
    "B1": "발견·근거 도달 문제",
    "B2": "브랜드 연결 문제",
    "B3": "추천 후보 전환 문제",
    "B4": "상위 위치·비교 경쟁력 문제",
}

# Internal diagnostic thresholds, not external market benchmarks.  Callers may
# override them, but the versioned defaults make a report reproducible.
DEFAULT_LOW_RATE_THRESHOLD = 0.50
DEFAULT_MIN_METRIC_DENOM = 3
DEFAULT_MIN_SOURCE_COVERAGE = 0.50

TRUTHY = {"Y", "YES", "TRUE", "1", 1, True}


def _text(value) -> str:
    return "" if value is None else str(value).strip()


def _bool(value) -> bool:
    if value in TRUTHY:
        return True
    return isinstance(value, str) and value.strip().upper() in TRUTHY


def _run_key(value) -> str:
    raw = _text(value)
    if not raw:
        return ""
    try:
        return str(int(float(raw)))
    except ValueError:
        return raw


def _category(row: Dict) -> str:
    return _text(row.get("category_code") or row.get("category")).upper()


def _subcategory(row: Dict) -> str:
    return _text(row.get("subcategory") or row.get("sub_angle")) or "기타·미분류"


def _call_identity(row: Dict) -> Optional[Tuple[str, ...]]:
    prompt_id = _text(row.get("prompt_id"))
    engine = _text(row.get("engine")).lower()
    run_number = _run_key(row.get("run_number"))
    if prompt_id and engine and run_number:
        return "components", prompt_id, engine, run_number
    explicit = _text(row.get("call_key"))
    if explicit:
        return "call_key", explicit
    return None


def _row_fingerprint(row: Dict) -> str:
    return json.dumps(row, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def _dedupe_calls(rows: Sequence[Dict]) -> Tuple[List[Dict], Dict[str, int]]:
    """Drop exact duplicates and quarantine conflicting rows for one call."""
    keyed: Dict[Tuple[str, ...], List[Tuple[int, Dict]]] = defaultdict(list)
    unkeyed: List[Tuple[int, Dict]] = []
    for index, row in enumerate(rows):
        identity = _call_identity(row)
        if identity is None:
            unkeyed.append((index, row))
        else:
            keyed[identity].append((index, row))

    selected = list(unkeyed)
    duplicate_rows = 0
    conflicting_calls = 0
    conflicting_rows = 0
    for items in keyed.values():
        fingerprints = {_row_fingerprint(row) for _index, row in items}
        if len(fingerprints) > 1:
            conflicting_calls += 1
            conflicting_rows += len(items)
            continue
        selected.append(items[0])
        duplicate_rows += len(items) - 1

    selected.sort(key=lambda item: item[0])
    return [row for _index, row in selected], {
        "duplicate_call_rows": duplicate_rows,
        "conflicting_call_count": conflicting_calls,
        "conflicting_call_rows": conflicting_rows,
        "missing_identity_rows": len(unkeyed),
    }


def _is_valid_call(row: Dict) -> bool:
    return not any(
        _bool(row.get(field))
        for field in ("parse_failed", "off_topic", "clarification_request")
    )


def _effective_identity(row: Dict) -> str:
    """Return one independent prompt/intent identity for coverage gating."""
    prompt_id = _text(row.get("prompt_id"))
    fallback = _bool(row.get("intent_fallback_used"))
    if fallback:
        return prompt_id
    return (
        _text(row.get("analysis_intent_id"))
        or _text(row.get("intent_id"))
        or prompt_id
    )


def _effective_n(rows: Sequence[Dict]) -> int:
    return len({_effective_identity(row) for row in rows if _effective_identity(row)})


def _engine(row: Dict) -> str:
    return _text(row.get("engine")).lower() or "unknown"


def _ratio(numerator: int, denominator: int) -> Optional[float]:
    if denominator <= 0:
        return None
    return round(numerator / denominator, 4)


def _metric(
    rows: Sequence[Dict],
    numerator: Callable[[Dict], bool],
    denominator: Callable[[Dict], bool] = lambda _row: True,
) -> Dict[str, object]:
    """Return pooled evidence counts and an engine-macro diagnostic rate."""
    eligible = [row for row in rows if denominator(row)]
    count = sum(1 for row in eligible if numerator(row))
    by_engine: Dict[str, List[Dict]] = defaultdict(list)
    for row in eligible:
        by_engine[_engine(row)].append(row)
    engine_rates = [
        sum(1 for row in items if numerator(row)) / len(items)
        for items in by_engine.values()
        if items
    ]
    macro_rate = round(mean(engine_rates), 4) if engine_rates else None
    return {
        "count": count,
        "denom": len(eligible),
        "observed_rate": _ratio(count, len(eligible)),
        "engine_macro_rate": macro_rate,
        "n_engines": len(engine_rates),
    }


def _h2h_verdict(row: Dict) -> str:
    verdict = _text(row.get("win_loss_draw") or row.get("h2h_verdict")).lower()
    aliases = {
        "ours": "win",
        "our_brand": "win",
        "target": "loss",
        "competitor": "loss",
        "tie": "draw",
    }
    return aliases.get(verdict, verdict)


def _rank(value) -> Optional[int]:
    if isinstance(value, bool) or value is None:
        return None
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return None


def _comp_comparison(row: Dict) -> Optional[bool]:
    our_rank = _rank(row.get("our_brand_rank"))
    target_rank = _rank(row.get("target_competitor_rank"))
    if our_rank is not None and target_rank is not None:
        return our_rank < target_rank
    if _bool(row.get("our_brand_top1")):
        return True
    if _bool(row.get("target_competitor_top1")):
        return False
    return None


def _brand_connected(row: Dict) -> bool:
    if _category(row) == "COMP_ONLY":
        return (
            _text(row.get("surfacing_outcome")).lower()
            in {"surfaced", "co_mentioned"}
            or _bool(row.get("mention_brand"))
        )
    return _bool(row.get("mention_brand"))


def _positive_option(row: Dict) -> bool:
    return _bool(row.get("our_brand_recommended")) or _bool(row.get("our_brand_top1"))


def _scope_key(category: str, level: str, subcategory: str = "") -> str:
    return f"{category}:{subcategory}" if level == "subcategory" else category


def _scope_label(scope: Dict) -> str:
    category_label = CATEGORY_LABELS.get(scope["category_code"], scope["category_code"])
    if scope["scope_level"] == "subcategory":
        return f"{category_label} · {scope['subcategory']}"
    return category_label


def _scope_metrics(
    rows: Sequence[Dict],
    *,
    category: str,
    scope_level: str,
    subcategory: str = "",
) -> Dict:
    valid = [row for row in rows if _is_valid_call(row)]
    cited = _metric(
        valid,
        lambda row: _text(row.get("owned_cited_state")) == "observed",
        lambda row: _text(row.get("owned_cited_state"))
        in {"observed", "not_observed"},
    )
    mention = _metric(valid, lambda row: _bool(row.get("mention_brand")))
    connection = _metric(
        valid,
        _brand_connected,
        lambda row: _text(row.get("owned_cited_state")) == "observed",
    )

    result = {
        "scope_key": _scope_key(category, scope_level, subcategory),
        "scope_level": scope_level,
        "category_code": category,
        "subcategory": subcategory if scope_level == "subcategory" else "",
        "valid_calls": len(valid),
        "excluded_calls": len(rows) - len(valid),
        "effective_n": _effective_n(valid),
        "n_engines": len({_engine(row) for row in valid}),
        "citation_observable_calls": cited["denom"],
        "citation_coverage": _ratio(cited["denom"], len(valid)),
        "owned_evidence": cited,
        "mention": mention,
        "brand_connection": connection,
        "primary_success_metric": "",
        "primary_success": {},
        "option_conversion": None,
        "top_or_comparison": None,
        "retrieval_unknown_calls": sum(
            1
            for row in valid
            if _text(row.get("owned_retrieved_state")) == "unknown"
        ),
    }

    if category == "NEUTRAL":
        option = _metric(valid, _positive_option, lambda row: _bool(row.get("mention_brand")))
        top = _metric(valid, lambda row: _bool(row.get("our_brand_top1")), _positive_option)
        result.update({
            "primary_success_metric": "mention_rate",
            "primary_success": mention,
            "option_conversion": option,
            "top_or_comparison": top,
        })
    elif category == "BRAND_ONLY":
        positive = _metric(
            valid,
            lambda row: _text(row.get("sentiment_to_brand")).lower() == "positive",
            lambda row: _bool(row.get("mention_brand")),
        )
        result.update({
            "primary_success_metric": "positive_sentiment_rate",
            "primary_success": positive,
            # This remains category-specific: it is positive context, not a
            # NEUTRAL recommendation-option denominator.
            "option_conversion": positive,
        })
    elif category == "COMP_ONLY":
        surfaced = _metric(
            valid,
            lambda row: _text(row.get("surfacing_outcome")).lower()
            in {"surfaced", "co_mentioned"},
        )
        comparison = _metric(
            valid,
            lambda row: _comp_comparison(row) is True,
            lambda row: _comp_comparison(row) is not None,
        )
        result.update({
            "primary_success_metric": "exposure_rate",
            "primary_success": surfaced,
            "top_or_comparison": comparison,
        })
    elif category == "H2H":
        wins = _metric(
            valid,
            lambda row: _h2h_verdict(row) == "win",
            lambda row: _h2h_verdict(row) in {"win", "draw", "loss"},
        )
        result.update({
            "primary_success_metric": "h2h_win_rate",
            "primary_success": wins,
            "top_or_comparison": wins,
        })
    return result


def _coverage_record(
    *,
    category: str,
    scope_level: str,
    subcategory: str,
    rows: Sequence[Dict],
    reason_code: str,
    affected_bottlenecks: Sequence[str],
    detail: str,
) -> Dict:
    valid = [row for row in rows if _is_valid_call(row)]
    return {
        "scope_key": _scope_key(category, scope_level, subcategory),
        "scope_level": scope_level,
        "category_code": category,
        "subcategory": subcategory if scope_level == "subcategory" else "",
        "reason_code": reason_code,
        "affected_bottlenecks": list(affected_bottlenecks),
        "valid_calls": len(valid),
        "effective_n": _effective_n(valid),
        "detail": detail,
    }


def _applicable_bottlenecks(category: str) -> List[str]:
    if category == "NEUTRAL":
        return ["B1", "B2", "B3", "B4"]
    if category == "BRAND_ONLY":
        return ["B1", "B2", "B3"]
    if category == "COMP_ONLY":
        return ["B1", "B2", "B4"]
    return ["B1", "B2", "B4"]


def _missing_outcome_records(rows: Sequence[Dict], raw_calls: Sequence[Dict]) -> List[Dict]:
    """Return category-level coverage records for traced calls without outcomes.

    Trace input may contain secondary engines while the parsed performance scope
    is primary-only. Restricting the comparison to engines actually present in
    ``rows`` prevents a valid secondary sample from becoming a false missing-
    outcome warning on the primary dashboard.
    """
    parsed_engines = {
        _engine(row)
        for row in rows
        if _text(row.get("engine"))
    }
    parsed_identities = {
        identity
        for row in rows
        if (identity := _call_identity(row)) is not None
    }

    # responses.jsonl can retain an earlier terminal record when a call is later
    # retried. The last record for a call_key/components identity is canonical.
    latest: Dict[Tuple[str, ...], Dict] = {}
    for raw in raw_calls:
        identity = _call_identity(raw)
        if identity is not None:
            latest[identity] = raw

    by_category: Dict[str, List[Dict]] = defaultdict(list)
    for identity, raw in latest.items():
        if identity in parsed_identities:
            continue
        engine = _engine(raw)
        if parsed_engines and engine not in parsed_engines:
            continue
        category = _category(raw)
        if category not in SUPPORTED_CATEGORIES:
            continue
        by_category[category].append(raw)

    output: List[Dict] = []
    for category in SUPPORTED_CATEGORIES:
        missing = by_category.get(category, [])
        if not missing:
            continue
        statuses: Dict[str, int] = defaultdict(int)
        for raw in missing:
            statuses[_text(raw.get("status")) or "legacy_unknown"] += 1
        status_detail = ", ".join(
            f"{status} {count}회" for status, count in sorted(statuses.items())
        )
        output.append({
            "scope_key": category,
            "scope_level": "category",
            "category_code": category,
            "subcategory": "",
            "reason_code": "outcome_unavailable",
            "affected_bottlenecks": _applicable_bottlenecks(category),
            "valid_calls": 0,
            "effective_n": _effective_n(missing),
            "missing_outcome_calls": len(missing),
            "detail": (
                f"추적된 감사 call {len(missing)}회({status_detail})에 parsed outcome이 없어 "
                "성과 실패로 분류하지 않고 판정을 보류한다."
            ),
        })
    return output


def build_scope_metrics(
    rows: Sequence[Dict],
    *,
    min_valid_calls: int = 8,
    min_effective_n: int = 3,
) -> Tuple[List[Dict], List[Dict], Dict[str, int]]:
    """Build non-overlapping eligible scopes and explicit coverage failures.

    A subcategory receives its own scope only when both minimums are met.
    Otherwise its rows are combined into a category roll-up.  A roll-up that
    still misses either minimum is returned as unassessable, never as a zero.
    """
    unique_rows, dedupe_quality = _dedupe_calls(rows)
    supported = [row for row in unique_rows if _category(row) in SUPPORTED_CATEGORIES]
    scopes: List[Dict] = []
    unassessable: List[Dict] = []

    for category in SUPPORTED_CATEGORIES:
        category_rows = [row for row in supported if _category(row) == category]
        if not category_rows:
            continue
        by_subcategory: Dict[str, List[Dict]] = defaultdict(list)
        for row in category_rows:
            by_subcategory[_subcategory(row)].append(row)

        qualified = set()
        for name, items in by_subcategory.items():
            valid = [row for row in items if _is_valid_call(row)]
            if len(valid) >= min_valid_calls and _effective_n(valid) >= min_effective_n:
                qualified.add(name)
                scopes.append(_scope_metrics(
                    items,
                    category=category,
                    scope_level="subcategory",
                    subcategory=name,
                ))

        residual = [
            row for row in category_rows if _subcategory(row) not in qualified
        ]
        if residual:
            valid = [row for row in residual if _is_valid_call(row)]
            if len(valid) >= min_valid_calls and _effective_n(valid) >= min_effective_n:
                scopes.append(_scope_metrics(
                    residual,
                    category=category,
                    scope_level="category",
                ))
            else:
                unassessable.append(_coverage_record(
                    category=category,
                    scope_level="category",
                    subcategory="",
                    rows=residual,
                    reason_code="coverage_insufficient",
                    affected_bottlenecks=_applicable_bottlenecks(category),
                    detail=(
                        f"유효 실행 {len(valid)}회, 독립 질문·intent {_effective_n(valid)}개로 "
                        f"최소 기준 {min_valid_calls}회/{min_effective_n}개에 미달한다."
                    ),
                ))

    scopes.sort(key=lambda item: (
        CATEGORY_ORDER[item["category_code"]],
        0 if item["scope_level"] == "category" else 1,
        item["subcategory"],
    ))
    unassessable.sort(key=lambda item: (
        CATEGORY_ORDER[item["category_code"]],
        item["scope_key"],
        item["reason_code"],
    ))
    return scopes, unassessable, {
        "input_rows": len(rows),
        "unique_call_rows": len(unique_rows),
        **dedupe_quality,
        "unsupported_category_rows": len(unique_rows) - len(supported),
    }


def _percent(metric: Dict) -> str:
    rate = metric.get("observed_rate")
    return "미측정" if rate is None else f"{rate * 100:.1f}%"


def _candidate(
    scope: Dict,
    *,
    bottleneck_id: str,
    metric_key: str,
    metric: Dict,
    observed_fact: str,
    limitation: str,
    hypothesis: str,
    action: str,
) -> Dict:
    rate = metric.get("engine_macro_rate")
    return {
        "bottleneck_id": bottleneck_id,
        "label": BOTTLENECK_LABELS[bottleneck_id],
        "scope_key": scope["scope_key"],
        "scope_level": scope["scope_level"],
        "category_code": scope["category_code"],
        "subcategory": scope["subcategory"],
        "valid_calls": scope["valid_calls"],
        "effective_n": scope["effective_n"],
        "metric_key": metric_key,
        "metric_count": metric["count"],
        "metric_denom": metric["denom"],
        "metric_rate": rate,
        "observed_fact": observed_fact,
        "limitation": limitation,
        "hypothesis": hypothesis,
        "action": action,
        "_gap": 1.0 - rate if isinstance(rate, (int, float)) else 0.0,
    }


def _scope_candidates(
    scope: Dict,
    *,
    low_rate_threshold: float,
    min_metric_denom: int,
    min_source_coverage: float,
) -> Tuple[List[Dict], List[Dict]]:
    candidates: List[Dict] = []
    unassessable: List[Dict] = []
    label = _scope_label(scope)
    category = scope["category_code"]

    evidence = scope["owned_evidence"]
    source_coverage = scope["citation_coverage"] or 0.0
    if evidence["denom"] < min_metric_denom or source_coverage < min_source_coverage:
        unassessable.append({
            "scope_key": scope["scope_key"],
            "scope_level": scope["scope_level"],
            "category_code": category,
            "subcategory": scope["subcategory"],
            "reason_code": "source_stage_unobservable",
            "affected_bottlenecks": ["B1", "B2"],
            "valid_calls": scope["valid_calls"],
            "effective_n": scope["effective_n"],
            "detail": (
                f"citation 관측 가능 실행이 {evidence['denom']}/{scope['valid_calls']}회라 "
                "근거 도달·브랜드 연결 단계를 판정하지 않는다."
            ),
        })
    elif evidence["engine_macro_rate"] < low_rate_threshold:
        retrieval_unknown = scope["retrieval_unknown_calls"]
        limitation = (
            f"검색 후보 전체가 공개되지 않은 실행이 {retrieval_unknown}회 있어 "
            "retrieval 실패로 단정할 수 없다."
            if retrieval_unknown
            else "최종 citation 관측은 retrieval 후보 전체를 뜻하지 않는다."
        )
        candidates.append(_candidate(
            scope,
            bottleneck_id="B1",
            metric_key="owned_evidence_rate",
            metric=evidence,
            observed_fact=(
                f"{label}에서 citation 관측 가능 {evidence['denom']}회 중 자사 도메인 근거는 "
                f"{evidence['count']}회({_percent(evidence)}) 관측됐다."
            ),
            limitation=limitation,
            hypothesis="자사 도메인 근거가 최종 답변의 근거로 선택되는 단계가 약할 가능성과 호환된다.",
            action="색인 상태를 확인하고, 질문에 직접 답하는 자사 페이지의 근거 블록을 보강한다.",
        ))

    connection = scope["brand_connection"]
    if connection["denom"] >= min_metric_denom:
        if connection["engine_macro_rate"] < low_rate_threshold:
            candidates.append(_candidate(
                scope,
                bottleneck_id="B2",
                metric_key="brand_connection_rate",
                metric=connection,
                observed_fact=(
                    f"{label}에서 자사 도메인 근거가 관측된 {connection['denom']}회 중 브랜드 연결은 "
                    f"{connection['count']}회({_percent(connection)})였다."
                ),
                limitation="인용과 브랜드 언급의 동시 관측만으로 오귀속이나 인과를 자동 확정할 수 없다.",
                hypothesis="자사 근거와 브랜드·제품 엔티티의 연결이 약할 가능성과 호환된다.",
                action="페이지에서 브랜드명·제품명과 해당 특징·근거의 관계를 명시적으로 연결한다.",
            ))
    elif evidence["count"] > 0:
        unassessable.append({
            "scope_key": scope["scope_key"],
            "scope_level": scope["scope_level"],
            "category_code": category,
            "subcategory": scope["subcategory"],
            "reason_code": "owned_evidence_sample_insufficient",
            "affected_bottlenecks": ["B2"],
            "valid_calls": scope["valid_calls"],
            "effective_n": scope["effective_n"],
            "detail": f"자사 근거 관측 실행이 {connection['denom']}회라 브랜드 연결을 판정하지 않는다.",
        })

    option = scope.get("option_conversion")
    if category in {"NEUTRAL", "BRAND_ONLY"} and option:
        if option["denom"] >= min_metric_denom:
            if option["engine_macro_rate"] < low_rate_threshold:
                if category == "NEUTRAL":
                    fact = (
                        f"{label}에서 브랜드가 언급된 {option['denom']}회 중 긍정 선택지 전환은 "
                        f"{option['count']}회({_percent(option)})였다."
                    )
                    limitation = (
                        "긍정 선택지는 기존 recommended 판정을 사용하므로 추천 목록·예시 포함까지 포함한다."
                    )
                    hypothesis = "언급된 브랜드를 선택지로 만드는 적합성·가치 근거가 약할 가능성과 호환된다."
                    action = "해당 질문 조건에서 브랜드가 적합한 이유와 구매 장벽 해소 근거를 보강한다."
                else:
                    fact = (
                        f"{label}에서 브랜드가 언급된 {option['denom']}회 중 긍정 맥락은 "
                        f"{option['count']}회({_percent(option)})였다."
                    )
                    limitation = "브랜드 지명 질문의 긍정 감성은 중립 질문의 구매 추천과 같은 의미가 아니다."
                    hypothesis = "브랜드 설명이 긍정적 평가 근거로 이어지는 연결이 약할 가능성과 호환된다."
                    action = "브랜드 지명 질문에 직접 답하는 신뢰·효용 근거와 오해 해소 문구를 보강한다."
                candidates.append(_candidate(
                    scope,
                    bottleneck_id="B3",
                    metric_key=(
                        "option_conversion" if category == "NEUTRAL"
                        else "positive_sentiment_rate"
                    ),
                    metric=option,
                    observed_fact=fact,
                    limitation=limitation,
                    hypothesis=hypothesis,
                    action=action,
                ))
        else:
            unassessable.append({
                "scope_key": scope["scope_key"],
                "scope_level": scope["scope_level"],
                "category_code": category,
                "subcategory": scope["subcategory"],
                "reason_code": "conversion_denom_insufficient",
                "affected_bottlenecks": ["B3"],
                "valid_calls": scope["valid_calls"],
                "effective_n": scope["effective_n"],
                "detail": f"전환 분모가 {option['denom']}회라 추천·긍정 전환을 판정하지 않는다.",
            })

    comparison = scope.get("top_or_comparison")
    if category in {"NEUTRAL", "COMP_ONLY", "H2H"} and comparison:
        if comparison["denom"] >= min_metric_denom:
            if comparison["engine_macro_rate"] < low_rate_threshold:
                if category == "NEUTRAL":
                    fact = (
                        f"{label}에서 긍정 선택지 {comparison['denom']}회 중 Top1은 "
                        f"{comparison['count']}회({_percent(comparison)})였다."
                    )
                    limitation = "Top1은 관측된 답변 위치이며 사용자의 최종 구매 낙점을 뜻하지 않는다."
                    hypothesis = "추천 후보에는 들지만 최우선 대안으로 만드는 차별 근거가 약할 가능성과 호환된다."
                    action = "Top1 경쟁 브랜드 대비 선택 기준별 차별 근거를 직접 비교 가능하게 보강한다."
                    metric_key = "top_outcome_rate"
                elif category == "COMP_ONLY":
                    fact = (
                        f"{label}에서 순위를 비교할 수 있었던 {comparison['denom']}회 중 우리 브랜드 우위는 "
                        f"{comparison['count']}회({_percent(comparison)})였다."
                    )
                    limitation = "순위나 Top1이 명시된 응답만 사용하므로 전체 대안 노출을 대표하지 않는다."
                    hypothesis = "경쟁사 대안으로 소환된 뒤 우위를 만드는 비교 근거가 약할 가능성과 호환된다."
                    action = "경쟁사 대비 사용 조건·가격·신뢰 기준의 검증 가능한 차이를 보강한다."
                    metric_key = "comparison_advantage_rate"
                else:
                    fact = (
                        f"{label}에서 승패 판정 가능 {comparison['denom']}회 중 승리는 "
                        f"{comparison['count']}회({_percent(comparison)})였다."
                    )
                    limitation = "H2H 승패는 해당 질문 조건과 비교 대상 안에서만 유효하다."
                    hypothesis = "직접 비교의 핵심 선택 기준에서 우위 근거가 약할 가능성과 호환된다."
                    action = "패배가 반복되는 비교 기준을 확인하고 해당 기준의 검증 가능한 우위 근거를 보강한다."
                    metric_key = "h2h_win_rate"
                candidates.append(_candidate(
                    scope,
                    bottleneck_id="B4",
                    metric_key=metric_key,
                    metric=comparison,
                    observed_fact=fact,
                    limitation=limitation,
                    hypothesis=hypothesis,
                    action=action,
                ))
        else:
            unassessable.append({
                "scope_key": scope["scope_key"],
                "scope_level": scope["scope_level"],
                "category_code": category,
                "subcategory": scope["subcategory"],
                "reason_code": "comparison_denom_insufficient",
                "affected_bottlenecks": ["B4"],
                "valid_calls": scope["valid_calls"],
                "effective_n": scope["effective_n"],
                "detail": f"상위 위치·비교 분모가 {comparison['denom']}회라 경쟁력을 판정하지 않는다.",
            })

    return candidates, unassessable


def _candidate_rank(candidate: Dict) -> Tuple:
    return (
        -candidate["_gap"],
        -candidate["metric_denom"],
        -candidate["effective_n"],
        CATEGORY_ORDER[candidate["category_code"]],
        candidate["scope_key"],
    )


def build_bottleneck_portfolio(
    rows: Sequence[Dict],
    *,
    raw_calls: Sequence[Dict] = (),
    min_valid_calls: int = 8,
    min_effective_n: int = 3,
    max_cards: int = 4,
    low_rate_threshold: float = DEFAULT_LOW_RATE_THRESHOLD,
    min_metric_denom: int = DEFAULT_MIN_METRIC_DENOM,
    min_source_coverage: float = DEFAULT_MIN_SOURCE_COVERAGE,
) -> Dict:
    """Return a deterministic, JSON-serialisable M2 bottleneck portfolio."""
    scopes, unassessable, quality = build_scope_metrics(
        rows,
        min_valid_calls=min_valid_calls,
        min_effective_n=min_effective_n,
    )
    candidates: Dict[str, List[Dict]] = defaultdict(list)
    for scope in scopes:
        scope_candidates, scope_unassessable = _scope_candidates(
            scope,
            low_rate_threshold=low_rate_threshold,
            min_metric_denom=min_metric_denom,
            min_source_coverage=min_source_coverage,
        )
        for candidate in scope_candidates:
            candidates[candidate["bottleneck_id"]].append(candidate)
        unassessable.extend(scope_unassessable)

    selected: List[Dict] = []
    for bottleneck_id in BOTTLENECK_LABELS:
        if not candidates[bottleneck_id]:
            continue
        card = sorted(candidates[bottleneck_id], key=_candidate_rank)[0]
        card = {key: value for key, value in card.items() if not key.startswith("_")}
        selected.append(card)
    limit = min(4, max(0, int(max_cards)))
    selected = selected[:limit]

    missing_outcomes = _missing_outcome_records(rows, raw_calls)
    unassessable.extend(missing_outcomes)
    quality["trace_call_rows"] = len(raw_calls)
    quality["missing_outcome_calls"] = sum(
        int(item.get("missing_outcome_calls") or 0) for item in missing_outcomes
    )
    unassessable.sort(key=lambda item: (
        CATEGORY_ORDER[item["category_code"]],
        item["scope_key"],
        item["reason_code"],
    ))
    return {
        "schema_version": SCHEMA_VERSION,
        "cards": selected,
        "unassessable": unassessable,
        "scopes": scopes,
        "quality": quality,
        "thresholds": {
            "min_valid_calls": min_valid_calls,
            "min_effective_n": min_effective_n,
            "low_rate_threshold": low_rate_threshold,
            "min_metric_denom": min_metric_denom,
            "min_source_coverage": min_source_coverage,
            "rate_aggregation": "engine_macro",
        },
    }
