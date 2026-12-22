#!/usr/bin/env python3
"""Legacy dashboard/history outputs -> Supabase audit_runs/run_metrics backfill."""

from __future__ import annotations

import argparse
import importlib.util
import json
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

PIPELINE_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = PIPELINE_DIR.parent

if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
from common.paths import clinic_data_dir  # noqa: E402
PUBLISH_PATH = PIPELINE_DIR / "07_publish.py"
if str(PIPELINE_DIR) not in sys.path:
    sys.path.insert(0, str(PIPELINE_DIR))

spec = importlib.util.spec_from_file_location("publish07", PUBLISH_PATH)
if spec is None or spec.loader is None:
    raise SystemExit(f"cannot load {PUBLISH_PATH}")
publish07 = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = publish07
spec.loader.exec_module(publish07)

from _brandcfg import load_brand_config  # noqa: E402

RUN_ID_FMT = "%Y%m%d-%H%M%S"
KST = timezone(timedelta(hours=9))


@dataclass(frozen=True)
class BackfillTarget:
    brand_slug: str
    brand_config: Path
    source_dir: Path
    run_id: str
    kind: str
    complete_run: bool = False


def fail(message: str) -> None:
    raise SystemExit(f"✗ {message}") from None


def is_run_id(value: str) -> bool:
    try:
        datetime.strptime(value, RUN_ID_FMT)
        return True
    except ValueError:
        return False


def run_id_to_iso(run_id: str) -> str:
    dt = datetime.strptime(run_id, RUN_ID_FMT).replace(tzinfo=KST)
    return dt.astimezone(timezone.utc).isoformat()


def read_json(path: Path) -> Dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def brand_roots() -> List[Path]:
    return [clinic_data_dir(), REPO_ROOT / "dashboard" / "brands"]


def brand_config_path(arg: str) -> Path:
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


def list_brand_configs() -> List[Path]:
    out: List[Path] = []
    for root in brand_roots():
        if not root.exists():
            continue
        for child in sorted(root.iterdir()):
            cfg = child / "brand_config.json"
            if cfg.exists() and (child / "results").exists():
                out.append(cfg)
        if out:
            return out
    return []


def read_current_run_id(results_dir: Path) -> Optional[str]:
    latest = results_dir / "latest_run.txt"
    if latest.exists():
        value = latest.read_text(encoding="utf-8").strip()
        if is_run_id(value):
            return value
    meta = read_json(results_dir / "audit_metadata.json")
    value = str(meta.get("run_id") or "").strip()
    if is_run_id(value):
        return value
    audit_end = str(meta.get("audit_end") or "").strip()
    if audit_end:
        try:
            return datetime.fromisoformat(audit_end).strftime(RUN_ID_FMT)
        except ValueError:
            pass
    if any((results_dir / name).exists() for name in ["dashboard", "dashboard_all"]):
        return datetime.fromtimestamp(results_dir.stat().st_mtime).strftime(RUN_ID_FMT)
    return None


def discover_targets(config_path: Path, include_current: bool) -> List[BackfillTarget]:
    brand_slug = config_path.parent.name
    results_dir = config_path.parent / "results"
    targets: List[BackfillTarget] = []

    history_dir = results_dir / "history"
    if history_dir.exists():
        for snap in sorted(p for p in history_dir.iterdir() if p.is_dir() and is_run_id(p.name)):
            if publish07.discover_dashboard_dirs(snap):
                targets.append(BackfillTarget(brand_slug, config_path, snap, snap.name, "history"))

    if include_current and publish07.discover_dashboard_dirs(results_dir):
        run_id = read_current_run_id(results_dir)
        if run_id:
            run_dir = results_dir / "runs" / run_id
            complete = (run_dir / "responses.jsonl").exists() and (run_dir / "manifest.json").exists()
            targets.append(BackfillTarget(brand_slug, config_path, results_dir, run_id, "current", complete))
    return targets


def audit_run_exists(rest: Any, run_id: str) -> bool:
    rows = rest.request("GET", "audit_runs", params={"run_id": f"eq.{run_id}", "select": "run_id", "limit": "1"})
    return bool(rows)


def latest_pointer(rest: Any, brand_slug: str) -> Optional[str]:
    rows = rest.request(
        "GET",
        "brands",
        params={"slug": f"eq.{brand_slug}", "select": "latest_published_run_id", "limit": "1"},
    )
    if not rows:
        return None
    value = rows[0].get("latest_published_run_id")
    return str(value) if value else None


def ensure_brand_row(rest: Any, brand_slug: str, brand: Dict[str, Any]) -> None:
    rows = rest.request("GET", "brands", params={"slug": f"eq.{brand_slug}", "select": "slug", "limit": "1"})
    if rows:
        return
    rest.upsert(
        "brands",
        [{"slug": brand_slug, "name": str(brand.get("brand_name") or brand_slug), "status": "active"}],
        "slug",
    )


