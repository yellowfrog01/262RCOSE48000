#!/usr/bin/env python3
"""Supabase effective config를 brands/<slug>/brand_config.json 캐시로 내보낸다."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Dict

PIPELINE_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = PIPELINE_DIR.parent

if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
from common.paths import clinic_data_dir  # noqa: E402
if str(PIPELINE_DIR) not in sys.path:
    sys.path.insert(0, str(PIPELINE_DIR))

from _brandcfg import _supabase_settings, load_brand_config  # noqa: E402

GENERATED_MARKER = "supabase에서 생성됨 - 손편집 금지, pipeline/tools/export_brand_config.py로 재생성"


def fail(message: str) -> None:
    print(f"error: {message}", file=sys.stderr)
    raise SystemExit(1)


def resolve_brand_config(arg: str) -> Path:
    p = Path(arg)
    if not p.is_absolute():
        p = (Path.cwd() / p).resolve()
    if p.is_dir():
        p = p / "brand_config.json"
    if p.is_file():
        return p

    slug_path = clinic_data_dir() / arg / "brand_config.json"
    if slug_path.is_file():
        return slug_path
    fail(f"brand_config.json을 찾을 수 없습니다: {arg}")


def public_config(config: Dict[str, Any]) -> Dict[str, Any]:
    body = {k: v for k, v in config.items() if not k.startswith("_")}
    generated = {"_generated": GENERATED_MARKER}
    generated.update(body)
    return generated


def has_text(value: Any) -> bool:
    return bool(str(value or "").strip())


def has_items(value: Any) -> bool:
    return isinstance(value, list) and any(str(item or "").strip() for item in value)


def is_db_skeleton(config: Dict[str, Any]) -> bool:
    sources = config.get("_config_sources") or {}
    if sources.get("mode") != "db" or sources.get("brand") != "db":
        return False
    if sources.get("skeleton_db"):
        return True
    return not (
        has_text(config.get("brand_url"))
        or has_items(config.get("brand_keywords"))
        or has_items(config.get("domains"))
        or has_items(config.get("official_domains"))
        or has_text(config.get("product_category"))
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Supabase effective brand_config export")
    parser.add_argument("--brand", required=True, help="브랜드 slug, 디렉터리, 또는 brand_config.json 경로")
    parser.add_argument("--force", action="store_true", help="DB 뼈대 상태에서도 brand_config.json 덮어쓰기 허용")
    parser.add_argument("--dry-run", action="store_true", help="파일을 쓰지 않고 내보낼 경로와 소스만 출력")
    args = parser.parse_args()

    supabase_url, supabase_key = _supabase_settings()
    if not (supabase_url and supabase_key):
        fail("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 미설정")

    path = resolve_brand_config(args.brand)
    config = load_brand_config(str(path))
    if is_db_skeleton(config) and not args.force:
        fail(
            "Supabase brands 행이 뼈대 상태입니다. brand_config.json 덮어쓰기를 거부합니다. "
            "dashboard/scripts/brands-seed.ts 및 competitors/prompts import 후 재실행하거나 --force를 사용하세요."
        )
    sources = config.get("_config_sources") or {}
    if args.dry_run:
        print(
            f"would export {path} "
            f"(brand={sources.get('brand', '-')}, competitors={sources.get('competitors', '-')})"
        )
        return
    path.write_text(
        json.dumps(public_config(config), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(
        f"exported {path} "
        f"(brand={sources.get('brand', '-')}, competitors={sources.get('competitors', '-')})"
    )


if __name__ == "__main__":
    main()
