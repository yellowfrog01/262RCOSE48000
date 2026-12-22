"""GEO run directories and derived views: run ids, raw_all materialization,
per-engine parsed views, canonical result/dashboard aliases."""

from __future__ import annotations

import csv
import glob
import json
import os
import re
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Sequence, Tuple

from audit_pipeline.parsed_contract import _validate_parsed_output
from audit_pipeline.state import (
    _atomic_copy,
    _atomic_write_csv,
    _atomic_write_json,
    _sha256_file,
    _sync_tree,
)
from pipeline.run_paths import resolve_run_dir


def _new_run_id(runs_dir: str, slug: str) -> str:
    safe_slug = re.sub(r"[^a-z0-9_-]+", "-", slug.lower()).strip("-_")[:48] or "brand"
    base = f"{datetime.now().strftime('%Y%m%d-%H%M%S-%f')}-{safe_slug}"
    candidate, n = base, 2
    while os.path.exists(os.path.join(runs_dir, candidate)):
        candidate = f"{base}-{n}"
        n += 1
    return candidate


def _resolve_latest_run_id(results_dir: str) -> str:
    runs_dir = os.path.join(results_dir, "runs")
    pointer = os.path.join(results_dir, "latest_run.txt")
    if os.path.isfile(pointer):
        try:
            value = Path(pointer).read_text(encoding="utf-8").strip()
            if resolve_run_dir(runs_dir, value, require_directory=True):
                return value
        except OSError:
            pass
    candidates = []
    for path in glob.glob(os.path.join(runs_dir, "*")):
        run_id = os.path.basename(path)
        resolved = resolve_run_dir(runs_dir, run_id, require_directory=True)
        if resolved:
            candidates.append(resolved)
    return os.path.basename(max(candidates, key=os.path.getmtime)) if candidates else ""


def _path_is_within(root: str, candidate: str) -> bool:
    try:
        resolved_root = os.path.realpath(root)
        resolved_candidate = os.path.realpath(candidate)
        return (
            resolved_candidate != resolved_root
            and os.path.commonpath([resolved_root, resolved_candidate]) == resolved_root
        )
    except (OSError, ValueError):
        return False


def _select_run_raw(run_dir: str) -> str:
    manifest_path = os.path.join(run_dir, "manifest.json")
    if os.path.isfile(manifest_path):
        try:
            manifest = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
            primary = str(manifest.get("primary_engine") or "")
            raw_artifacts = ((manifest.get("artifacts") or {}).get("raw_by_engine") or {})
            if isinstance(raw_artifacts, dict):
                ordered = ([primary] if primary else []) + sorted(
                    engine for engine in raw_artifacts if engine != primary
                )
                for engine in ordered:
                    entry = raw_artifacts.get(engine)
                    rel = entry if isinstance(entry, str) else (entry or {}).get("path")
                    if not rel:
                        continue
                    candidate = os.path.abspath(os.path.join(run_dir, str(rel)))
                    if not _path_is_within(run_dir, candidate):
                        continue
                    if _sha256_file(candidate):
                        return candidate
            candidate = os.path.join(run_dir, f"raw_{primary}.json")
            if primary and _sha256_file(candidate):
                return candidate
        except (OSError, json.JSONDecodeError):
            pass
    candidates = sorted(glob.glob(os.path.join(run_dir, "raw_*.json")))
    return next((path for path in candidates if _sha256_file(path)), "")


def _load_json_array(path: str, label: str) -> List[Dict[str, Any]]:
    try:
        payload = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"{label} JSON 읽기 실패: {exc}") from exc
    if not isinstance(payload, list) or any(not isinstance(row, dict) for row in payload):
        raise ValueError(f"{label} root는 object array여야 함")
    return [dict(row) for row in payload]


def _run_raw_by_engine(run_dir: str) -> Tuple[str, List[Tuple[str, str]]]:
    """Resolve the selected run's parser-safe per-engine success views."""
    primary = ""
    declared: List[Tuple[str, str]] = []
    manifest_path = os.path.join(run_dir, "manifest.json")
    try:
        manifest = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
        primary = str(manifest.get("primary_engine") or "").strip().lower()
        raw_artifacts = ((manifest.get("artifacts") or {}).get("raw_by_engine") or {})
        if isinstance(raw_artifacts, dict):
            for raw_engine, entry in raw_artifacts.items():
                engine = str(raw_engine or "").strip().lower()
                rel = entry if isinstance(entry, str) else (entry or {}).get("path")
                if not engine or not rel:
                    continue
                candidate = os.path.abspath(os.path.join(run_dir, str(rel)))
                if not _path_is_within(run_dir, candidate):
                    raise ValueError(
                        f"manifest raw_by_engine.{engine} 경로가 run 밖을 가리킴"
                    )
                if not os.path.isfile(candidate):
                    raise ValueError(
                        f"manifest raw_by_engine.{engine} 파일 누락: {candidate}"
                    )
                declared.append((engine, candidate))
    except FileNotFoundError:
        pass
    except (OSError, json.JSONDecodeError, AttributeError) as exc:
        raise ValueError(f"run manifest 읽기 실패: {exc}") from exc

    if not declared:
        for candidate in sorted(glob.glob(os.path.join(run_dir, "raw_*.json"))):
            name = os.path.basename(candidate)
            if name == "raw_all.json" or not _sha256_file(candidate):
                continue
            engine = name.removeprefix("raw_").removesuffix(".json").strip().lower()
            if engine:
                declared.append((engine, candidate))
    if not declared:
        raise ValueError("run별 raw_<engine>.json 성공 뷰가 없음")

    engines = [engine for engine, _path in declared]
    if len(set(engines)) != len(engines):
        raise ValueError("manifest raw_by_engine 엔진 중복")
    if not primary:
        primary = engines[0]
    if primary not in set(engines):
        raise ValueError(f"primary engine({primary}) raw 성공 뷰 누락")
    return primary, declared


