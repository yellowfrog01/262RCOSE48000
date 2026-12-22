"""promptgen.report — 프롬프트 품질 리포트(build_prompt_quality_report) — 토큰 검사·카테고리/축 집계·근사중복 쌍.

02_generate_prompts.py 에서 분리(동작 불변). 엔트리포인트·main 은 02 에 남아 있다.
"""

from collections import Counter, defaultdict
from datetime import datetime, timezone
from typing import Dict, List, Optional

from .brand_inputs import _char_bigrams, contains_any, NEAR_DUP_JACCARD, normalize_for_match
from .language import passes_question_form


def strict_brand_tokens_for_report(brand: Dict) -> List[str]:
    """품질 리포트용 보수적 브랜드명 토큰.

    생성 필터는 brand_keywords까지 넓게 보지만, 리포트에서는 일반 제품어가
    오탐되지 않도록 자사명/영문명/명시 alias만 검사한다.
    """
    tokens = [brand.get("brand_name", "") or "", brand.get("brand_name_en", "") or ""]
    aliases = brand.get("brand_aliases") or brand.get("strict_brand_aliases") or []
    tokens.extend(str(x) for x in aliases if x)
    return [t for t in tokens if t and len(str(t).strip()) >= 2]


def strict_competitor_tokens_for_report(competitors: List[Dict]) -> List[str]:
    tokens = []
    for c in competitors:
        name = str(c.get("name", "") or "").strip()
        if name:
            tokens.append(name)
    return tokens


def target_competitor_tokens_for_report(target_competitor: str, competitors: List[Dict]) -> List[str]:
    tokens = [target_competitor] if target_competitor else []
    target_key = normalize_for_match(target_competitor)
    for c in competitors:
        if normalize_for_match(c.get("name", "")) == target_key:
            tokens.extend(c.get("tokens") or [])
            tokens.extend(c.get("keywords") or [])
            break
    return [t for t in dict.fromkeys(str(x).strip() for x in tokens if x) if len(t) >= 2]


def counter_to_plain(counter: Counter) -> Dict[str, int]:
    return {str(k): int(v) for k, v in counter.items()}


def nested_counter_to_plain(data: Dict[str, Counter]) -> Dict[str, Dict[str, int]]:
    return {str(k): counter_to_plain(v) for k, v in data.items()}


def near_duplicate_pairs(rows: List[Dict], threshold: float = NEAR_DUP_JACCARD, limit: int = 50) -> List[Dict]:
    pairs: List[Dict] = []
    grams = []
    for row in rows:
        grams.append(_char_bigrams(row.get("prompt_text", "")))
    for i in range(len(rows)):
        for j in range(i + 1, len(rows)):
            union = len(grams[i] | grams[j])
            score = (len(grams[i] & grams[j]) / union) if union else 0.0
            if score >= threshold:
                pairs.append({
                    "prompt_id_a": rows[i].get("prompt_id", ""),
                    "prompt_id_b": rows[j].get("prompt_id", ""),
                    "similarity": round(score, 3),
                    "prompt_a": rows[i].get("prompt_text", ""),
                    "prompt_b": rows[j].get("prompt_text", ""),
                })
                if len(pairs) >= limit:
                    return pairs
    return pairs