def raw_files_for_target(target: BackfillTarget) -> List[Path]:
    if target.kind == "current":
        return sorted(p for p in (target.brand_config.parent / "results").glob("raw*.json") if p.is_file())
    return sorted(p for p in target.source_dir.glob("raw*.json") if p.is_file())


def report_rows_for_raw(brand_slug: str, run_id: str, raw_files: Sequence[Path]) -> List[Dict[str, Any]]:
    rows = []
    for path in raw_files:
        rows.append(
            {
                "brand_slug": brand_slug,
                "run_id": run_id,
                "kind": "raw_json",
                "storage_bucket": publish07.ARTIFACT_BUCKET,
                "storage_key": f"{publish07.ARTIFACT_PREFIX}/{brand_slug}/runs/{run_id}/{path.name}",
                "bytes": path.stat().st_size,
                "content_hash": publish07.file_hash(path),
            }
        )
    return rows


def dashboard_csv_items_for_target(target: BackfillTarget, dashboard_dirs: Sequence[Path]) -> List[Any]:
    return publish07.dashboard_csv_upload_items(target.brand_slug, target.run_id, dashboard_dirs)


def config_snapshot(target: BackfillTarget, brand: Dict[str, Any], metric_scopes: Sequence[str], raw_files: Sequence[Path]) -> Dict[str, Any]:
    snap = read_json(target.source_dir / "snapshot.json")
    return {
        "publish_schema_version": publish07.PUBLISH_SCHEMA_VERSION,
        "brand_slug": target.brand_slug,
        "brand": {k: v for k, v in brand.items() if not k.startswith("_")},
        "config_sources": brand.get("_config_sources") or {"mode": "file", "brand_config": "file"},
        "competitors": brand.get("competitors") or [],
        "reconstructed": True,
        "metrics_only": True,
        "reparse_available": False,
        "legacy_raw_uploaded": [p.name for p in raw_files],
        "source_dir": str(target.source_dir.relative_to(REPO_ROOT)),
        "source_kind": target.kind,
        "metric_scopes": list(metric_scopes),
        "snapshot": {
            "timestamp": snap.get("timestamp"),
            "audit_metadata": snap.get("audit_metadata"),
        } if snap else None,
        "captured_at": publish07.utc_now(),
    }


def publish_metrics_only(
    target: BackfillTarget,
    rest: Any,
    storage: Any,
    *,
    dry_run: bool,
    set_latest_if_null: bool,
    all_scopes: bool,
) -> str:
    brand = load_brand_config(str(target.brand_config))
    dashboard_dirs = publish07.select_metric_dashboard_dirs(
        publish07.discover_dashboard_dirs(target.source_dir),
        all_scopes,
    )
    metric_rows, metric_scopes = publish07.build_metric_rows(target.brand_slug, target.run_id, dashboard_dirs)
    raw_files = raw_files_for_target(target)
    dashboard_csv_items = dashboard_csv_items_for_target(target, dashboard_dirs)
    report_rows = [
        *report_rows_for_raw(target.brand_slug, target.run_id, raw_files),
        *publish07.build_report_file_rows(target.brand_slug, target.run_id, dashboard_csv_items),
    ]
    notes = (
        f"backfill metrics-only from {target.source_dir.relative_to(REPO_ROOT)}; "
        "prompt_results skipped; reparse unavailable"
    )
    audit_row = {
        "run_id": target.run_id,
        "brand_slug": target.brand_slug,
        "status": "publishing",
        "trigger": "backfill",
        "engines": [],
        "config_snapshot": config_snapshot(target, brand, metric_scopes, raw_files),
        "parse_version": publish07.PARSE_VERSION,
        "schema_version": None,
        "calls_planned": None,
        "calls_done": None,
        "calls_failed": None,
        "published_at": None,
        "failed_at": None,
        "error_message": None,
        "notes": notes,
    }

    if dry_run:
        payload_bytes = publish07.metric_payload_bytes(metric_rows)
        return (
            f"{target.brand_slug}/{target.run_id}: metrics {len(metric_rows)} scopes={','.join(metric_scopes)} "
            f"payload={publish07.fmt_bytes(payload_bytes)} raw_uploads={len(raw_files)} "
            f"dashboard_csv={len(dashboard_csv_items)} source={target.source_dir.relative_to(REPO_ROOT)}"
        )

    ensure_brand_row(rest, target.brand_slug, brand)
    rest.upsert("audit_runs", [audit_row], "run_id")
    try:
        for path in raw_files:
            key = f"{publish07.ARTIFACT_PREFIX}/{target.brand_slug}/runs/{target.run_id}/{path.name}"
            storage.upload_file(key, path)
        for item in dashboard_csv_items:
            storage.upload_file(item.storage_key, item.path)
        for table in ["run_metrics", "report_files"]:
            rest.delete(table, {"run_id": f"eq.{target.run_id}"})
        rest.insert_many("run_metrics", metric_rows)
        rest.insert_many("report_files", report_rows)
        rest.patch(
            "audit_runs",
            {"run_id": f"eq.{target.run_id}"},
            {
                "status": "published",
                "published_at": run_id_to_iso(target.run_id),
                "failed_at": None,
                "error_message": None,
            },
        )
        if set_latest_if_null and latest_pointer(rest, target.brand_slug) is None:
            rest.patch("brands", {"slug": f"eq.{target.brand_slug}"}, {"latest_published_run_id": target.run_id})
    except Exception as exc:
        publish07.mark_failed(rest, target.run_id, str(exc))
        raise
    payload_bytes = publish07.metric_payload_bytes(metric_rows)
    return (
        f"{target.brand_slug}/{target.run_id}: backfilled metrics={len(metric_rows)} "
        f"payload={publish07.fmt_bytes(payload_bytes)} raw={len(raw_files)} dashboard_csv={len(dashboard_csv_items)}"
    )


