#!/usr/bin/env python3
"""Rebuild canonical multi-engine result views and dashboard aggregates.

The canonical per-run files are:
  - parsed_results.csv      (all engines, with engine/model columns)
  - raw_responses.json      (all engines, with engine/model fields)

Engine-specific files remain supported for parsing and debugging:
  - parsed_results_<engine>.csv
  - raw_<engine>.json

For dashboard compatibility this script refreshes only primary, all, and
dashboard_<single-engine> directories. Arbitrary engine combinations are not
materialized.
"""

from __future__ import annotations

import argparse
import csv
import json
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Tuple


_REPO_ROOT = str(Path(__file__).resolve().parents[2])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)
from common.registry import ENGINES as _REGISTRY_ENGINES  # noqa: E402

# 정본: common/registry.json (rufus 등 브라우저 수집 엔진 포함 — parsed_results_<engine>.csv 가 있으면 뷰를 만든다)
ENGINE_ORDER = list(_REGISTRY_ENGINES)
MODEL_FIELDS = ["engine", "model_requested", "model_returned"]


def read_csv(path: Path) -> Tuple[List[str], List[Dict[str, str]]]:
    with path.open(newline="", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        return reader.fieldnames or [], list(reader)


def write_csv(path: Path, fieldnames: List[str], rows: Iterable[Dict[str, str]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)


def ordered_fieldnames(fieldnames: List[str]) -> List[str]:
    rest = [f for f in fieldnames if f not in MODEL_FIELDS]
    return MODEL_FIELDS + rest


def load_raw(path: Path) -> List[Dict]:
    if not path.exists():
        return []
    with path.open(encoding="utf-8") as f:
        data = json.load(f)
    return data if isinstance(data, list) else []


def write_raw(path: Path, rows: List[Dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        json.dump(rows, f, ensure_ascii=False, indent=2)


def fill_model_columns(results_dir: Path, engine: str) -> Tuple[List[str], List[Dict[str, str]], List[Dict]]:
    parsed_path = results_dir / f"parsed_results_{engine}.csv"
    raw_path = results_dir / f"raw_{engine}.json"
    if not parsed_path.exists():
        return [], [], []

    fieldnames, rows = read_csv(parsed_path)
    raw_rows = load_raw(raw_path)
    raw_by_key = {
        (str(r.get("prompt_id", "")), str(r.get("run_number", ""))): r
        for r in raw_rows
    }
    for row in rows:
        raw = raw_by_key.get((row.get("prompt_id", ""), str(row.get("run_number", ""))), {})
        row["engine"] = row.get("engine") or raw.get("engine") or engine
        row["model_requested"] = row.get("model_requested") or raw.get("model_requested") or ""
        row["model_returned"] = row.get("model_returned") or raw.get("model_returned") or ""

    fieldnames = ordered_fieldnames(fieldnames)
    write_csv(parsed_path, fieldnames, rows)
    return fieldnames, rows, raw_rows


def mtime(path: Path) -> float:
    try:
        return path.stat().st_mtime
    except FileNotFoundError:
        return 0.0


def raw_by_engine_from_canonical(results_dir: Path) -> Dict[str, List[Dict]]:
    raw_rows = load_raw(results_dir / "raw_responses.json") or load_raw(results_dir / "raw_all.json")
    out: Dict[str, List[Dict]] = {}
    for row in raw_rows:
        engine = str(row.get("engine", "")).strip().lower()
        if engine:
            out.setdefault(engine, []).append(row)
    for engine in ENGINE_ORDER:
        if engine not in out:
            rows = load_raw(results_dir / f"raw_{engine}.json")
            if rows:
                out[engine] = rows
    return out


def selected_run_raw_paths(results_dir: Path) -> Dict[str, Path]:
    latest_path = results_dir / "latest_run.txt"
    if not latest_path.exists():
        return {}
    run_id = latest_path.read_text(encoding="utf-8").strip()
    run_dir = results_dir / "runs" / run_id
    manifest_path = run_dir / "manifest.json"
    if not manifest_path.exists():
        return {}
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    artifacts = manifest.get("artifacts") or {}
    declared = artifacts.get("raw_by_engine") if isinstance(artifacts, dict) else {}
    declared = declared if isinstance(declared, dict) else {}
    paths: Dict[str, Path] = {}
    for engine in ENGINE_ORDER:
        relative = str(declared.get(engine) or f"raw_{engine}.json").strip()
        if not relative or Path(relative).is_absolute() or ".." in Path(relative).parts:
            continue
        path = run_dir / relative
        if path.is_file():
            paths[engine] = path
    return paths


def split_fresh_canonical(
    results_dir: Path,
) -> Tuple[List[str], Dict[str, List[Dict[str, str]]], Dict[str, List[Dict]]] | None:
    """Use parsed_results.csv as the source of truth when it is fresher than engine CSVs.

    This prevents a freshly reparsed canonical CSV from being overwritten by stale
    parsed_results_<engine>.csv files during dashboard rebuilds.
    """
    canonical = results_dir / "parsed_results.csv"
    if not canonical.exists():
        return None
    engine_paths = [results_dir / f"parsed_results_{engine}.csv" for engine in ENGINE_ORDER]
    newest_engine = max((mtime(path) for path in engine_paths), default=0.0)
    if mtime(canonical) + 0.001 < newest_engine:
        return None

    fieldnames, rows = read_csv(canonical)
    if not rows or "engine" not in fieldnames:
        return None

    fieldnames = ordered_fieldnames(fieldnames)
    parsed_by_engine: Dict[str, List[Dict[str, str]]] = {}
    for row in rows:
        engine = str(row.get("engine", "")).strip().lower()
        if engine in ENGINE_ORDER:
            parsed_by_engine.setdefault(engine, []).append(row)
    if not parsed_by_engine:
        return None

    for engine, engine_rows in parsed_by_engine.items():
        write_csv(results_dir / f"parsed_results_{engine}.csv", fieldnames, engine_rows)

    return fieldnames, parsed_by_engine, raw_by_engine_from_canonical(results_dir)


def run_step(args: List[str]) -> None:
    subprocess.run(args, check=True)


def manifest_primary_engine(results_dir: Path) -> str:
    latest_path = results_dir / "latest_run.txt"
    if not latest_path.exists():
        return ""
    run_id = latest_path.read_text(encoding="utf-8").strip()
    manifest_path = results_dir / "runs" / run_id / "manifest.json"
    if not manifest_path.exists():
        return ""
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return ""
    return str(manifest.get("primary_engine") or "").strip().lower()


def run_dashboard_scope(
    *,
    root: Path,
    brand_config: Path,
    parsed_path: Path,
    raw_path: Path,
    dashboard_dir: Path,
    skip_ranking: bool,
    legacy_claude_fallback: bool,
    legacy_cache: Optional[str],
) -> None:
    run_step([
        sys.executable,
        str(root / "pipeline/05_aggregate_dashboard.py"),
        "--brand",
        str(brand_config),
        "--parsed",
        str(parsed_path),
        "--raw",
        str(raw_path),
        "--output-dir",
        str(dashboard_dir),
    ])
    if skip_ranking:
        return
    ranking_args = [
        sys.executable,
        str(root / "pipeline/06_brand_ranking.py"),
        "--brand",
        str(brand_config),
        "--raw",
        str(raw_path),
        "--parsed",
        str(parsed_path),
        "--output-dir",
        str(dashboard_dir),
    ]
    if legacy_claude_fallback:
        ranking_args.append("--legacy-claude-fallback")
    if legacy_cache:
        ranking_args.extend(["--legacy-cache", legacy_cache])
    run_step(ranking_args)


def copy_dashboard(source: Path, destination: Path) -> None:
    if source.resolve() == destination.resolve():
        return
    destination.mkdir(parents=True, exist_ok=True)
    shutil.copytree(source, destination, dirs_exist_ok=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Rebuild multi-engine result/dashboard views")
    parser.add_argument("--brand", required=True, help="brands/<slug>/brand_config.json")
    parser.add_argument(
        "--skip-dashboard",
        action="store_true",
        help="Only rebuild raw/parsed canonical CSV/JSON views",
    )
    parser.add_argument(
        "--skip-ranking",
        action="store_true",
        help="Do not refresh neutral/comp-only brand ranking JSONs",
    )
    parser.add_argument("--primary-engine", choices=ENGINE_ORDER, help="manifest primary_engine override")
    parser.add_argument(
        "--legacy-claude-fallback",
        action="store_true",
        help="legacy parsed schema에서만 06의 cached Claude fallback 허용",
    )
    parser.add_argument("--legacy-cache", help="06 legacy Claude cache JSON 경로")
    args = parser.parse_args()

    root = Path(__file__).resolve().parents[2]
    brand_config = Path(args.brand)
    if not brand_config.is_absolute():
        brand_config = root / brand_config
    results_dir = brand_config.parent / "results"
    run_raw_paths = selected_run_raw_paths(results_dir)

    parsed_by_engine: Dict[str, List[Dict[str, str]]] = {}
    raw_by_engine: Dict[str, List[Dict]] = {}
    base_fieldnames: List[str] = []

    canonical_source = split_fresh_canonical(results_dir)
    if canonical_source:
        base_fieldnames, parsed_by_engine, raw_by_engine = canonical_source
        print("Using fresh parsed_results.csv as canonical source; refreshed engine CSVs from it.")
    else:
        for engine in ENGINE_ORDER:
            fields, parsed_rows, raw_rows = fill_model_columns(results_dir, engine)
            if parsed_rows:
                parsed_by_engine[engine] = parsed_rows
                raw_by_engine[engine] = raw_rows
                if not base_fieldnames:
                    base_fieldnames = fields

    for engine, path in run_raw_paths.items():
        if engine in parsed_by_engine:
            raw_by_engine[engine] = load_raw(path)

    available_engines = [engine for engine in ENGINE_ORDER if engine in parsed_by_engine]
    if not available_engines:
        raise SystemExit(f"No engine-specific parsed rows found in {results_dir}")

    all_parsed_rows = [row for engine in available_engines for row in parsed_by_engine[engine]]
    all_raw_rows = [row for engine in available_engines for row in raw_by_engine.get(engine, [])]
    write_csv(results_dir / "parsed_results_all.csv", base_fieldnames, all_parsed_rows)
    write_raw(results_dir / "raw_all.json", all_raw_rows)

    if (results_dir / "parsed_results_all.csv").exists():
        fields, rows = read_csv(results_dir / "parsed_results_all.csv")
        write_csv(results_dir / "parsed_results.csv", fields, rows)
    if (results_dir / "raw_all.json").exists():
        write_raw(results_dir / "raw_responses.json", load_raw(results_dir / "raw_all.json"))

    if not args.skip_dashboard:
        for engine in available_engines:
            run_dashboard_scope(
                root=root,
                brand_config=brand_config,
                parsed_path=results_dir / f"parsed_results_{engine}.csv",
                raw_path=run_raw_paths.get(engine, results_dir / f"raw_{engine}.json"),
                dashboard_dir=results_dir / f"dashboard_{engine}",
                skip_ranking=args.skip_ranking,
                legacy_claude_fallback=args.legacy_claude_fallback,
                legacy_cache=args.legacy_cache,
            )

        if len(available_engines) > 1:
            run_dashboard_scope(
                root=root,
                brand_config=brand_config,
                parsed_path=results_dir / "parsed_results_all.csv",
                raw_path=results_dir / "raw_all.json",
                dashboard_dir=results_dir / "dashboard_all",
                skip_ranking=args.skip_ranking,
                legacy_claude_fallback=args.legacy_claude_fallback,
                legacy_cache=args.legacy_cache,
            )
        else:
            copy_dashboard(results_dir / f"dashboard_{available_engines[0]}", results_dir / "dashboard_all")

        primary_engine = args.primary_engine or manifest_primary_engine(results_dir)
        if primary_engine not in available_engines:
            primary_engine = available_engines[0]
            print(f"primary_engine unavailable; using {primary_engine}")
        copy_dashboard(results_dir / f"dashboard_{primary_engine}", results_dir / "dashboard")

    print(
        f"Rebuilt primary/all/{len(available_engines)} single-engine view(s) in {results_dir}; "
        "combination views were not materialized."
    )


if __name__ == "__main__":
    main()