def _materialize_run_raw_all(
    run_dir: str,
) -> Tuple[str, str, List[Tuple[str, str]]]:
    """Deterministically concatenate parser-safe per-engine success views."""
    primary, raw_by_engine = _run_raw_by_engine(run_dir)
    combined: List[Dict[str, Any]] = []
    seen = set()
    primary_path = ""
    for engine, path in raw_by_engine:
        if engine == primary:
            primary_path = path
        rows = _load_json_array(path, f"raw_{engine}")
        normalized_rows: List[Dict[str, Any]] = []
        engine_was_missing = False
        for row in rows:
            actual_engine = str(row.get("engine") or "").strip().lower()
            if actual_engine and actual_engine != engine:
                raise ValueError(
                    f"raw_{engine}에 다른 engine({actual_engine}) 응답 포함"
                )
            normalized_row = dict(row)
            # Legacy per-engine success views may not have persisted the engine
            # column. Normalize it before the paid parser sees the combined
            # input so split/validation cannot fail only after an API call.
            normalized_row["engine"] = actual_engine or engine
            normalized_rows.append(normalized_row)
            engine_was_missing = engine_was_missing or not actual_engine
            key = (
                actual_engine or engine,
                str(row.get("prompt_id") or "").strip(),
                str(row.get("run_number") or "").strip(),
            )
            if not key[1] or not key[2]:
                raise ValueError(f"raw_{engine} response key 필드 누락")
            if key in seen:
                raise ValueError(
                    "전 엔진 raw response key 중복: " + "|".join(key)
            )
            seen.add(key)
            combined.append(normalized_row)
        if engine_was_missing:
            # raw_<engine>.json is a derived success view; responses.jsonl
            # remains the append-only provider ledger. Persist the normalized
            # view so later per-engine validation/dashboard provenance uses
            # the same key contract as raw_all.
            _atomic_write_json(path, normalized_rows)
    if not combined:
        raise ValueError("전 엔진 raw success 응답이 비어 있음")

    all_path = os.path.join(run_dir, "raw_all.json")
    _atomic_write_json(all_path, combined)
    return all_path, primary_path, raw_by_engine


def _split_parsed_engine_views(
    parsed_all_path: str,
    raw_all_path: str,
    primary_engine: str,
    raw_by_engine: Sequence[Tuple[str, str]],
    run_dir: str,
    results_dir: str,
) -> Dict[str, Tuple[str, str]]:
    """Create run-bound all/single-engine parsed views and legacy aliases."""
    try:
        with open(parsed_all_path, newline="", encoding="utf-8-sig") as handle:
            reader = csv.DictReader(handle)
            fieldnames = list(reader.fieldnames or [])
            rows = list(reader)
    except (OSError, csv.Error) as exc:
        raise ValueError(f"통합 parsed CSV 읽기 실패: {exc}") from exc
    if not fieldnames or "engine" not in set(fieldnames):
        raise ValueError("통합 parsed CSV engine 컬럼 누락")

    grouped: Dict[str, List[Dict[str, Any]]] = {}
    for row in rows:
        engine = str(row.get("engine") or "").strip().lower()
        if not engine:
            raise ValueError("통합 parsed CSV engine 값 누락")
        grouped.setdefault(engine, []).append(row)

    views: Dict[str, Tuple[str, str]] = {"all": (parsed_all_path, raw_all_path)}

    for engine, raw_path in raw_by_engine:
        engine_rows = grouped.get(engine, [])
        raw_rows = _load_json_array(raw_path, f"raw_{engine}")
        if len(engine_rows) != len(raw_rows):
            raise ValueError(
                f"{engine} parsed/raw 행 수 불일치: {len(engine_rows)}/{len(raw_rows)}"
            )
        if not raw_rows:
            continue
        run_parsed = os.path.join(run_dir, f"parsed_results_{engine}.csv")
        _atomic_write_csv(run_parsed, fieldnames, engine_rows)
        valid, error = _validate_parsed_output(run_parsed, raw_path)
        if not valid:
            raise ValueError(f"{engine} parsed view 검증 실패: {error}")
        views[engine] = (run_parsed, raw_path)

    if primary_engine not in views:
        raise ValueError(f"primary engine({primary_engine}) parsed view 누락")
    primary_parsed, _primary_raw = views[primary_engine]
    _atomic_copy(primary_parsed, os.path.join(run_dir, "parsed_results.csv"))
    return views


