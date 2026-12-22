"""Effective (Supabase/file) brand config resolution into an immutable snapshot."""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Optional

from audit_pipeline.settings import EFFECTIVE_CONFIG_SNAPSHOT_PREFIX, _pipeline_import_path
from audit_pipeline.state import _atomic_write_json, _relative_output, _sha256_file


@dataclass(frozen=True)
class EffectiveConfigSnapshot:
    path: str
    sha256: str
    effective_config_sha256: str
    config: Dict[str, Any]
    provenance: Dict[str, Any]



def _load_effective_brand_config(cfg_path: str) -> Dict[str, Any]:
    _pipeline_import_path()
    from _brandcfg import load_brand_config

    return load_brand_config(cfg_path)


def _validate_effective_brand_config(
    config: Dict[str, Any], cfg_path: str
) -> None:
    if not isinstance(config, dict):
        raise ValueError("effective brand config root must be an object")
    expected_slug = os.path.basename(os.path.dirname(os.path.realpath(cfg_path)))
    brand_slug = str(config.get("brand_slug") or config.get("slug") or "").strip()
    if not brand_slug:
        raise ValueError("effective brand config에 brand_slug가 없습니다")
    if brand_slug != expected_slug:
        raise ValueError(
            f"effective brand config slug({brand_slug})와 디렉터리({expected_slug})가 다릅니다"
        )
    if not str(config.get("brand_name") or "").strip():
        raise ValueError("effective brand config에 brand_name이 없습니다")
    for field in ("geo_audit", "audit_settings", "_config_sources"):
        if field in config and not isinstance(config.get(field), dict):
            raise ValueError(f"effective brand config {field} must be an object")
    if "competitors" in config and not isinstance(config.get("competitors"), list):
        raise ValueError("effective brand config competitors must be an array")


def _immutable_snapshot_file(path: str, payload: bytes) -> None:
    """Atomically create a content-addressed read-only file, never replace it."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if os.path.exists(path):
        if Path(path).read_bytes() != payload:
            raise ValueError(f"effective config snapshot hash collision: {path}")
        os.chmod(path, 0o444)
        return

    fd, tmp = tempfile.mkstemp(
        prefix=f".{os.path.basename(path)}.", dir=os.path.dirname(path)
    )
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp, 0o444)
        try:
            os.link(tmp, path)
        except FileExistsError:
            if Path(path).read_bytes() != payload:
                raise ValueError(f"effective config snapshot hash collision: {path}")
        try:
            dir_fd = os.open(os.path.dirname(path), os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _resolve_effective_config_snapshot(cfg_path: str) -> EffectiveConfigSnapshot:
    """Resolve Supabase/file config once and persist the immutable GEO input."""
    effective = _load_effective_brand_config(cfg_path)
    _validate_effective_brand_config(effective, cfg_path)
    _pipeline_import_path()
    from _brandcfg import build_trusted_config_snapshot, trusted_config_snapshot_info

    snapshot_payload, marker = build_trusted_config_snapshot(effective, cfg_path)
    # Re-validate the exact object that subprocesses will consume.
    trusted_config_snapshot_info(snapshot_payload)
    try:
        raw = (
            json.dumps(
                snapshot_payload,
                ensure_ascii=False,
                indent=2,
                sort_keys=True,
                allow_nan=False,
            )
            + "\n"
        ).encode("utf-8")
    except (TypeError, ValueError) as exc:
        raise ValueError(f"effective brand config 직렬화 실패: {exc}") from exc

    snapshot_sha = hashlib.sha256(raw).hexdigest()
    brand_dir = os.path.dirname(os.path.abspath(cfg_path))
    snapshot_path = os.path.join(
        brand_dir, f"{EFFECTIVE_CONFIG_SNAPSHOT_PREFIX}{snapshot_sha}.json"
    )
    _immutable_snapshot_file(snapshot_path, raw)
    if _sha256_file(snapshot_path) != snapshot_sha:
        raise ValueError("effective config snapshot 저장 검증 실패")

    provenance = {
        "schema": str(marker.get("schema") or ""),
        "snapshot_path": _relative_output(brand_dir, snapshot_path),
        "snapshot_sha256": snapshot_sha,
        "effective_config_sha256": str(marker.get("effective_config_sha256") or ""),
        "source_path": _relative_output(brand_dir, cfg_path),
        "config_sources": effective.get("_config_sources") or {},
    }
    return EffectiveConfigSnapshot(
        path=snapshot_path,
        sha256=snapshot_sha,
        effective_config_sha256=str(marker.get("effective_config_sha256") or ""),
        config=snapshot_payload,
        provenance=provenance,
    )


def _attach_config_provenance(
    run_dir: str, snapshot: Optional[EffectiveConfigSnapshot]
) -> None:
    """Link the 03 run manifest to the immutable effective config input."""
    if snapshot is None:
        return
    manifest_path = os.path.join(run_dir, "manifest.json")
    try:
        manifest = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"run manifest config provenance 연결 실패: {exc}") from exc
    if not isinstance(manifest, dict):
        raise ValueError("run manifest config provenance 연결 실패: root must be an object")
    provenance = dict(snapshot.provenance)
    if manifest.get("config_provenance") == provenance:
        return
    manifest["config_provenance"] = provenance
    _atomic_write_json(manifest_path, manifest)
