"""Deterministic GEO outcome repeatability and cross-engine agreement metrics.

This module is intentionally provider-free. It consumes existing parsed/raw rows
and never initiates an API call.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections import Counter, defaultdict
from itertools import combinations
from statistics import mean
from typing import Dict, List, Optional, Sequence, Tuple
from urllib.parse import urlparse


TRUTHY = {"Y", "YES", "TRUE", "1", 1, True}
FALSY = {"N", "NO", "FALSE", "0", 0, False}
FINAL_CITATION_STAGES = {"inline_citation", "provider_reference", "grounding_chunk"}
MIN_STABILITY_RUNS = 3


def _text(value) -> str:
    return "" if value is None else str(value).strip()


def _bool(value) -> bool:
    if value in TRUTHY:
        return True
    return isinstance(value, str) and value.strip().upper() in TRUTHY


def _yn(value) -> Optional[bool]:
    """Parse an explicit boolean contract without turning a blank into false."""
    if value in TRUTHY:
        return True
    if value in FALSY:
        return False
    if isinstance(value, str):
        normalized = value.strip().upper()
        if normalized in TRUTHY:
            return True
        if normalized in FALSY:
            return False
    return None


def _run_key(value) -> str:
    raw = _text(value)
    if not raw:
        return ""
    try:
        return str(int(float(raw)))
    except ValueError:
        return raw


def _call_key(row: Dict) -> Optional[Tuple[str, str, str]]:
    prompt_id = _text(row.get("prompt_id"))
    engine = _text(row.get("engine")).lower()
    run_number = _run_key(row.get("run_number"))
    if prompt_id and engine and run_number:
        return prompt_id, engine, run_number
    return None


def _row_fingerprint(row: Dict) -> str:
    return json.dumps(row, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def dedupe_calls(rows: Sequence[Dict]) -> Tuple[List[Dict], Dict[str, int]]:
    """Drop exact duplicates and quarantine conflicting rows sharing one call key."""
    keyed: Dict[Tuple[str, str, str], List[Tuple[int, Dict]]] = defaultdict(list)
    unkeyed: List[Tuple[int, Dict]] = []
    for index, row in enumerate(rows):
        key = _call_key(row)
        if key is None:
            unkeyed.append((index, row))
        else:
            keyed[key].append((index, row))

    selected: List[Tuple[int, Dict]] = list(unkeyed)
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


def _outcome_row_state(row: Dict) -> str:
    flags = [_yn(row.get(field)) for field in (
        "parse_failed", "off_topic", "clarification_request",
    )]
    if any(value is True for value in flags):
        return "excluded"
    if any(value is None for value in flags):
        return "unknown_contract"
    return "valid"


def is_valid_outcome_row(row: Dict) -> bool:
    return _outcome_row_state(row) == "valid"


def outcome_for_row(row: Dict) -> Optional[str]:
    category = _text(row.get("category_code") or row.get("category")).upper()
    if category == "NEUTRAL":
        mention = _yn(row.get("mention_brand"))
        recommended = _yn(row.get("our_brand_recommended"))
        top1 = _yn(row.get("our_brand_top1"))
        if mention is None or recommended is None or top1 is None:
            return None
        if (recommended or top1) and not mention:
            return None
        if top1:
            return "top_position_or_win"
        if recommended:
            return "positive_option"
        if mention:
            return "mentioned_only"
        return "absent"
    if category == "BRAND_ONLY":
        mention = _yn(row.get("mention_brand"))
        if mention is None:
            return None
        if not mention:
            return "absent"
        sentiment = _text(row.get("sentiment_to_brand")).lower()
        return sentiment if sentiment in {"positive", "neutral", "negative"} else None
    if category == "COMP_ONLY":
        outcome = _text(row.get("surfacing_outcome")).lower()
        return outcome if outcome in {"surfaced", "co_mentioned", "not_surfaced"} else None
    if category == "H2H":
        verdict = _text(row.get("win_loss_draw") or row.get("h2h_verdict")).lower()
        aliases = {
            "ours": "win",
            "our_brand": "win",
            "target": "loss",
            "competitor": "loss",
            "tie": "draw",
        }
        verdict = aliases.get(verdict, verdict)
        return verdict if verdict in {"win", "draw", "loss"} else None
    return None


def success_metric_for_category(category: str) -> str:
    return {
        "NEUTRAL": "mention_rate",
        "BRAND_ONLY": "positive_rate_among_mentions",
        "COMP_ONLY": "surfaced_or_co_mentioned_rate",
        "H2H": "win_rate",
    }.get(category, "unknown")


def success_for_row(row: Dict, outcome: Optional[str] = None) -> Optional[bool]:
    """Return one canonical 05 category-card success observation.

    ``None`` means that the call is outside that metric's denominator.  In
    particular, BRAND_ONLY positive rate is defined only among mentioned calls.
    """
    category = _text(row.get("category_code") or row.get("category")).upper()
    outcome = outcome if outcome is not None else outcome_for_row(row)
    if outcome is None:
        return None
    if category == "NEUTRAL":
        return outcome != "absent"
    if category == "BRAND_ONLY":
        if outcome == "absent":
            return None
        return outcome == "positive"
    if category == "COMP_ONLY":
        return outcome in {"surfaced", "co_mentioned"}
    if category == "H2H":
        return outcome == "win"
    return None


def outcome_is_success(category: str, outcome: str) -> bool:
    if category == "NEUTRAL":
        return outcome != "absent"
    if category == "BRAND_ONLY":
        return outcome == "positive"
    if category == "COMP_ONLY":
        return outcome in {"surfaced", "co_mentioned"}
    if category == "H2H":
        return outcome == "win"
    return False


def _protocol_payload(row: Dict, *, include_prompt: bool) -> Dict[str, str]:
    payload = {
        "engine": _text(row.get("engine")).lower(),
        "model": _text(row.get("model_returned") or row.get("model_requested")) or "unknown",
        "execution_surface": _text(row.get("execution_surface")) or "legacy_unknown",
        "api_product": _text(row.get("api_product")) or "legacy_unknown",
        "search_policy": _text(row.get("search_policy")) or "unknown",
        "lang": _text(row.get("lang")).lower() or "unknown",
    }
    if include_prompt:
        payload["prompt_contract"] = (
            _text(row.get("prompt_input_sha256")) or _text(row.get("prompt_id"))
        )
    return payload


def protocol_signature(row: Dict, *, include_prompt: bool = True) -> str:
    payload = json.dumps(
        _protocol_payload(row, include_prompt=include_prompt),
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def _entropy(counts: Counter) -> Optional[float]:
    total = sum(counts.values())
    if total <= 0:
        return None
    value = -sum(
        (count / total) * math.log2(count / total)
        for count in counts.values()
        if count > 0
    )
    return round(value, 4)


def _stability_status(
    executed_n: int,
    valid_n: int,
    consistency: Optional[float],
) -> str:
    if executed_n < 2:
        return "not_repeated"
    if valid_n < MIN_STABILITY_RUNS:
        return "insufficient_valid_outcomes"
    if consistency is None:
        return "not_measured"
    if consistency >= 0.75:
        return "stable"
    if consistency >= 0.50:
        return "mixed"
    return "variable"


def _success_pattern(
    valid_n: int,
    consistency: Optional[float],
    success_rate: Optional[float],
    modal_outcome_success: Optional[bool],
) -> str:
    if valid_n < MIN_STABILITY_RUNS or consistency is None:
        return "not_measured"
    stable = consistency >= 0.75
    if stable and modal_outcome_success is not True:
        return "repeated_failure"
    if success_rate is None:
        return "not_measured"
    high_success = success_rate >= 0.50
    if high_success and stable:
        return "defend_strength"
    if high_success:
        return "fragile_success"
    if stable:
        return "repeated_failure"
    return "uncertain_failure"


def _domain(url: str) -> str:
    raw = _text(url)
    if not raw:
        return ""
    parsed = urlparse(raw if "://" in raw else f"https://{raw}")
    host = (parsed.hostname or "").lower()
    return host[4:] if host.startswith("www.") else host


def _raw_index(raw_records: Sequence[Dict]) -> Dict[Tuple[str, str, str], Dict]:
    """Index append-only raw records with the latest attempt winning per call."""
    out: Dict[Tuple[str, str, str], Dict] = {}
    for row in raw_records:
        key = _call_key(row)
        if key is not None:
            out[key] = row
    return out


def _citation_domains(row: Dict, raw: Optional[Dict]) -> Optional[set[str]]:
    status = _text(
        (raw or {}).get("citation_observation_status")
        or row.get("citation_observation_status")
    )
    if status != "observed":
        return None
    raw_observations = (raw or {}).get("source_observations") or []
    observations = [
        item
        for item in raw_observations
        if isinstance(item, dict)
        and _text(item.get("stage")) in FINAL_CITATION_STAGES
    ]
    domains = {_domain(item.get("url")) for item in observations}
    domains.discard("")
    has_stage_aware_contract = bool(
        _text((raw or {}).get("observation_contract_version"))
        or (raw is not None and "source_observations" in raw)
    )
    if has_stage_aware_contract:
        return domains
    legacy = {
        _domain(value)
        for value in _text(row.get("cited_domains")).replace(";", ",").split(",")
    }
    legacy.discard("")
    return legacy


def _pairwise_disagreement(values: Sequence[str]) -> Tuple[Optional[float], int]:
    pairs = list(combinations(values, 2))
    if not pairs:
        return None, 0
    disagreement = sum(1 for left, right in pairs if left != right)
    return round(disagreement / len(pairs), 4), len(pairs)


def _citation_pair_metrics(
    domain_sets: Sequence[Optional[set[str]]],
) -> Tuple[Optional[float], int, Optional[float], int]:
    observed = [value for value in domain_sets if value is not None]
    scores: List[float] = []
    for left, right in combinations(observed, 2):
        if not left and not right:
            continue
        union = left | right
        scores.append(len(left & right) / len(union) if union else 0.0)
    jaccard = round(mean(scores), 4) if scores else None
    if len(observed) < 2:
        presence_consistency = None
    else:
        presence = [bool(value) for value in observed]
        presence_consistency = round(
            max(presence.count(True), presence.count(False)) / len(presence),
            4,
        )
    return jaccard, len(scores), presence_consistency, len(observed)


def build_prompt_stability(
    rows: Sequence[Dict],
    raw_records: Sequence[Dict] = (),
) -> Tuple[List[Dict], Dict[str, int]]:
    unique_rows, dedupe_quality = dedupe_calls(rows)
    raw_by_call = _raw_index(raw_records)
    groups: Dict[Tuple[str, str, str], List[Dict]] = defaultdict(list)
    for row in unique_rows:
        prompt_id = _text(row.get("prompt_id"))
        engine = _text(row.get("engine")).lower()
        if prompt_id and engine:
            groups[(prompt_id, engine, protocol_signature(row))].append(row)

    results: List[Dict] = []
    excluded_total = 0
    unknown_outcome_total = 0
    unknown_contract_total = 0
    for (prompt_id, engine, signature), items in sorted(groups.items()):
        valid: List[Tuple[Dict, str, Optional[bool]]] = []
        excluded = 0
        unknown = 0
        unknown_contract = 0
        for row in items:
            row_state = _outcome_row_state(row)
            if row_state == "excluded":
                excluded += 1
                continue
            if row_state == "unknown_contract":
                unknown += 1
                unknown_contract += 1
                continue
            outcome = outcome_for_row(row)
            if outcome is None:
                unknown += 1
                continue
            success = success_for_row(row, outcome)
            valid.append((row, outcome, success))
        excluded_total += excluded
        unknown_outcome_total += unknown
        unknown_contract_total += unknown_contract
        counts = Counter(outcome for _row, outcome, _success in valid)
        executed_n = len(items)
        valid_n = len(valid)
        modal_outcome = ""
        modal_count = 0
        if counts:
            modal_outcome, modal_count = sorted(
                counts.items(), key=lambda item: (-item[1], item[0])
            )[0]
        consistency = round(modal_count / valid_n, 4) if valid_n else None
        success_observations = [
            success for _row, _outcome, success in valid if success is not None
        ]
        success_count = sum(1 for success in success_observations if success)
        success_denominator = len(success_observations)
        success_rate = (
            round(success_count / success_denominator, 4)
            if success_denominator
            else None
        )
        h2h_values = [
            outcome
            for row, outcome, _success in valid
            if _text(row.get("category_code")).upper() == "H2H"
        ]
        h2h_disagreement, h2h_pair_count = _pairwise_disagreement(h2h_values)
        citation_sets = [
            _citation_domains(row, raw_by_call.get(_call_key(row)))
            for row, _outcome, _success in valid
        ]
        citation_jaccard, citation_pair_count, citation_presence, citation_runs = (
            _citation_pair_metrics(citation_sets)
        )
        first = items[0]
        category = _text(first.get("category_code") or first.get("category")).upper()
        stability_status = _stability_status(executed_n, valid_n, consistency)
        measurement_status = (
            "measured"
            if stability_status in {"stable", "mixed", "variable"}
            else stability_status
        )
        modal_success = (
            outcome_is_success(category, modal_outcome) if modal_outcome else None
        )
        results.append({
            "prompt_id": prompt_id,
            "analysis_intent_id": _text(first.get("analysis_intent_id") or first.get("intent_id")),
            "category_code": category,
            "subcategory": _text(first.get("subcategory")),
            "engine": engine,
            "model": _text(first.get("model_returned") or first.get("model_requested")),
            "protocol_signature": signature,
            "lang": _text(first.get("lang")).lower(),
            "total_rows": len(items),
            "n_runs": executed_n,
            "executed_run_count": executed_n,
            "valid_outcome_count": valid_n,
            "excluded_rows": excluded,
            "unknown_outcome_rows": unknown,
            "unknown_contract_rows": unknown_contract,
            "modal_outcome": modal_outcome,
            "modal_count": modal_count,
            "consistency": consistency,
            "stability_status": stability_status,
            "measurement_status": measurement_status,
            "success_metric": success_metric_for_category(category),
            "success_count": success_count,
            "success_denominator": success_denominator,
            "success_rate": success_rate,
            "success_pattern": _success_pattern(
                valid_n,
                consistency,
                success_rate,
                modal_success,
            ),
            "outcome_entropy": _entropy(counts),
            "h2h_disagreement_rate": h2h_disagreement,
            "h2h_pair_count": h2h_pair_count,
            "citation_domain_jaccard": citation_jaccard,
            "citation_pair_count": citation_pair_count,
            "citation_presence_consistency": citation_presence,
            "citation_observed_runs": citation_runs,
        })
    return results, {
        **dedupe_quality,
        "excluded_rows": excluded_total,
        "unknown_outcome_rows": unknown_outcome_total,
        "unknown_contract_rows": unknown_contract_total,
    }


def build_formulation_agreement(rows: Sequence[Dict]) -> List[Dict]:
    unique_rows, _dedupe_quality = dedupe_calls(rows)
    groups: Dict[Tuple[str, str, str], List[Dict]] = defaultdict(list)
    for row in unique_rows:
        intent_id = _text(row.get("intent_id"))
        if not intent_id or _bool(row.get("intent_fallback_used")):
            continue
        category = _text(row.get("category_code")).upper()
        groups[(intent_id, category, protocol_signature(row, include_prompt=False))].append(row)

    output: List[Dict] = []
    for (intent_id, category, signature), items in sorted(groups.items()):
        by_prompt: Dict[str, List[Dict]] = defaultdict(list)
        for row in items:
            prompt_id = _text(row.get("prompt_id"))
            if prompt_id:
                by_prompt[prompt_id].append(row)
        if len(by_prompt) < 2:
            continue

        modal_by_prompt: Dict[str, str] = {}
        insufficient_variants = 0
        tied_variants = 0
        for prompt_id, prompt_rows in by_prompt.items():
            outcomes = [
                outcome
                for row in prompt_rows
                if _outcome_row_state(row) == "valid"
                for outcome in [outcome_for_row(row)]
                if outcome is not None
            ]
            if len(outcomes) < MIN_STABILITY_RUNS:
                insufficient_variants += 1
                continue
            counts = Counter(outcomes)
            modal_count = max(counts.values())
            modal_candidates = sorted(
                outcome for outcome, count in counts.items() if count == modal_count
            )
            if len(modal_candidates) != 1:
                tied_variants += 1
                continue
            modal_by_prompt[prompt_id] = modal_candidates[0]

        agreement: Optional[float] = None
        modal_outcome = ""
        modal_tied = False
        if len(modal_by_prompt) >= 2:
            counts = Counter(modal_by_prompt.values())
            modal_count = max(counts.values())
            modal_candidates = sorted(
                outcome for outcome, count in counts.items() if count == modal_count
            )
            modal_tied = len(modal_candidates) > 1
            modal_outcome = modal_candidates[0] if not modal_tied else ""
            agreement = round(modal_count / len(modal_by_prompt), 4)

        if len(modal_by_prompt) < 2:
            sample_guard = "insufficient_variant_coverage"
        elif tied_variants:
            sample_guard = "partial_tie_excluded"
        elif len(modal_by_prompt) < 3:
            sample_guard = "low_n"
        else:
            sample_guard = "sufficient"
        first = items[0]
        output.append({
            "intent_id": intent_id,
            "category_code": category,
            "subcategory": _text(first.get("subcategory")),
            "engine": _text(first.get("engine")).lower(),
            "model": _text(first.get("model_returned") or first.get("model_requested")),
            "protocol_signature": signature,
            "lang": _text(first.get("lang")).lower(),
            "candidate_variant_count": len(by_prompt),
            "variant_count": len(modal_by_prompt),
            "eligible_variant_count": len(modal_by_prompt),
            "insufficient_variant_count": insufficient_variants,
            "tied_variant_count": tied_variants,
            "candidate_prompt_ids": "; ".join(sorted(by_prompt)),
            "prompt_ids": "; ".join(sorted(modal_by_prompt)),
            "modal_outcome": modal_outcome,
            "modal_tied": modal_tied,
            "agreement": agreement,
            "sample_guard": sample_guard,
        })
    return output


def _prompt_contract_key(row: Dict) -> Tuple[str, str, str]:
    prompt_id = _text(row.get("prompt_id"))
    prompt_contract = _text(row.get("prompt_input_sha256")) or prompt_id
    lang = _text(row.get("lang")).lower() or "unknown"
    return prompt_id, prompt_contract, lang


def build_engine_agreement(rows: Sequence[Dict]) -> Dict:
    unique_rows, _dedupe_quality = dedupe_calls(rows)
    candidate_groups: Dict[Tuple[str, str, str, str], set[str]] = defaultdict(set)
    valid_groups: Dict[Tuple[str, str, str, str], Dict[str, str]] = defaultdict(dict)
    candidate_engines = set()
    excluded = 0
    for row in unique_rows:
        prompt_id, prompt_contract, lang = _prompt_contract_key(row)
        run_number = _run_key(row.get("run_number"))
        engine = _text(row.get("engine")).lower()
        if not prompt_id or not run_number or not engine:
            excluded += 1
            continue
        key = (prompt_id, prompt_contract, lang, run_number)
        candidate_groups[key].add(engine)
        candidate_engines.add(engine)
        if _outcome_row_state(row) != "valid":
            excluded += 1
            continue
        outcome = outcome_for_row(row)
        if outcome is None:
            excluded += 1
            continue
        valid_groups[key][engine] = outcome

    candidate_prompt_keys = {key[:3] for key in candidate_groups}
    common_group_keys = {
        key for key, engines in candidate_groups.items() if len(engines) >= 2
    }
    common_prompt_keys = {key[:3] for key in common_group_keys}
    by_prompt: Dict[Tuple[str, str, str], List[float]] = defaultdict(list)
    comparable_engines = set()
    comparable_groups = 0
    for key, outcomes_by_engine in valid_groups.items():
        if len(outcomes_by_engine) < 2:
            continue
        values = list(outcomes_by_engine.values())
        pairs = list(combinations(values, 2))
        if not pairs:
            continue
        comparable_groups += 1
        comparable_engines.update(outcomes_by_engine)
        agreement = sum(1 for left, right in pairs if left == right) / len(pairs)
        by_prompt[key[:3]].append(agreement)

    prompt_scores = [mean(scores) for scores in by_prompt.values() if scores]
    candidate_prompt_count = len(candidate_prompt_keys)
    candidate_run_groups = len(candidate_groups)
    comparable_prompt_count = len(prompt_scores)
    if not candidate_groups:
        status = "no_data"
    elif len(candidate_engines) < 2:
        status = "single_engine_only"
    elif not common_group_keys:
        status = "no_common_calls"
    elif not comparable_groups:
        status = "common_calls_unmeasurable"
    elif comparable_groups < candidate_run_groups:
        status = "partial_coverage"
    else:
        status = "measured"
    return {
        "status": status,
        "agreement": round(mean(prompt_scores), 4) if prompt_scores else None,
        "candidate_prompt_count": candidate_prompt_count,
        "candidate_prompt_run_groups": candidate_run_groups,
        "common_prompt_count": len(common_prompt_keys),
        "common_prompt_run_groups": len(common_group_keys),
        "comparable_prompt_count": comparable_prompt_count,
        "comparable_prompt_run_groups": comparable_groups,
        "prompt_coverage": (
            round(comparable_prompt_count / candidate_prompt_count, 4)
            if candidate_prompt_count
            else None
        ),
        "prompt_run_coverage": (
            round(comparable_groups / candidate_run_groups, 4)
            if candidate_run_groups
            else None
        ),
        "candidate_engine_count": len(candidate_engines),
        "candidate_engines": sorted(candidate_engines),
        "engine_count": len(comparable_engines),
        "engines": sorted(comparable_engines),
        "excluded_rows": excluded,
    }


def build_stability_outputs(
    rows: Sequence[Dict],
    raw_records: Sequence[Dict] = (),
) -> Tuple[List[Dict], List[Dict], Dict]:
    prompt_rows, data_quality = build_prompt_stability(rows, raw_records)
    formulation_rows = build_formulation_agreement(rows)
    measured = [row for row in prompt_rows if row["measurement_status"] == "measured"]
    repeatable = [row for row in prompt_rows if row["executed_run_count"] >= 2]
    repeated_unmeasurable = [
        row
        for row in repeatable
        if row["measurement_status"] != "measured"
    ]
    consistencies = [row["consistency"] for row in measured if row["consistency"] is not None]
    citation_scores = [
        row["citation_domain_jaccard"]
        for row in prompt_rows
        if row["citation_domain_jaccard"] is not None
    ]
    patterns = Counter(row["success_pattern"] for row in measured)
    success_metrics = Counter(row["success_metric"] for row in measured)
    formulation_measured = [
        row for row in formulation_rows if row.get("agreement") is not None
    ]
    digest = {
        "prompt_group_count": len(prompt_rows),
        "repeat_group_count": len(repeatable),
        "measured_group_count": len(measured),
        "repeated_unmeasurable_group_count": len(repeated_unmeasurable),
        "not_repeated_group_count": sum(
            1 for row in prompt_rows if row["executed_run_count"] < 2
        ),
        "mean_consistency": round(mean(consistencies), 4) if consistencies else None,
        "stable_group_count": sum(1 for row in measured if row["stability_status"] == "stable"),
        "mixed_group_count": sum(1 for row in measured if row["stability_status"] == "mixed"),
        "variable_group_count": sum(1 for row in measured if row["stability_status"] == "variable"),
        "success_patterns": dict(sorted(patterns.items())),
        "success_metrics": dict(sorted(success_metrics.items())),
        "citation_domain_jaccard": (
            round(mean(citation_scores), 4) if citation_scores else None
        ),
        "citation_comparable_group_count": len(citation_scores),
        "engine_agreement": build_engine_agreement(rows),
        "formulation_group_count": len(formulation_rows),
        "formulation_measured_group_count": len(formulation_measured),
        "data_quality": data_quality,
    }
    return prompt_rows, formulation_rows, digest