def _publish_result_data_aliases(
    parsed_views: Dict[str, Tuple[str, str]],
    primary_engine: str,
    run_dir: str,
    run_id: str,
    results_dir: str,
) -> None:
    """Publish only a fully validated run-scoped parsed/raw view set."""
    if "all" not in parsed_views or primary_engine not in parsed_views:
        raise ValueError("all/primary parsed view가 모두 검증되지 않음")

    all_parsed, all_raw = parsed_views["all"]
    _atomic_copy(all_parsed, os.path.join(results_dir, "parsed_results_all.csv"))
    _atomic_copy(all_raw, os.path.join(results_dir, "raw_all.json"))

    for engine in sorted(scope for scope in parsed_views if scope != "all"):
        parsed_path, raw_path = parsed_views[engine]
        _atomic_copy(
            parsed_path, os.path.join(results_dir, f"parsed_results_{engine}.csv")
        )
        _atomic_copy(raw_path, os.path.join(results_dir, f"raw_{engine}.json"))

    primary_parsed, primary_raw = parsed_views[primary_engine]
    _atomic_copy(primary_parsed, os.path.join(results_dir, "parsed_results.csv"))
    _atomic_copy(primary_raw, os.path.join(results_dir, "raw_responses.json"))
    run_metadata = os.path.join(run_dir, "audit_metadata.json")
    if os.path.isfile(run_metadata):
        _atomic_copy(run_metadata, os.path.join(results_dir, "audit_metadata.json"))


def _dashboard_scope_specs(
    parsed_views: Dict[str, Tuple[str, str]],
    run_dir: str,
    results_dir: str,
) -> List[Dict[str, str]]:
    engines = sorted(scope for scope in parsed_views if scope != "all")
    build_scopes = ["all", *engines] if len(engines) > 1 else engines
    specs: List[Dict[str, str]] = []
    for scope in build_scopes:
        parsed_path, raw_path = parsed_views[scope]
        suffix = "all" if scope == "all" else scope
        specs.append(
            {
                "scope": scope,
                "parsed": parsed_path,
                "raw": raw_path,
                "run_dashboard": os.path.join(run_dir, f"dashboard_{suffix}"),
                "canonical_dashboard": os.path.join(
                    results_dir, f"dashboard_{suffix}"
                ),
            }
        )
    if not specs:
        raise ValueError("대시보드를 만들 parsed engine view가 없음")
    return specs


def _sync_dashboard_aliases(
    specs: Sequence[Dict[str, str]],
    primary_engine: str,
    run_dir: str,
    results_dir: str,
    *,
    publish_canonical: bool = False,
) -> Tuple[str, str, str, str]:
    by_scope = {spec["scope"]: spec for spec in specs}
    primary = by_scope.get(primary_engine)
    if not primary:
        raise ValueError(f"primary dashboard scope({primary_engine}) 누락")
    all_scope = by_scope.get("all") or primary

    run_primary = os.path.join(run_dir, "dashboard")
    canonical_primary = os.path.join(results_dir, "dashboard")
    run_all = os.path.join(run_dir, "dashboard_all")
    canonical_all = os.path.join(results_dir, "dashboard_all")
    _sync_tree(primary["run_dashboard"], run_primary)
    if all_scope["run_dashboard"] != run_all:
        _sync_tree(all_scope["run_dashboard"], run_all)
    if publish_canonical:
        for spec in specs:
            _sync_tree(spec["run_dashboard"], spec["canonical_dashboard"])
        _sync_tree(primary["run_dashboard"], canonical_primary)
        _sync_tree(all_scope["run_dashboard"], canonical_all)
    return run_primary, canonical_primary, run_all, canonical_all


def _select_run_trace_raw(run_dir: str) -> str:
    """Return the selected run's append-only call ledger for M0-C tracing."""
    manifest_path = os.path.join(run_dir, "manifest.json")
    if os.path.isfile(manifest_path):
        try:
            manifest = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
            entry = ((manifest.get("artifacts") or {}).get("responses_jsonl") or "")
            relative = entry if isinstance(entry, str) else (entry or {}).get("path")
            if relative:
                candidate = os.path.abspath(os.path.join(run_dir, str(relative)))
                if _path_is_within(run_dir, candidate) and _sha256_file(candidate):
                    return candidate
        except (OSError, json.JSONDecodeError, AttributeError):
            pass
    candidate = os.path.join(run_dir, "responses.jsonl")
    return candidate if _sha256_file(candidate) else ""
