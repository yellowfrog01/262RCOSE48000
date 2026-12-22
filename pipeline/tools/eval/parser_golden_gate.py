#!/usr/bin/env python3
"""Parser golden-set gate.

Scores an already-generated parser result JSON/CSV against the redesign golden
expectations. This does not call LLM APIs; run parser_model_eval.py (or an
equivalent parse job) first, then point this script at the output.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import re
import sys
from pathlib import Path
from typing import Any, Dict, Iterable, List, Tuple


ROOT = Path(__file__).resolve().parents[3]
DEFAULT_EXPECTED = ROOT / "docs/parse_pipeline_redesign/golden_expected.json"
DEFAULT_BASELINE = ROOT / "docs/parse_pipeline_redesign/parsed_slim_routed.csv"

FIELD_ALIASES = {
    "our_brand_mentioned": ["our_brand_mentioned", "mention_brand"],
    "our_brand_sentiment": ["our_brand_sentiment", "sentiment_to_brand"],
}


def norm_brand(value: str) -> str:
    return re.sub(r"[\s\-_·.,/()[\]'\"“”‘’]+", "", (value or "").lower())


def split_list(value: Any) -> List[str]:
    if value is None:
        return []
    if isinstance(value, list):
        return [str(v).strip() for v in value if str(v).strip()]
    return [v.strip() for v in str(value).split(";") if v.strip()]


def load_rows(path: Path) -> List[Dict[str, Any]]:
    if not path.exists():
        raise FileNotFoundError(path)
    if path.suffix.lower() == ".csv":
        with path.open("r", encoding="utf-8-sig", newline="") as f:
            return list(csv.DictReader(f))
    with path.open("r", encoding="utf-8") as f:
        data = json.load(f)
    if isinstance(data, dict) and isinstance(data.get("rows"), list):
        return data["rows"]
    if not isinstance(data, list):
        raise ValueError(f"{path} must contain a JSON list, CSV, or dict.rows")
    return data


def row_key(row: Dict[str, Any]) -> str:
    if row.get("_key"):
        return str(row["_key"])
    prompt_id = row.get("prompt_id") or row.get("_prompt_id")
    run_number = row.get("run_number") or row.get("_run_number") or 1
    return f"{prompt_id}#{run_number}"


def normalize_brand_key(value: Any) -> str:
    return re.sub(r"[\s\-_·.,/()[\]'\"“”‘’]+", "", str(value or "").lower())


def normalize_row(row: Dict[str, Any]) -> Dict[str, Any]:
    out = dict(row)
    top1 = str(out.get("top1_brand") or "").strip()
    target = str(out.get("target_competitor") or "").strip()
    if (
        str(out.get("category_code") or "") == "COMP_ONLY"
        and top1
        and target
        and normalize_brand_key(top1) == normalize_brand_key(target)
    ):
        out["top1_brand"] = ""
    return out


def by_key(rows: Iterable[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    return {row_key(row): normalize_row(row) for row in rows if row_key(row) and not row.get("_error")}


def get_field(row: Dict[str, Any], field: str) -> Any:
    for key in FIELD_ALIASES.get(field, [field]):
        if key in row:
            return row.get(key)
    return None


def equal_value(field: str, actual: Any, expected: Any) -> bool:
    if field.endswith("_brand") or field in {"top1_brand"}:
        return norm_brand(str(actual or "")) == norm_brand(str(expected or ""))
    return str(actual or "") == str(expected or "")


def check_expected_cases(rows: Dict[str, Dict[str, Any]], expected: Dict[str, Any]) -> List[str]:
    failures: List[str] = []
    for case in expected.get("cases", []):
        keys = case.get("keys") or [case.get("key")]
        keys = [k for k in keys if k]
        checks = case.get("expect") or {}
        for key in keys:
            row = rows.get(key)
            if not row:
                failures.append(f"{key}: result row missing")
                continue
            for field, expected_value in checks.items():
                if field.endswith("_min"):
                    base_field = field[:-4]
                    actual_set = {norm_brand(v) for v in split_list(get_field(row, base_field))}
                    missing = [
                        v for v in expected_value
                        if norm_brand(v) not in actual_set
                    ]
                    if missing:
                        failures.append(f"{key}.{base_field}: missing minimum brands {missing}")
                    continue
                actual = get_field(row, field)
                if not equal_value(field, actual, expected_value):
                    failures.append(f"{key}.{field}: expected {expected_value!r}, got {actual!r}")
    return failures


def score_core_gate(
    candidate: Dict[str, Dict[str, Any]],
    baseline: Dict[str, Dict[str, Any]],
    fields: List[str],
) -> Tuple[float, int, int, List[str]]:
    matched = 0
    total = 0
    failures: List[str] = []
    for key in sorted(set(candidate) & set(baseline)):
        for field in fields:
            total += 1
            actual = get_field(candidate[key], field)
            expected = get_field(baseline[key], field)
            if equal_value(field, actual, expected):
                matched += 1
            else:
                failures.append(f"{key}.{field}: baseline {expected!r}, got {actual!r}")
    score = matched / total if total else 0.0
    return score, matched, total, failures


def resolve_result_path(args: argparse.Namespace) -> Path:
    if args.result:
        return Path(args.result)
    return Path(args.results_dir) / f"{args.model}_run{args.run}.json"


def main() -> int:
    ap = argparse.ArgumentParser(description="Check parser results against golden expectations")
    ap.add_argument("--result", help="Parser output JSON/CSV to score")
    ap.add_argument("--results-dir", default="/tmp/parser_eval")
    ap.add_argument("--model", default="claude-haiku-4-5")
    ap.add_argument("--run", default="1")
    ap.add_argument("--expected", default=str(DEFAULT_EXPECTED))
    ap.add_argument("--baseline", default=str(DEFAULT_BASELINE))
    ap.add_argument("--max-core-failures", type=int, default=20)
    args = ap.parse_args()

    result_path = resolve_result_path(args)
    expected_path = Path(args.expected)
    baseline_path = Path(args.baseline)

    expected = json.loads(expected_path.read_text(encoding="utf-8"))
    candidate = by_key(load_rows(result_path))
    baseline = by_key(load_rows(baseline_path))

    failures = check_expected_cases(candidate, expected)
    gate = expected.get("core_fields_gate") or {}
    fields = gate.get("fields") or []
    min_score = float(gate.get("min_agreement_vs_baseline") or 0.98)
    score, matched, total, core_failures = score_core_gate(candidate, baseline, fields)
    if score < min_score:
        failures.append(
            f"core gate: {score:.2%} agreement ({matched}/{total}), required {min_score:.2%}"
        )
        failures.extend(core_failures[: args.max_core_failures])

    print(f"result: {result_path}")
    print(f"expected cases: {len(expected.get('cases', []))}")
    print(f"core agreement: {score:.2%} ({matched}/{total})")

    if failures:
        print("\nFAIL")
        for item in failures:
            print(f"- {item}")
        return 1

    print("\nPASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