def build_prompt_quality_report(
    *,
    rows: List[Dict],
    brand: Dict,
    competitors: List[Dict],
    targets: Dict[str, int],
    source_plan: Dict,
    base_languages: Optional[List[str]] = None,
) -> Dict:
    allowed_base = [l.lower() for l in (base_languages or ["ko"])] or ["ko"]
    category_counts: Counter = Counter(r.get("category_code", "") for r in rows)
    base_category_counts: Counter = Counter(
        r.get("category_code", "")
        for r in rows
        if str(r.get("lang") or "ko").strip().lower() in allowed_base
    )
    language_counts: Counter = Counter(str(r.get("lang") or "ko").strip().lower() for r in rows)
    language_counts_by_category: Dict[str, Counter] = defaultdict(Counter)
    for r in rows:
        language_counts_by_category[str(r.get("category_code") or "")][
            str(r.get("lang") or "ko").strip().lower()
        ] += 1
    source_counts: Dict[str, Counter] = defaultdict(Counter)
    subcategory_counts: Dict[str, Counter] = defaultdict(Counter)
    source_by_subcategory: Dict[str, Counter] = defaultdict(Counter)
    exact_seen: Dict[str, Dict] = {}
    exact_duplicates: List[Dict] = []
    warnings: List[Dict] = []

    brand_report_tokens = strict_brand_tokens_for_report(brand)
    comp_report_tokens = strict_competitor_tokens_for_report(competitors)

    def add_warning(row: Dict, issue: str, detail: str = "") -> None:
        warnings.append({
            "prompt_id": row.get("prompt_id", ""),
            "category_code": row.get("category_code", ""),
            "subcategory": row.get("subcategory", ""),
            "intent_source": row.get("intent_source", ""),
            "issue": issue,
            "detail": detail,
            "prompt_text": row.get("prompt_text", ""),
        })

    for row in rows:
        category = row.get("category_code", "")
        subcategory = row.get("subcategory", "") or "(blank)"
        source = row.get("intent_source", "") or "(blank)"
        prompt = row.get("prompt_text", "")
        source_counts[category][source] += 1
        subcategory_counts[category][subcategory] += 1
        source_by_subcategory[f"{category}/{subcategory}"][source] += 1

        key = normalize_for_match(prompt)
        if key in exact_seen:
            exact_duplicates.append({
                "prompt_id_a": exact_seen[key].get("prompt_id", ""),
                "prompt_id_b": row.get("prompt_id", ""),
                "prompt_text": prompt,
            })
            add_warning(row, "exact_duplicate", f"same_as={exact_seen[key].get('prompt_id', '')}")
        elif key:
            exact_seen[key] = row

        if len(prompt) < 15:
            add_warning(row, "too_short", f"length={len(prompt)}")
        if len(prompt) > 140:
            add_warning(row, "too_long", f"length={len(prompt)}")
        if not passes_question_form(prompt):
            add_warning(row, "not_question_form")

        has_brand = contains_any(prompt, brand_report_tokens)
        has_any_comp = contains_any(prompt, comp_report_tokens)
        target_comp = str(row.get("target_competitor", "") or "")
        target_tokens = target_competitor_tokens_for_report(target_comp, competitors)
        has_target_comp = contains_any(prompt, target_tokens) if target_tokens else False

        if category == "NEUTRAL" and (has_brand or has_any_comp):
            add_warning(row, "neutral_mentions_brand_or_competitor")
        elif category == "H2H":
            if not has_brand:
                add_warning(row, "h2h_missing_own_brand")
            if target_comp and not has_target_comp:
                add_warning(row, "h2h_missing_target_competitor", target_comp)
        elif category == "COMP_ONLY":
            if has_brand:
                add_warning(row, "comp_only_mentions_own_brand")
            if target_comp and not has_target_comp:
                add_warning(row, "comp_only_missing_target_competitor", target_comp)
        elif category == "BRAND_ONLY":
            if not has_brand:
                add_warning(row, "brand_only_missing_own_brand")
            if has_any_comp:
                add_warning(row, "brand_only_mentions_competitor")

    near_dups = near_duplicate_pairs(rows)
    for pair in near_dups:
        warnings.append({
            "prompt_id": pair["prompt_id_b"],
            "category_code": "",
            "subcategory": "",
            "intent_source": "",
            "issue": "near_duplicate",
            "detail": f"similar_to={pair['prompt_id_a']}, similarity={pair['similarity']}",
            "prompt_text": pair["prompt_b"],
        })

    target_compliance = {}
    for code, target in targets.items():
        # Translations are additive audit rows, not substitutes for a missing
        # Korean source prompt.  Compliance is therefore always base-only.
        actual = int(base_category_counts.get(code, 0))
        target_compliance[code] = {
            "target": int(target),
            "actual": actual,
            "delta": actual - int(target),
            "ok": actual >= int(target),
        }

    issue_counts = Counter(w["issue"] for w in warnings)
    return {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "brand_slug": brand.get("brand_slug", ""),
        "brand_name": brand.get("brand_name", ""),
        "total_prompts": len(rows),
        "target_compliance": target_compliance,
        "category_counts": counter_to_plain(category_counts),
        "value_axis_counts": counter_to_plain(
            Counter(str(r.get("value_axis") or "") for r in rows)
        ),
        "base_category_counts": counter_to_plain(base_category_counts),
        "base_languages": allowed_base,
        "language_counts": counter_to_plain(language_counts),
        "language_counts_by_category": nested_counter_to_plain(language_counts_by_category),
        "source_counts_by_category": nested_counter_to_plain(source_counts),
        "subcategory_counts_by_category": nested_counter_to_plain(subcategory_counts),
        "source_counts_by_category_subcategory": nested_counter_to_plain(source_by_subcategory),
        "source_plan": source_plan,
        "quality": {
            "warning_count": len(warnings),
            "issue_counts": counter_to_plain(issue_counts),
            "exact_duplicate_count": len(exact_duplicates),
            "near_duplicate_count": len(near_dups),
        },
        "exact_duplicates": exact_duplicates,
        "near_duplicates": near_dups,
        "warnings": warnings,
    }

