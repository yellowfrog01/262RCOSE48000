"""Checkpoint ledger (.audit_state.json), content hashes, brand lock, atomic writes."""

from __future__ import annotations

import csv
import fcntl
import hashlib
import json
import os
import shutil
import tempfile
from contextlib import contextmanager
from datetime import datetime
from typing import Any, Dict, Iterator, Optional, Sequence, Tuple

from audit_pipeline import settings
from audit_pipeline.settings import (
    AMBIGUOUS_PAID_OUTCOME,
    STATE_FILENAME,
    STATE_SCHEMA_VERSION,
    SUCCESS_STATUSES,
)


def _state_path(brand_dir: str) -> str:
    return os.path.join(brand_dir, STATE_FILENAME)


def _sha256_file(path: Optional[str]) -> str:
    if not path or not os.path.isfile(path):
        return ""
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _sha256_path(path: Optional[str]) -> str:
    """Hash a file or a directory tree by names and file contents."""
    if not path or not os.path.exists(path):
        return ""
    if os.path.isfile(path):
        return _sha256_file(path)
    digest = hashlib.sha256()
    root = os.path.abspath(path)
    for current, dirs, files in os.walk(root):
        dirs.sort()
        for name in sorted(files):
            item = os.path.join(current, name)
            rel = os.path.relpath(item, root).replace(os.sep, "/")
            digest.update(rel.encode("utf-8"))
            digest.update(b"\0")
            digest.update(_sha256_file(item).encode("ascii"))
            digest.update(b"\0")
    return digest.hexdigest()


def _stable_hash(*, files: Sequence[Optional[str]] = (), values: Any = None) -> str:
    payload = {
        "files": [
            {"path": os.path.abspath(path) if path else "", "sha256": _sha256_path(path)}
            for path in files
        ],
        "values": values,
    }
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _intake_signature(intake_path: Optional[str]) -> Optional[str]:
    """Compatibility helper; signatures now use bytes, never mtimes."""
    digest = _sha256_file(intake_path)
    return f"sha256:{digest}" if digest else None


def _read_state(brand_dir: str) -> Dict[str, Any]:
    try:
        with open(_state_path(brand_dir), "r", encoding="utf-8") as handle:
            state = json.load(handle)
        return state if isinstance(state, dict) else {}
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return {}


