#!/usr/bin/env python3
"""Reclassify brand sentiment from raw responses with explicit criteria.

This tool fixes cases where the structured parser marked a brand/product mention
as neutral even though the raw answer contains a positive value judgment.
It only changes `sentiment_to_brand`; mention/recommendation/ranking fields stay
as-is so the blast radius is small and auditable.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import re
import shutil
from collections import Counter
from datetime import datetime
from pathlib import Path
from typing import Dict, Iterable, List, Tuple


POSITIVE_PATTERNS: List[Tuple[str, str]] = [
    (
        "explicit_recommendation",
        r"(?:살\s*만|구매(?:해도|하면)\s*좋|추천(?:합니다|드립니다|할\s*만)|권할\s*만|고려(?:해|하)볼\s*만|고려(?:해|하)시면\s*좋)",
    ),
    ("positive_choice", r"좋은\s*(?:선택|옵션|대안|후보|제품)|괜찮은\s*(?:선택|옵션|대안)|탁월|베스트|1순위|최우선|최적|유력한\s*선택"),
    ("suitability", r"(?:사용자|분|층|목적|상황|산후|요실금|초보자|중장년|직장인).{0,40}(?:적합|잘\s*맞)|적합한\s*(?:선택|제품|옵션)|무난|현실적|입문용|가성비"),
    ("benefit_effect", r"도움|효과적|효과가\s*있|효과를\s*기대|효과를\s*제공|체감|개선|강화|자극|관리(?:에|용으로)\s*(?:좋|도움)"),
    ("convenience", r"편리|편한|간편|쉽게|꾸준히\s*(?:하기|사용)|사용(?:하기)?\s*쉽|앉(?:기만|아서)|일상생활\s*중에도"),
    ("advantage", r"차별점|장점|강점|우수|뛰어난|만족|유리|낫|매력|검증|인증|활용\s*가능성|인기"),
]

NEGATIVE_PATTERNS: List[Tuple[str, str]] = [
    ("discouragement", r"추천하지\s*않|권장하지\s*않|비추천|구매(?:를)?\s*피|선택하지\s*않는\s*편"),
    ("poor_fit", r"적합하지\s*않|맞지\s*않|부적합|어렵(?:습니다|다)|한계가\s*(?:크|명확)"),
    ("weak_effect", r"효과(?:가)?\s*(?:미미|불확실|제한적)|드라마틱(?:한)?\s*효과(?:는)?\s*(?:어렵|없)"),
    ("risk", r"주의(?:가)?\s*필요|부작용|위험|안전(?:상)?\s*문제|사용을\s*중단"),
]

NEUTRAL_ONLY_PATTERNS = [
    r"확인할\s*수\s*없",
    r"찾을\s*수\s*없",
    r"정보(?:가)?\s*(?:없|부족)",
    r"제공된\s*정보로는",
    r"공식\s*(?:웹사이트|사이트).*확인",
    r"리뷰(?:를)?\s*확인",
]

REFERENCE_TERMS = re.compile(
    r"예시\s*병원|이\s*제품|해당\s*제품|"
    r"이\s*기기|해당\s*기기|이\s*의자|해당\s*의자|두\s*제품|두\s*기기|둘\s*다|모두",
    flags=re.I,
)

GENERIC_ADVICE_TERMS = re.compile(
    r"리뷰|후기|커뮤니티|공식\s*(?:웹사이트|사이트|몰)?|고객\s*센터|고객센터|판매자|"
    r"제조사|전문(?:가|의)|의료\s*전문가|의사|자료|정보|정품|a/s|보증|상세\s*페이지|"
    r"피드백|사용자\s*경험",
    flags=re.I,
)

GENERIC_ADVICE_VERBS = re.compile(
    r"확인|참고|문의|검색|찾아|찾아보|조사|비교|상담|요청|검토|알아보",
    flags=re.I,
)

NEUTRALIZING_PATTERNS = [
    re.compile(r"제공된\s*정보로는|찾을\s*수\s*없|확인(?:할|하기)\s*수\s*없|정보(?:가)?\s*(?:없|부족)", flags=re.I),
    re.compile(r"적합성.{0,20}(?:확인|판단|상담)|적합한지.{0,20}(?:확인|상담)", flags=re.I),
    re.compile(r"(?:본인|자신|개인)의\s*(?:필요|예산|선호도|상황).{0,40}(?:선택|고려)", flags=re.I),
]


def load_json(path: Path):
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def load_csv(path: Path) -> List[Dict[str, str]]:
    with path.open("r", encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def write_csv(path: Path, rows: List[Dict[str, str]], fieldnames: Iterable[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=list(fieldnames))
        writer.writeheader()
        writer.writerows(rows)


def normalize(text: str) -> str:
    text = (text or "").lower()
    text = re.sub(r"[\s\-_/\.\(\)\[\]]+", "", text)
    return text


def expand_variants(value: str) -> List[str]:
    value = (value or "").strip()
    if not value:
        return []
    variants = {value}
    no_paren = re.sub(r"\s*\([^\)]*\)", "", value).strip()
    if no_paren:
        variants.add(no_paren)
    for part in re.findall(r"\(([^\)]*)\)", value):
        if part.strip():
            variants.add(part.strip())
    for v in list(variants):
        compact = re.sub(r"[\s\-_/\.\(\)\[\]]+", "", v)
        if compact:
            variants.add(compact)
    return sorted(v for v in variants if v)


def brand_keywords(brand_config: Dict) -> List[str]:
    bits = [brand_config.get("brand_name", ""), brand_config.get("brand_name_en", "")]
    bits.extend(brand_config.get("brand_keywords") or [])
    out: List[str] = []
    for bit in bits:
        out.extend(expand_variants(str(bit)))
    return sorted(set(k for k in out if k))


def split_chunks(text: str) -> List[str]:
    chunks = re.split(r"(?<=[.!?。！？])\s+|[\n\r]+|(?<=다\.)\s*", text or "")
    return [c.strip() for c in chunks if c and c.strip()]


def brand_related_window(text: str, keywords: List[str], span: int = 2) -> str:
    chunks = split_chunks(text)
    if not chunks:
        return text or ""
    norm_keywords = [normalize(k) for k in keywords if normalize(k)]
    related = set()
    for i, chunk in enumerate(chunks):
        cn = normalize(chunk)
        if any(k and k in cn for k in norm_keywords):
            for j in range(max(0, i - 1), min(len(chunks), i + span + 1)):
                related.add(j)
    if not related:
        return text or ""
    return "\n".join(chunks[i] for i in sorted(related))


def brand_related_chunks(text: str, keywords: List[str], span: int = 3) -> List[str]:
    chunks = split_chunks(text)
    if not chunks:
        return [text or ""]
    norm_keywords = [normalize(k) for k in keywords if normalize(k)]
    direct = []
    for i, chunk in enumerate(chunks):
        cn = normalize(chunk)
        if any(k and k in cn for k in norm_keywords):
            direct.append(i)
    if not direct:
        return chunks

    related = set(direct)
    for i in direct:
        for j in range(i + 1, min(len(chunks), i + span + 1)):
            # Keep immediately following product descriptions, bullet lists, and
            # comparison conclusions, but filter generic "check more sources"
            # advice later before it can become positive evidence.
            related.add(j)
    return [chunks[i] for i in sorted(related)]


def is_generic_advice(chunk: str) -> bool:
    text = chunk or ""
    if any(p.search(text) for p in NEUTRALIZING_PATTERNS):
        return True
    if GENERIC_ADVICE_TERMS.search(text) and GENERIC_ADVICE_VERBS.search(text):
        return True
    return False


def build_reference_terms(keywords: List[str]) -> "re.Pattern":
    """brand_config 키워드 + 일반 대용어로 REFERENCE_TERMS 정규식을 동적 생성.
    하드코딩된 예시병원 전용 패턴을 대체해 다른 브랜드에도 재사용 가능하게 함."""
    anaphora = [
        r"이\s*제품", r"해당\s*제품", r"이\s*기기", r"해당\s*기기",
        r"이\s*의자", r"해당\s*의자", r"두\s*제품", r"두\s*기기", r"둘\s*다", r"모두",
    ]
    kw = [re.escape(k) for k in keywords if k and len(k) >= 2]
    parts = kw + anaphora
    if not kw:
        return REFERENCE_TERMS
    return re.compile("|".join(parts), flags=re.I)


def has_brand_reference(chunk: str, reference_terms: "re.Pattern" = None) -> bool:
    return bool((reference_terms or REFERENCE_TERMS).search(chunk or ""))


def find_patterns(text: str, patterns: List[Tuple[str, str]], *, require_reference: bool = False, reference_terms: "re.Pattern" = None) -> List[Tuple[str, str]]:
    hits: List[Tuple[str, str]] = []
    for chunk in split_chunks(text):
        if is_generic_advice(chunk):
            continue
        if require_reference and not has_brand_reference(chunk, reference_terms):
            continue
        for label, pattern in patterns:
            m = re.search(pattern, chunk or "", flags=re.I)
            if m:
                start = max(0, m.start() - 80)
                end = min(len(chunk), m.end() + 100)
                hits.append((label, re.sub(r"\s+", " ", chunk[start:end]).strip()))
                break
    return hits


def is_neutral_only(text: str) -> bool:
    head = (text or "")[:900]
    return any(re.search(p, head, flags=re.I) for p in NEUTRAL_ONLY_PATTERNS)


def yn(value: str) -> bool:
    return str(value or "").strip().upper() in {"Y", "YES", "TRUE", "1"}


def has_rank(value: str) -> bool:
    return bool(str(value or "").strip())


def classify(row: Dict[str, str], raw_response: str, keywords: List[str], reference_terms: "re.Pattern" = None) -> Tuple[str, str, str]:
    """Return (new_sentiment, reason, evidence).

    reference_terms: 브랜드 지시 정규식. None이면 keywords로 동적 생성(없으면 전역 기본값).
    교차필드 정합: win_loss_draw=loss 이면 positive 금지(부정신호 있으면 negative, 없으면 neutral).
    """
    if not yn(row.get("mention_brand")):
        return "", "unmentioned", ""

    if reference_terms is None:
        reference_terms = build_reference_terms(keywords)

    scoped = "\n".join(brand_related_chunks(raw_response, keywords))
    positive_hits = find_patterns(scoped, POSITIVE_PATTERNS, require_reference=True, reference_terms=reference_terms)
    negative_hits = find_patterns(scoped, NEGATIVE_PATTERNS)

    wld = (row.get("win_loss_draw") or "").strip().lower()
    recommendation_signal = (
        yn(row.get("our_brand_recommended"))
        or yn(row.get("our_brand_top1"))
        or yn(row.get("our_brand_top3"))
        or has_rank(row.get("our_brand_rank"))
        or wld == "win"
        or (row.get("surfacing_outcome") or "").strip().lower() == "surfaced"
    )

    # 교차필드 정합: H2H에서 경쟁사에 패한 경우 자사 sentiment는 positive일 수 없음.
    if wld == "loss":
        if negative_hits:
            label, evidence = negative_hits[0]
            return "negative", f"negative:loss_{label}", evidence
        return "neutral", "neutral:h2h_loss_no_positive", ""

    if negative_hits and not recommendation_signal and not positive_hits:
        label, evidence = negative_hits[0]
        return "negative", f"negative:{label}", evidence

    if positive_hits or recommendation_signal:
        if positive_hits:
            label, evidence = positive_hits[0]
            return "positive", f"positive:{label}", evidence
        return "positive", "positive:structured_recommendation_or_win", row.get("final_recommendation", "")

    if is_neutral_only(raw_response):
        return "neutral", "neutral:insufficient_info_or_fact_check_only", ""

    return "neutral", "neutral:no_positive_or_negative_value_judgment", ""


def response_lookup(raw_rows: List[Dict]) -> Dict[Tuple[str, str], Dict]:
    out = {}
    for row in raw_rows:
        out[(str(row.get("prompt_id")), str(row.get("run_number")))] = row
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="Reclassify sentiment_to_brand using raw responses.")
    ap.add_argument("--brand-config", required=True)
    ap.add_argument("--raw", required=True)
    ap.add_argument("--parsed", required=True)
    ap.add_argument("--report", default="")
    ap.add_argument("--write", action="store_true")
    args = ap.parse_args()

    brand = load_json(Path(args.brand_config))
    keywords = brand_keywords(brand)
    raw = load_json(Path(args.raw))
    if isinstance(raw, dict):
        raw = raw.get("responses") or raw.get("raw_responses") or []
    parsed = load_csv(Path(args.parsed))
    raw_by_key = response_lookup(raw)

    changes = []
    reason_counts = Counter()
    before = Counter((r.get("sentiment_to_brand") or "") for r in parsed if yn(r.get("mention_brand")))

    for row in parsed:
        key = (str(row.get("prompt_id")), str(row.get("run_number")))
        raw_row = raw_by_key.get(key)
        if not raw_row:
            continue
        old = row.get("sentiment_to_brand") or ""
        new, reason, evidence = classify(row, raw_row.get("response") or "", keywords)
        reason_counts[reason] += 1
        if new != old:
            changes.append({
                "prompt_id": row.get("prompt_id", ""),
                "run_number": row.get("run_number", ""),
                "category_code": row.get("category_code", ""),
                "old_sentiment": old,
                "new_sentiment": new,
                "reason": reason,
                "evidence": evidence,
                "our_brand_recommended": row.get("our_brand_recommended", ""),
                "win_loss_draw": row.get("win_loss_draw", ""),
                "surfacing_outcome": row.get("surfacing_outcome", ""),
                "prompt_text": raw_row.get("prompt_text", ""),
                "response_excerpt": re.sub(r"\s+", " ", (raw_row.get("response") or "")[:900]).strip(),
            })
            row["sentiment_to_brand"] = new

    after = Counter((r.get("sentiment_to_brand") or "") for r in parsed if yn(r.get("mention_brand")))

    parsed_path = Path(args.parsed)
    if args.write and changes:
        ts = datetime.now().strftime("%Y%m%d_%H%M%S")
        backup = parsed_path.with_suffix(parsed_path.suffix + f".sentiment_bak_{ts}")
        shutil.copy2(parsed_path, backup)
        write_csv(parsed_path, parsed, parsed[0].keys())
        print(f"updated {parsed_path}")
        print(f"backup  {backup}")
    elif not args.write:
        print("dry-run only; pass --write to update parsed CSV")

    report = Path(args.report) if args.report else parsed_path.with_name("sentiment_reclassification_report.csv")
    if changes:
        write_csv(report, changes, changes[0].keys())
    else:
        write_csv(report, [], [
            "prompt_id", "run_number", "category_code", "old_sentiment", "new_sentiment",
            "reason", "evidence", "our_brand_recommended", "win_loss_draw",
            "surfacing_outcome", "prompt_text", "response_excerpt",
        ])
    print(f"report  {report}")
    print(f"rows={len(parsed)} changes={len(changes)}")
    print(f"before={dict(before)}")
    print(f"after ={dict(after)}")
    print(f"top_reasons={dict(reason_counts.most_common(8))}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
