"""Validated staging contracts for GEO dashboard artifacts.

GEO 05 and 06 both publish a directory tree.  They must never write directly
to a previously successful tree: optional aggregate files and ranking files
are allowed to disappear between invocations.  This module keeps the staging,
manifest validation, and 05-to-06 hand-off rules in one place.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import tempfile
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Iterator, Mapping, Optional


DASHBOARD_MANIFEST_NAME = "dashboard_manifest.json"
DASHBOARD_MANIFEST_SCHEMA = "dashboard_artifacts_v1"
DASHBOARD_ARTIFACT_CONTRACT_VERSION = 2
AGGREGATE_OWNER = "05_aggregate_dashboard"
RANKING_OWNER = "06_brand_ranking"
RANKING_SUFFIX = "_brand_ranking.json"


class DashboardArtifactError(ValueError):
    """A staged dashboard tree does not satisfy its artifact contract."""


@dataclass(frozen=True)
class DashboardTree:
    """A validated manifest and its exact top-level artifact allowlist."""

    manifest: Dict[str, Any]
    artifacts: Dict[str, Dict[str, Any]]

    @property
    def hashes(self) -> Dict[str, str]:
        return {
            name: str(item.get("sha256") or "")
            for name, item in self.artifacts.items()
        }

    @property
    def aggregate_hashes(self) -> Dict[str, str]:
        return {
            name: str(item.get("sha256") or "")
            for name, item in self.artifacts.items()
            if item.get("owner") == AGGREGATE_OWNER
            and not name.endswith(RANKING_SUFFIX)
        }


def _file_sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _read_json_object(path: str, label: str) -> Dict[str, Any]:
    try:
        value = json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise DashboardArtifactError(f"{label} 미생성: {path}") from exc
    except (OSError, json.JSONDecodeError) as exc:
        raise DashboardArtifactError(f"{label} 손상: {path}: {exc}") from exc
    if not isinstance(value, dict):
        raise DashboardArtifactError(f"{label} root must be an object: {path}")
    return value


def _source_entry(path: str) -> Dict[str, Any]:
    return {
        "name": os.path.basename(path),
        "sha256": _file_sha256(path),
        "bytes": os.path.getsize(path),
    }


def _validate_source(
    manifest: Mapping[str, Any],
    parsed_path: str,
    raw_path: Optional[str],
    trace_raw_path: Optional[str],
) -> None:
    source = manifest.get("source")
    if not isinstance(source, dict):
        raise DashboardArtifactError("dashboard manifest source 누락")
    expected_parsed = _source_entry(parsed_path)
    for key, expected in expected_parsed.items():
        if source.get(key) != expected:
            raise DashboardArtifactError(
                f"dashboard manifest parsed source {key} 불일치"
            )

    if raw_path:
        raw_source = source.get("raw")
        if not isinstance(raw_source, dict):
            raise DashboardArtifactError("dashboard manifest raw source 누락")
        expected_raw = _source_entry(raw_path)
        for key, expected in expected_raw.items():
            if raw_source.get(key) != expected:
                raise DashboardArtifactError(
                    f"dashboard manifest raw source {key} 불일치"
                )

    if trace_raw_path:
        trace_source = source.get("trace_raw")
        if not isinstance(trace_source, dict):
            raise DashboardArtifactError("dashboard manifest trace raw source 누락")
        expected_trace = _source_entry(trace_raw_path)
        for key, expected in expected_trace.items():
            if trace_source.get(key) != expected:
                raise DashboardArtifactError(
                    f"dashboard manifest trace raw source {key} 불일치"
                )


def validate_dashboard_tree(
    tree_dir: str,
    parsed_path: str,
    raw_path: Optional[str] = None,
    trace_raw_path: Optional[str] = None,
) -> DashboardTree:
    """Validate the manifest as an exact allowlist for one dashboard tree."""
    if not os.path.isdir(tree_dir):
        raise DashboardArtifactError(f"dashboard tree 미생성: {tree_dir}")

    manifest_path = os.path.join(tree_dir, DASHBOARD_MANIFEST_NAME)
    manifest = _read_json_object(manifest_path, DASHBOARD_MANIFEST_NAME)
    if manifest.get("schema_version") != DASHBOARD_MANIFEST_SCHEMA:
        raise DashboardArtifactError("지원하지 않는 dashboard manifest schema")
    _validate_source(manifest, parsed_path, raw_path, trace_raw_path)

    raw_artifacts = manifest.get("artifacts")
    if not isinstance(raw_artifacts, list):
        raise DashboardArtifactError("dashboard manifest artifacts allowlist 누락")

    artifacts: Dict[str, Dict[str, Any]] = {}
    for raw_item in raw_artifacts:
        if not isinstance(raw_item, dict):
            raise DashboardArtifactError("dashboard manifest artifact 형식 오류")
        name = str(raw_item.get("path") or "").strip()
        if not name or Path(name).name != name or name == DASHBOARD_MANIFEST_NAME:
            raise DashboardArtifactError(
                f"dashboard manifest artifact 경로 오류: {name!r}"
            )
        if name in artifacts:
            raise DashboardArtifactError(
                f"dashboard manifest artifact 중복: {name}"
            )
        artifact_path = os.path.join(tree_dir, name)
        if not os.path.isfile(artifact_path) or os.path.islink(artifact_path):
            raise DashboardArtifactError(
                f"dashboard manifest artifact 미생성: {name}"
            )
        actual_hash = _file_sha256(artifact_path)
        if str(raw_item.get("sha256") or "") != actual_hash:
            raise DashboardArtifactError(
                f"dashboard manifest artifact hash 불일치: {name}"
            )
        try:
            declared_size = int(raw_item.get("bytes"))
        except (TypeError, ValueError) as exc:
            raise DashboardArtifactError(
                f"dashboard manifest artifact bytes 오류: {name}"
            ) from exc
        if declared_size != os.path.getsize(artifact_path):
            raise DashboardArtifactError(
                f"dashboard manifest artifact bytes 불일치: {name}"
            )
        artifacts[name] = dict(raw_item)

    summary_path = os.path.join(tree_dir, "summary.json")
    _read_json_object(summary_path, "dashboard/summary.json")
    summary = artifacts.get("summary.json")
    if not summary:
        raise DashboardArtifactError(
            "dashboard manifest 필수 artifact allowlist 누락: summary.json"
        )

    actual_names = set()
    try:
        entries = list(os.scandir(tree_dir))
    except OSError as exc:
        raise DashboardArtifactError(f"dashboard tree 읽기 실패: {exc}") from exc
    for entry in entries:
        if not entry.is_file(follow_symlinks=False):
            raise DashboardArtifactError(
                f"dashboard tree에 허용되지 않은 항목: {entry.name}"
            )
        actual_names.add(entry.name)
    expected_names = {DASHBOARD_MANIFEST_NAME, *artifacts}
    if actual_names != expected_names:
        missing = sorted(expected_names - actual_names)
        unexpected = sorted(actual_names - expected_names)
        detail = []
        if missing:
            detail.append(f"누락={','.join(missing)}")
        if unexpected:
            detail.append(f"미선언={','.join(unexpected)}")
        raise DashboardArtifactError(
            "dashboard manifest exact allowlist 불일치: " + "; ".join(detail)
        )

    return DashboardTree(manifest=manifest, artifacts=artifacts)


def validate_aggregate_tree(
    tree_dir: str,
    parsed_path: str,
    raw_path: Optional[str] = None,
    trace_raw_path: Optional[str] = None,
) -> DashboardTree:
    """Validate a fresh GEO 05 tree before it is promoted."""
    tree = validate_dashboard_tree(tree_dir, parsed_path, raw_path, trace_raw_path)
    invalid = sorted(
        name
        for name, item in tree.artifacts.items()
        if name.endswith(RANKING_SUFFIX) or item.get("owner") != AGGREGATE_OWNER
    )
    if invalid:
        raise DashboardArtifactError(
            "GEO 05 tree에 비집계 artifact 포함: " + ", ".join(invalid)
        )
    return tree


def _write_manifest(path: str, manifest: Mapping[str, Any]) -> None:
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(manifest, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
        handle.flush()
        os.fsync(handle.fileno())


def seed_ranking_tree(
    source_dir: str,
    staging_dir: str,
    parsed_path: str,
    raw_path: Optional[str] = None,
    trace_raw_path: Optional[str] = None,
) -> DashboardTree:
    """Copy only the current GEO 05 allowlist into a fresh GEO 06 tree.

    Ranking files are excluded by both suffix and owner, even when a previous
    GEO 06 invocation left them in the promoted source tree.
    """
    source = validate_dashboard_tree(
        source_dir, parsed_path, raw_path, trace_raw_path
    )
    aggregate_items = []
    for name, item in source.artifacts.items():
        if name.endswith(RANKING_SUFFIX):
            continue
        if item.get("owner") == AGGREGATE_OWNER:
            aggregate_items.append(dict(item))

    aggregate_names = {str(item.get("path") or "") for item in aggregate_items}
    if "summary.json" not in aggregate_names:
        raise DashboardArtifactError("현재 GEO 05 summary allowlist 누락")

    for item in aggregate_items:
        name = str(item["path"])
        shutil.copyfile(os.path.join(source_dir, name), os.path.join(staging_dir, name))

    clean_manifest = dict(source.manifest)
    clean_manifest["artifacts"] = aggregate_items
    _write_manifest(
        os.path.join(staging_dir, DASHBOARD_MANIFEST_NAME), clean_manifest
    )
    return validate_aggregate_tree(
        staging_dir, parsed_path, raw_path, trace_raw_path
    )


def validate_ranking_tree(
    tree_dir: str,
    parsed_path: str,
    raw_path: Optional[str],
    aggregate_hashes: Mapping[str, str],
    trace_raw_path: Optional[str] = None,
) -> DashboardTree:
    """Validate GEO 06 outputs and its exact current-invocation allowlist."""
    tree = validate_dashboard_tree(
        tree_dir, parsed_path, raw_path, trace_raw_path
    )
    current_aggregate_hashes = {
        name: str(item.get("sha256") or "")
        for name, item in tree.artifacts.items()
        if item.get("owner") == AGGREGATE_OWNER and not name.endswith(RANKING_SUFFIX)
    }
    if current_aggregate_hashes != dict(aggregate_hashes):
        raise DashboardArtifactError("GEO 06이 GEO 05 artifact allowlist를 변경함")

    actual_rankings = {
        name for name in tree.artifacts if name.endswith(RANKING_SUFFIX)
    }
    declared_rankings = {
        name
        for name, item in tree.artifacts.items()
        if item.get("owner") == RANKING_OWNER
    }
    invalid_owner = sorted(
        name
        for name in actual_rankings
        if tree.artifacts[name].get("owner") != RANKING_OWNER
    )
    invalid_kind = sorted(
        name for name in declared_rankings if not name.endswith(RANKING_SUFFIX)
    )
    if invalid_owner or invalid_kind:
        raise DashboardArtifactError(
            "brand ranking manifest owner/경로 오류: "
            + ", ".join([*invalid_owner, *invalid_kind])
        )
    if not actual_rankings:
        raise DashboardArtifactError("현재 호출의 brand ranking 미생성")
    if actual_rankings != declared_rankings:
        raise DashboardArtifactError(
            "현재 호출의 brand ranking manifest allowlist 불일치"
        )
    unexpected = sorted(
        set(tree.artifacts) - set(aggregate_hashes) - actual_rankings
    )
    if unexpected:
        raise DashboardArtifactError(
            "GEO 06 tree에 허용되지 않은 artifact 포함: " + ", ".join(unexpected)
        )
    return tree


@contextmanager
def fresh_staging_tree(run_dir: str, stage: str) -> Iterator[str]:
    """Yield an empty staging tree on the run dashboard's filesystem."""
    os.makedirs(run_dir, exist_ok=True)
    safe_stage = "".join(ch if ch.isalnum() else "-" for ch in stage).strip("-")
    staging_dir = tempfile.mkdtemp(
        prefix=f".dashboard-{safe_stage or 'stage'}-", dir=run_dir
    )
    try:
        yield staging_dir
    finally:
        if os.path.exists(staging_dir):
            shutil.rmtree(staging_dir)