def _write_state(brand_dir: str, state: Dict[str, Any]) -> None:
    """Durably replace state. Callers must treat a write failure as fatal."""
    os.makedirs(brand_dir, exist_ok=True)
    state["schema_version"] = STATE_SCHEMA_VERSION
    state["updated_at"] = datetime.now().isoformat(timespec="seconds")
    fd, tmp = tempfile.mkstemp(prefix=f".{STATE_FILENAME}.", dir=brand_dir)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(state, handle, ensure_ascii=False, indent=2, sort_keys=True)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, _state_path(brand_dir))
        try:
            dir_fd = os.open(brand_dir, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _lock_path(brand_dir: str) -> str:
    key = hashlib.sha256(os.path.realpath(brand_dir).encode("utf-8")).hexdigest()
    lock_dir = os.path.join(tempfile.gettempdir(), "aao-audit-locks")
    os.makedirs(lock_dir, exist_ok=True)
    return os.path.join(lock_dir, f"{key}.lock")


@contextmanager
def _brand_lock(brand_dir: str) -> Iterator[bool]:
    """Yield False when another orchestrator owns this brand."""
    handle = open(_lock_path(brand_dir), "a+", encoding="utf-8")
    acquired = False
    try:
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            acquired = True
        except BlockingIOError:
            yield False
            return
        handle.seek(0)
        handle.truncate()
        handle.write(f"pid={os.getpid()} started={datetime.now().isoformat()}\n")
        handle.flush()
        yield True
    finally:
        if acquired:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        handle.close()


def _relative_output(brand_dir: str, path: Optional[str]) -> str:
    if not path:
        return ""
    try:
        return os.path.relpath(os.path.abspath(path), os.path.abspath(brand_dir))
    except ValueError:
        return os.path.abspath(path)


def _absolute_output(brand_dir: str, checkpoint: Dict[str, Any]) -> str:
    path = str(checkpoint.get("output_path") or "")
    if not path:
        return ""
    return path if os.path.isabs(path) else os.path.join(brand_dir, path)


def _checkpoint(brand_dir: str, stage: str) -> Dict[str, Any]:
    return (_read_state(brand_dir).get("stages") or {}).get(stage) or {}


def _record_stage(
    brand_dir: str,
    stage: str,
    input_hash: str,
    status: str,
    *,
    output_path: Optional[str] = None,
    output_hash: Optional[str] = None,
    run_id: str = "",
    cost: float = 0.0,
    error: str = "",
) -> Dict[str, Any]:
    """Write the canonical stage tuple and retain cumulative retry cost."""
    state = _read_state(brand_dir)
    stages = state.setdefault("stages", {})
    previous = stages.get(stage) or {}
    same_input = previous.get("input_hash") == input_hash
    prior_cost = float(previous.get("cost") or 0.0) if same_input else 0.0
    prior_fails = int(previous.get("fail_count") or 0) if same_input else 0
    fail_count = prior_fails + 1 if status == "failed" else prior_fails
    if status == "failed" and fail_count >= settings.MAX_FAILS:
        status = "blocked"

    resolved_hash = output_hash
    if resolved_hash is None:
        resolved_hash = _sha256_path(output_path)
    record = {
        "input_hash": input_hash,
        "status": status,
        "output_hash": resolved_hash or "",
        "run_id": run_id or (str(previous.get("run_id") or "") if same_input else ""),
        "cost": round(prior_cost + float(cost or 0.0), 6),
        "error": (error or "")[:500],
        "output_path": _relative_output(brand_dir, output_path),
        "fail_count": fail_count,
        "updated_at": datetime.now().isoformat(timespec="seconds"),
    }
    stages[stage] = record
    if record["error"] and status in {"failed", "blocked"}:
        state["last_error"] = f"{stage}: {record['error']}"[:600]
        state["last_error_at"] = record["updated_at"]
    _write_state(brand_dir, state)
    return record


def _stage_action(
    brand_dir: str,
    stage: str,
    input_hash: str,
    *,
    force: bool,
    paid: bool,
) -> Tuple[str, Dict[str, Any]]:
    """Return ``run``, ``skip``, or ``block`` for a stage."""
    cp = _checkpoint(brand_dir, stage)
    if force or not cp or cp.get("input_hash") != input_hash:
        return "run", cp
    status = cp.get("status")
    if status in SUCCESS_STATUSES:
        path = _absolute_output(brand_dir, cp)
        expected = str(cp.get("output_hash") or "")
        if not path:
            return "skip", cp
        if expected and _sha256_path(path) == expected:
            return "skip", cp
        # A paid output that disappeared or changed has ambiguous provenance.
        if paid:
            cp = _record_stage(
                brand_dir,
                stage,
                input_hash,
                "blocked",
                output_path=path,
                output_hash=expected,
                run_id=str(cp.get("run_id") or ""),
                error="성공 체크포인트 산출물이 변경되었거나 유실됨; --force 필요",
            )
            return "block", cp
        return "run", cp
    if status == "blocked":
        return "block", cp
    if status == "running" and paid:
        cp = _record_stage(
            brand_dir,
            stage,
            input_hash,
            "blocked",
            output_path=_absolute_output(brand_dir, cp),
            output_hash=str(cp.get("output_hash") or ""),
            run_id=str(cp.get("run_id") or ""),
            error="이전 유료 실행이 running 상태로 종료됨; 중복 호출 방지를 위해 --force 필요",
        )
        return "block", cp
    return "run", cp


def _begin_stage(brand_dir: str, stage: str, input_hash: str, *, run_id: str = "") -> None:
    # This durable marker is written before any potentially paid subprocess.
    _record_stage(brand_dir, stage, input_hash, "running", run_id=run_id)


def _clear_last_error_if_healthy(brand_dir: str) -> None:
    state = _read_state(brand_dir)
    stages = state.get("stages") or {}
    if any(cp.get("status") in {"failed", "blocked", "running"} for cp in stages.values()):
        return
    if "last_error" in state:
        state.pop("last_error", None)
        state.pop("last_error_at", None)
        _write_state(brand_dir, state)


def _current_stage_output(brand_dir: str, stage: str) -> str:
    """Return only the artifact proven by the current stage checkpoint."""
    cp = _checkpoint(brand_dir, stage)
    if cp.get("status") != "success":
        return ""
    path = _absolute_output(brand_dir, cp)
    expected = str(cp.get("output_hash") or "")
    if not path or not expected or _sha256_path(path) != expected:
        return ""
    return path


def _atomic_copy(src: str, dst: str) -> None:
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{os.path.basename(dst)}.", dir=os.path.dirname(dst))
    os.close(fd)
    try:
        shutil.copyfile(src, tmp)
        with open(tmp, "rb") as handle:
            os.fsync(handle.fileno())
        os.replace(tmp, dst)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _atomic_write_json(path: str, payload: Any) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{os.path.basename(path)}.", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2, sort_keys=True, allow_nan=False)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _atomic_write_text(path: str, value: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(
        prefix=f".{os.path.basename(path)}.", dir=os.path.dirname(path)
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(value)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _atomic_write_csv(
    path: str,
    fieldnames: Sequence[str],
    rows: Sequence[Dict[str, Any]],
) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(
        prefix=f".{os.path.basename(path)}.", dir=os.path.dirname(path)
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(
                handle, fieldnames=list(fieldnames), extrasaction="ignore"
            )
            writer.writeheader()
            writer.writerows(rows)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _sync_tree(src_dir: str, dst_dir: str) -> None:
    """Replace a derived artifact tree so files from an older run cannot survive."""
    parent = os.path.dirname(dst_dir)
    os.makedirs(parent, exist_ok=True)
    staged = tempfile.mkdtemp(prefix=f".{os.path.basename(dst_dir)}.staged.", dir=parent)
    backup = f"{dst_dir}.previous.{os.getpid()}"
    try:
        shutil.copytree(src_dir, staged, dirs_exist_ok=True)
        if os.path.exists(dst_dir):
            os.replace(dst_dir, backup)
        os.replace(staged, dst_dir)
        if os.path.exists(backup):
            shutil.rmtree(backup)
    except Exception:
        if not os.path.exists(dst_dir) and os.path.exists(backup):
            os.replace(backup, dst_dir)
        raise
    finally:
        if os.path.exists(staged):
            shutil.rmtree(staged)
        if os.path.exists(backup):
            shutil.rmtree(backup)


def _is_ambiguous_paid_outcome(error: str) -> bool:
    return str(error or "").startswith(AMBIGUOUS_PAID_OUTCOME)
