#!/usr/bin/env python3
"""Supabase prompts 테이블을 brands/<slug>/prompts.csv 실행 캐시로 내보낸다."""

from __future__ import annotations

import argparse
import csv
import sys
from pathlib import Path
from typing import Any, Dict, List, Tuple

PIPELINE_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = PIPELINE_DIR.parent

if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
from common.paths import clinic_data_dir  # noqa: E402
if str(PIPELINE_DIR) not in sys.path:
    sys.path.insert(0, str(PIPELINE_DIR))

from _brandcfg import _normalize_supabase_url, _supabase_settings  # noqa: E402

if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
from common.registry import lang_from_prompt_id  # noqa: E402

DEFAULT_PROMPT_CSV_COLUMNS = [
    "prompt_id",
    "category_code",
    "category",
    "subcategory",
    "prompt_text",
    "target_competitor",
    "persona",
    "formulation",
    "intent_id",
    "intent_source",
    "source_volume",
    "is_longtail",
    "lang",
    "raw_text",
    "funnel_stage",
    "value_score",
    "emotion_tags",
]

PROMPT_INTENT_CSV_COLUMNS = [
    "intent_id",
    "intent_source",
    "source_volume",
    "is_longtail",
    "lang",
    "value_axis",
]

CATEGORY_LABELS = {
    "NEUTRAL": "중립",
    "H2H": "직접 비교",
    "COMP_ONLY": "경쟁사 대안",
    "BRAND_ONLY": "브랜드 지명",
    "REASSURANCE": "브랜드 구매 확신",
}


def fail(message: str) -> None:
    print(f"error: {message}", file=sys.stderr)
    raise SystemExit(1)


def resolve_brand_dir(arg: str) -> Tuple[str, Path]:
    p = Path(arg)
    if not p.is_absolute():
        p = (Path.cwd() / p).resolve()
    if p.suffix.lower() == ".csv":
        return p.parent.name, p.parent
    if p.is_file():
        return p.parent.name, p.parent
    if p.is_dir():
        return p.name, p
    slug_dir = clinic_data_dir() / arg
    return arg, slug_dir


def existing_header(path: Path) -> List[str]:
    if not path.exists():
        return []
    with path.open("r", encoding="utf-8-sig", newline="") as f:
        try:
            row = next(csv.reader(f))
        except StopIteration:
            return []
    return [str(col).strip() for col in row if str(col).strip()]


def prompt_lang(prompt_id: str) -> str:
    # 정본: common/registry.json (-ES 등 모든 등록 언어 접미사 인식)
    return lang_from_prompt_id(prompt_id)


def prompt_csv_columns(header: List[str]) -> List[str]:
    columns = list(header or DEFAULT_PROMPT_CSV_COLUMNS)
    for column in PROMPT_INTENT_CSV_COLUMNS:
        if column not in columns:
            columns.append(column)
    return columns


def csv_bool(value: Any) -> str:
    if isinstance(value, bool):
        return "T" if value else "F"
    return "T" if str(value or "").strip().lower() in {"1", "t", "true", "y", "yes"} else "F"


def row_value(row: Dict[str, Any], column: str) -> str:
    if column == "category":
        value = row.get("category")
        if value:
            return str(value)
        return CATEGORY_LABELS.get(str(row.get("category_code") or ""), "")
    if column == "is_longtail":
        return csv_bool(row.get(column))
    if column == "lang":
        return str(row.get(column) or prompt_lang(str(row.get("prompt_id") or "")))
    value = row.get(column)
    return "" if value is None else str(value)


def fetch_prompts(brand_slug: str, supabase_url: str, supabase_key: str) -> List[Dict[str, Any]]:
    import requests

    resp = requests.get(
        f"{_normalize_supabase_url(supabase_url)}/rest/v1/prompts",
        headers={
            "apikey": supabase_key,
            "Authorization": f"Bearer {supabase_key}",
        },
        params={
            "brand_slug": f"eq.{brand_slug}",
            "active": "eq.true",
            "order": "prompt_id.asc",
            # Explicit intent columns make an unapplied 0012 migration fail
            # here, before an execution cache can silently lose the contract.
            "select": (
                "id,brand_slug,prompt_id,category_code,category,subcategory,"
                "prompt_text,target_competitor,persona,change_note,active,"
                "created_at,updated_at,intent_id,intent_source,source_volume,"
                "is_longtail,lang,value_axis"
            ),
        },
        timeout=15,
    )
    if resp.status_code >= 400:
        fail(f"prompts 조회 실패: HTTP {resp.status_code} {resp.text[:500]}")
    data = resp.json()
    return data if isinstance(data, list) else []


def main() -> None:
    parser = argparse.ArgumentParser(description="Supabase prompts -> prompts.csv export")
    parser.add_argument("--brand", required=True, help="브랜드 slug, 디렉터리, 또는 prompts.csv 경로")
    parser.add_argument("--force", action="store_true", help="Supabase prompts 0행이어도 prompts.csv 덮어쓰기 허용")
    parser.add_argument("--dry-run", action="store_true", help="파일을 쓰지 않고 내보낼 행 수와 경로만 출력")
    args = parser.parse_args()

    supabase_url, supabase_key = _supabase_settings()
    if not (supabase_url and supabase_key):
        fail("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 미설정")

    brand_slug, brand_dir = resolve_brand_dir(args.brand)
    prompts_path = brand_dir / "prompts.csv"
    columns = prompt_csv_columns(existing_header(prompts_path))
    prompts = fetch_prompts(brand_slug, supabase_url, supabase_key)
    if not prompts and not args.force:
        fail(
            f"{brand_slug}: Supabase prompts active=true 0행입니다. prompts.csv 덮어쓰기를 거부합니다. "
            "dashboard/scripts/prompts-sync.ts --import 이후 재실행하거나 --force를 사용하세요."
        )

    if args.dry_run:
        print(f"would export {len(prompts)} active prompts -> {prompts_path}")
        return

    brand_dir.mkdir(parents=True, exist_ok=True)
    with prompts_path.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(
            f,
            fieldnames=columns,
            quoting=csv.QUOTE_ALL,
            lineterminator="\n",
        )
        writer.writeheader()
        for prompt in prompts:
            writer.writerow({col: row_value(prompt, col) for col in columns})

    print(f"exported {len(prompts)} active prompts -> {prompts_path}")


if __name__ == "__main__":
    main()
