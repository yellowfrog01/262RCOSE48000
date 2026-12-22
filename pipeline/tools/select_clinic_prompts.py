#!/usr/bin/env python3
"""병원 측정 질문 30개 선별 — 02 가 만든 후보(약 60개)에서 측정에 쓸 것만 남긴다.

    python pipeline/tools/select_clinic_prompts.py --brand <brand_config.json 또는 폴더>

행은 고치지 않고 고르기만 한다(모든 컬럼·prompt_id 유지). 고른 뒤 prompts.csv 와
prompt_generation_report.json 을 함께 다시 써서 promptgen.artifacts.generation_cache_hit 계약
(sha·행 수·스키마 일치)을 지킨다 — 그래서 02 를 다시 돌려도 캐시 적중이라 재과금·재생성이 없다.
후보 원본은 prompts_history/prompts_pool.csv 에 남는다.

표준 라이브러리만 쓴다. promptgen 의 생성 모듈을 import 하면 config.py·anthropic 까지 끌려오므로
표준 라이브러리만 쓰는 promptgen.clinic(병원 질문 규칙)만 가져온다 — 02 생성 검사와 같은 규칙으로 거른다.

선별 규칙(시범 QA B6~B13):
  · 질문 1개 단위 규칙(clinic.row_violations)에 걸린 후보는 고르지 않는다.
  · 토큰 자카드로 비슷한 질문은 먼저 나온 하나만 남긴다.
  · 나이 언급·'강남구' 같은 행정구역 언급은 각각 전체의 20% 이하.
  · 대표 시술·가까운 역/동네는 각각 20% 이상(후보에 있으면 같은 유형 안에서 바꿔 끼운다).
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
from collections import Counter
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

_PIPELINE_DIR = str(Path(__file__).resolve().parents[1])
if _PIPELINE_DIR not in sys.path:
    sys.path.insert(0, _PIPELINE_DIR)

from promptgen import clinic as rules  # noqa: E402  (표준 라이브러리만 쓰는 규칙 모듈)

CLINIC_MIX: Dict[str, int] = {"NEUTRAL": 20, "BRAND_ONLY": 4, "COMP_ONLY": 4, "H2H": 2}
BACKFILL_CATEGORY = "NEUTRAL"
DIVERSITY_FIELDS = ("value_axis", "target_competitor", "subcategory", "location_tier")
AGE_SHARE_MAX = 0.2        # 나이 언급 질문 상한(근거 있는 나이여도)
DISTRICT_SHARE_MAX = 0.2   # '강남구' 같은 행정구역 이름 언급 상한
FOCUS_SHARE_MIN = 0.2      # 대표 시술 / 가까운 역·동네 하한(각각)

Row = Dict[str, Any]


class SelectionError(RuntimeError):
    """후보가 모자라 정해진 개수를 채울 수 없다. 모자란 채로 측정하지 않는다."""


def normalize_text(text: Any) -> str:
    return re.sub(r"[\W_]+", "", str(text or "").lower())


def _dedupe(rows: List[Row]) -> Tuple[List[Tuple[int, Row]], int]:
    seen = set()
    kept: List[Tuple[int, Row]] = []
    duplicates = 0
    for index, row in enumerate(rows):
        key = normalize_text(row.get("prompt_text"))
        if not key:
            continue
        if key in seen:
            duplicates += 1
            continue
        seen.add(key)
        kept.append((index, row))
    return kept, duplicates


class _Caps:
    """나이·행정구역 언급 상한. 고를 때 넘기는 후보는 다른 후보가 없을 때만 뽑힌다."""

    def __init__(self, wanted: int, district_terms: List[str]):
        self.limits = {
            "age": int(wanted * AGE_SHARE_MAX),
            "district": int(wanted * DISTRICT_SHARE_MAX),
        }
        self.district_terms = [t for t in district_terms if t]
        self.used: Counter = Counter()

    def kinds(self, row: Row) -> List[str]:
        text = str(row.get("prompt_text") or "")
        out = []
        if rules.mentioned_ages(text):
            out.append("age")
        if self.district_terms and any(term in text for term in self.district_terms):
            out.append("district")
        return out

    def over(self, row: Row) -> int:
        return int(any(self.used[k] >= self.limits[k] for k in self.kinds(row)))

    def take(self, row: Row) -> None:
        for kind in self.kinds(row):
            self.used[kind] += 1

    def give_back(self, row: Row) -> None:
        for kind in self.kinds(row):
            self.used[kind] -= 1


def _pick(
    candidates: List[Tuple[int, Row]], count: int, used: Dict[str, Counter], caps: Optional[_Caps] = None,
) -> List[Tuple[int, Row]]:
    """상한을 넘기지 않는 후보 → 가장 덜 나온 축 → 경쟁사 → 세부유형 → 지역 순으로 고른다. 동률은 원래 순서."""
    remaining = list(candidates)
    picked: List[Tuple[int, Row]] = []
    while remaining and len(picked) < count:
        best = min(
            remaining,
            key=lambda item: (
                caps.over(item[1]) if caps else 0,
                *(used[f][str(item[1].get(f) or "")] for f in DIVERSITY_FIELDS),
                item[0],
            ),
        )
        remaining.remove(best)
        picked.append(best)
        if caps:
            caps.take(best[1])
        for field in DIVERSITY_FIELDS:
            used[field][str(best[1].get(field) or "")] += 1
    return picked


def _district_terms(brand: Dict[str, Any]) -> List[str]:
    """location_tiers 의 '서울 강남구' → '강남구'. 사람이 실제로 쓰는 '강남'은 상한 대상이 아니다."""
    terms = []
    for tier in brand.get("location_tiers") or []:
        if not isinstance(tier, dict):
            continue
        words = str(tier.get("name") or "").split()
        if words and re.search(r"(구|군|시)$", words[-1]) and len(words[-1]) >= 2:
            terms.append(words[-1])
    return list(dict.fromkeys(terms))


def _rule_filter(
    candidates: List[Tuple[int, Row]], brand: Dict[str, Any],
) -> Tuple[List[Tuple[int, Row]], Counter, int]:
    """질문 1개 단위 규칙 + 토큰 자카드 유사 중복. 걸린 후보는 빼고 사유를 센다."""
    ages = rules.allowed_ages(brand)
    stop = rules.category_stopwords(brand)
    reasons: Counter = Counter()
    kept: List[Tuple[int, Row]] = []
    seen: List[frozenset] = []
    near = 0
    for index, row in candidates:
        found = rules.row_violations(
            str(row.get("prompt_text") or ""),
            category_code=str(row.get("category_code") or ""),
            subcategory=str(row.get("subcategory") or ""),
            lang=str(row.get("lang") or "ko"),
            ages=ages,
        )
        if found:
            reasons.update(found)
            continue
        if rules.is_near_duplicate(str(row.get("prompt_text") or ""), seen, extra_stop=stop):
            near += 1
            continue
        seen.append(rules.content_tokens(str(row.get("prompt_text") or ""), stop))
        kept.append((index, row))
    return kept, reasons, near


def _enforce_focus(
    chosen: List[Tuple[int, Row]],
    pool: List[Tuple[int, Row]],
    focus: Dict[str, List[List[str]]],
    minimum: int,
    caps: _Caps,
) -> Dict[str, Dict[str, int]]:
    """대표 시술·가까운 역이 minimum 개 미만이면 같은 유형 안에서 안 쓴 후보와 바꿔 끼운다(유형 수 유지)."""
    coverage: Dict[str, Dict[str, int]] = {}
    protected: List[List[str]] = []
    for kind in ("treatments", "places"):
        groups = focus.get(kind) or []
        if not groups:
            continue
        protected = protected + groups

        def hits(item: Tuple[int, Row], g=groups) -> bool:
            return rules.mentions_any(str(item[1].get("prompt_text") or ""), g)

        count = sum(1 for item in chosen if hits(item))
        while count < minimum:
            taken = {index for index, _ in chosen}
            incoming = next(
                (item for item in pool if item[0] not in taken and hits(item) and not caps.over(item[1])),
                None,
            )
            if incoming is None:
                break
            code = str(incoming[1].get("category_code") or "").strip().upper()
            outgoing = next(
                (
                    item for item in reversed(chosen)
                    if str(item[1].get("category_code") or "").strip().upper() == code
                    and not rules.mentions_any(str(item[1].get("prompt_text") or ""), protected)
                ),
                None,
            )
            if outgoing is None:
                pool = [item for item in pool if item is not incoming]
                continue
            chosen.remove(outgoing)
            caps.give_back(outgoing[1])
            chosen.append(incoming)
            caps.take(incoming[1])
            count += 1
        coverage[kind] = {"count": count, "min": minimum}
    return coverage


def select_with_report(
    rows: List[Row], *, mix: Dict[str, int] = CLINIC_MIX, brand: Optional[Dict[str, Any]] = None,
) -> Tuple[List[Row], Dict[str, Any]]:
    brand = brand or {}
    wanted = sum(mix.values())
    exact, duplicates = _dedupe(rows)
    candidates, rule_rejections, near_duplicates = _rule_filter(exact, brand)
    by_category: Dict[str, List[Tuple[int, Row]]] = {}
    for item in candidates:
        by_category.setdefault(str(item[1].get("category_code") or "").strip().upper(), []).append(item)

    caps = _Caps(wanted, _district_terms(brand))
    chosen: List[Tuple[int, Row]] = []
    neutral_used: Dict[str, Counter] = {field: Counter() for field in DIVERSITY_FIELDS}
    shortages: Dict[str, int] = {}
    for code, count in mix.items():
        used = neutral_used if code == BACKFILL_CATEGORY else {field: Counter() for field in DIVERSITY_FIELDS}
        picked = _pick(by_category.get(code, []), count, used, caps)
        chosen.extend(picked)
        if len(picked) < count:
            shortages[code] = count - len(picked)

    # 모자란 유형(경쟁사 0곳이면 H2H·COMP_ONLY 전부)은 중립에서 채운다. 중립 자신의 부족은 메울 곳이 없다.
    backfilled: Dict[str, int] = {}
    taken = {index for index, _ in chosen}
    spare = [item for item in by_category.get(BACKFILL_CATEGORY, []) if item[0] not in taken]
    for code, shortage in shortages.items():
        if code == BACKFILL_CATEGORY:
            continue
        extra = _pick(spare, shortage, neutral_used, caps)
        if extra:
            backfilled[code] = len(extra)
            chosen.extend(extra)
            spare = [item for item in spare if item not in extra]

    focus = rules.clinic_focus(brand)
    coverage = _enforce_focus(chosen, candidates, focus, rules.focus_min_count(wanted, FOCUS_SHARE_MIN), caps)

    chosen.sort(key=lambda item: item[0])
    selected = [row for _, row in chosen]
    report = {
        "mix": dict(mix),
        "total": len(selected),
        "pool_row_count": len(rows),
        "duplicates_removed": duplicates,
        "near_duplicates_removed": near_duplicates,
        "rule_rejections": dict(rule_rejections),
        "selected_category_counts": dict(Counter(str(r.get("category_code") or "").strip().upper() for r in selected)),
        "backfilled": backfilled,
        "shortfall": wanted - len(selected),
        "age_rows": sum(1 for r in selected if rules.mentioned_ages(str(r.get("prompt_text") or ""))),
        "district_rows": sum(1 for r in selected if "district" in caps.kinds(r)),
        "focus_coverage": coverage,
        "focus_shortfall": {k: v["min"] - v["count"] for k, v in coverage.items() if v["count"] < v["min"]},
    }
    return selected, report


def select_prompts(
    rows: List[Row], *, mix: Dict[str, int] = CLINIC_MIX, brand: Optional[Dict[str, Any]] = None,
) -> List[Row]:
    return select_with_report(rows, mix=mix, brand=brand)[0]


def _read_rows(path: Path) -> Tuple[List[str], List[Row]]:
    with path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        return list(reader.fieldnames or []), list(reader)


def _staged_path(target: Path) -> Path:
    fd, name = tempfile.mkstemp(prefix=f".{target.name}.", dir=str(target.parent))
    os.close(fd)
    return Path(name)


def rewrite_brand_prompts(brand_dir: Path, *, mix: Dict[str, int] = CLINIC_MIX) -> Dict[str, Any]:
    """prompts.csv 를 고른 행으로 바꾸고 리포트를 맞춘다. 채우지 못하면 아무것도 건드리지 않는다."""
    brand_dir = Path(brand_dir)
    prompts_file = brand_dir / "prompts.csv"
    report_file = brand_dir / "prompt_generation_report.json"
    report = json.loads(report_file.read_text(encoding="utf-8"))
    fieldnames, rows = _read_rows(prompts_file)

    # 이미 고른 파일이면 그대로 둔다(재시도). 후보 수 기록과 후보 원본을 30개로 덮어쓰지 않기 위함이다.
    if (
        isinstance(report.get("clinic_selection"), dict)
        and report.get("prompts_sha256") == hashlib.sha256(prompts_file.read_bytes()).hexdigest()
    ):
        return report

    config_file = brand_dir / "brand_config.json"
    brand = json.loads(config_file.read_text(encoding="utf-8")) if config_file.exists() else {}
    selected, selection = select_with_report(rows, mix=mix, brand=brand)
    wanted = sum(mix.values())
    if len(selected) != wanted:
        raise SelectionError(f"질문 후보가 모자람: {len(selected)}/{wanted} ({selection})")

    staged_prompts = _staged_path(prompts_file)
    staged_report = _staged_path(report_file)
    try:
        with staged_prompts.open("w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=fieldnames, quoting=csv.QUOTE_ALL)
            writer.writeheader()
            writer.writerows(selected)
        category_counts = selection["selected_category_counts"]
        report.update({
            "total_prompts": len(selected),
            "prompts_row_count": len(selected),
            "prompts_sha256": hashlib.sha256(staged_prompts.read_bytes()).hexdigest(),
            "prompts_schema": fieldnames,
            "category_counts": category_counts,
            "base_category_counts": category_counts,
            "value_axis_counts": dict(Counter(str(r.get("value_axis") or "") for r in selected)),
            "language_counts": dict(Counter(str(r.get("lang") or "") for r in selected)),
            "clinic_selection": selection,
        })
        staged_report.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

        history = brand_dir / "prompts_history"
        history.mkdir(exist_ok=True)
        shutil.copy2(prompts_file, history / "prompts_pool.csv")
        os.replace(staged_prompts, prompts_file)
        os.replace(staged_report, report_file)
    finally:
        staged_prompts.unlink(missing_ok=True)
        staged_report.unlink(missing_ok=True)
    return report


def main(argv: List[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="병원 측정 질문 30개 선별")
    parser.add_argument("--brand", required=True, help="brand_config.json 또는 브랜드 폴더")
    args = parser.parse_args(argv)
    brand = Path(args.brand)
    brand_dir = brand if brand.is_dir() else brand.parent
    try:
        report = rewrite_brand_prompts(brand_dir)
    except (SelectionError, OSError, ValueError) as exc:
        print(f"선별 실패: {exc}", file=sys.stderr)
        return 1
    selection = report["clinic_selection"]
    print(f"질문 선별 완료: {selection['total']}개 (후보 {selection['pool_row_count']}개) {selection['selected_category_counts']}")
    if selection["backfilled"]:
        print(f"  경고: 부족한 유형을 중립으로 대체 {selection['backfilled']}")
    if selection.get("rule_rejections") or selection.get("near_duplicates_removed"):
        print(f"  규칙으로 제외 {selection.get('rule_rejections')}, 비슷한 질문 제외 {selection.get('near_duplicates_removed')}")
    if selection.get("focus_shortfall"):
        print(f"  경고: 대표 시술·가까운 역 질문 부족 {selection['focus_shortfall']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