def run_publish07(target: BackfillTarget, args: argparse.Namespace) -> str:
    cmd = [
        sys.executable,
        str(PUBLISH_PATH),
        "--brand",
        str(target.brand_config),
        "--run-id",
        target.run_id,
        "--env",
        args.env,
        "--notes",
        f"full publish invoked by backfill_runs.py from {target.source_dir.relative_to(REPO_ROOT)}",
    ]
    if args.dry_run:
        cmd.append("--dry-run")
    if getattr(args, "all_scopes", False):
        cmd.append("--all-scopes")
    if args.dry_run:
        return " ".join(cmd)
    result = subprocess.run(cmd, cwd=str(REPO_ROOT), text=True, capture_output=True)
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or result.stdout.strip() or "07_publish failed")
    return f"{target.brand_slug}/{target.run_id}: full 07_publish complete"


def main() -> None:
    parser = argparse.ArgumentParser(description="Backfill legacy dashboard/history outputs into Supabase")
    parser.add_argument("--brand", default="all", help="brand slug, brand_config path, directory, or all")
    parser.add_argument("--env", choices=["dev", "prod"], default="dev")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--include-current", action="store_true", help="results/dashboard* 현재 산출물도 대상에 포함")
    parser.add_argument("--set-latest-if-null", action="store_true", help="latest 포인터가 null인 브랜드만 최신 백필 run으로 초기화")
    parser.add_argument("--all-scopes", action="store_true", help="dashboard_* 조합 scope까지 기존 방식대로 모두 백필")
    args = parser.parse_args()

    config_module = publish07.load_config_module()
    settings = publish07.resolve_publish_settings(config_module, args.env, args.dry_run)
    if settings is None and not args.dry_run:
        fail("Supabase publish 대상 설정을 확인할 수 없습니다.")

    configs = list_brand_configs() if args.brand == "all" else [brand_config_path(args.brand)]
    targets: List[BackfillTarget] = []
    for cfg in configs:
        targets.extend(discover_targets(cfg, args.include_current))
    if not targets:
        fail("백필 대상 없음")

    rest = publish07.RestClient(settings.url, settings.key) if settings else None
    storage = publish07.StorageClient(settings.url, settings.key, publish07.ARTIFACT_BUCKET) if settings else None

    print(f"▶ backfill targets={len(targets)} dry_run={args.dry_run} include_current={args.include_current}")
    done = skipped = failed = 0
    started = time.monotonic()
    for target in targets:
        try:
            if rest and audit_run_exists(rest, target.run_id):
                skipped += 1
                print(f"  - skip existing {target.brand_slug}/{target.run_id}")
                continue
            if target.complete_run:
                message = run_publish07(target, args)
            else:
                if rest is None or storage is None:
                    message = publish_metrics_only(
                        target,
                        publish07.RestClient("", ""),
                        publish07.StorageClient("", "", ""),
                        dry_run=True,
                        set_latest_if_null=False,
                        all_scopes=args.all_scopes,
                    )
                else:
                    message = publish_metrics_only(
                        target,
                        rest,
                        storage,
                        dry_run=args.dry_run,
                        set_latest_if_null=args.set_latest_if_null,
                        all_scopes=args.all_scopes,
                    )
            done += 1
            print(f"  ✓ {message}")
        except Exception as exc:
            failed += 1
            print(f"  ✗ {target.brand_slug}/{target.run_id}: {exc}", file=sys.stderr)
    print(f"complete: done={done} skipped={skipped} failed={failed} elapsed={time.monotonic() - started:.1f}s")
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
