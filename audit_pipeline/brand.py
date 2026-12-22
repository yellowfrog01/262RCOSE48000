"""One-brand orchestration: intake discovery, Tech/Blog collect+judge stages, GEO, report."""

from __future__ import annotations

import glob
import json
import os
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from audit_pipeline import settings
from audit_pipeline.config_snapshot import EffectiveConfigSnapshot, _resolve_effective_config_snapshot
from audit_pipeline.inputs import _audit_observation_hash, _collection_input_hash
from audit_pipeline.judges import _agent_source, _judge_source, _report_inputs, _run_report, _run_verdict
from audit_pipeline.settings import SUCCESS_STATUSES
from audit_pipeline.stages_geo import _run_geo
from audit_pipeline.state import (
    _absolute_output,
    _begin_stage,
    _brand_lock,
    _clear_last_error_if_healthy,
    _intake_signature,
    _is_ambiguous_paid_outcome,
    _read_state,
    _record_stage,
    _sha256_file,
    _stable_hash,
    _stage_action,
    _write_state,
)
from blog_audit import collect as blog_collect
from common.proc import log
from tech_audit import collect as tech_collect


def find_brands_with_intake() -> List[Tuple[str, str, str]]:
    out: List[Tuple[str, str, str]] = []
    for cfg in sorted(glob.glob(os.path.join(settings.BRANDS_DIR, "*", "brand_config.json"))):
        brand_dir = os.path.dirname(cfg)
        intakes = sorted(glob.glob(os.path.join(brand_dir, "intake", "intake_*.json")))
        if intakes:
            out.append((brand_dir, cfg, intakes[-1]))

    orphans = set()
    for intake in glob.glob(os.path.join(settings.BRANDS_DIR, "*", "intake", "intake_*.json")):
        brand_dir = os.path.dirname(os.path.dirname(intake))
        if not os.path.exists(os.path.join(brand_dir, "brand_config.json")):
            orphans.add(os.path.basename(brand_dir))
    for slug in sorted(orphans):
        log(f"[WARN] {slug}: intake JSON은 있으나 brand_config.json이 없어 자동 진단 불가")
    return out


def needs_run(
    brand_dir: str,
    intake_path: Optional[str],
    force: bool,
    judge: bool,
    geo_enabled: bool,
    report_enabled: bool,
) -> bool:
    """Coarse public predicate; run_brand performs the authoritative checks."""
    if force:
        return True
    intake_hash = _intake_signature(intake_path)
    if not intake_hash:
        return False
    state = _read_state(brand_dir)
    if state.get("intake_hash") != intake_hash:
        return True
    required = ["tech.collect", "blog.collect"]
    if judge:
        required += ["tech.judge", "blog.judge"]
    if geo_enabled:
        required += [f"geo.{n:02d}" for n in range(2, 7)]
    if report_enabled:
        required.append("report")
    stages = state.get("stages") or {}
    return any((stages.get(stage) or {}).get("status") not in SUCCESS_STATUSES for stage in required)


def _run_collect_stage(
    brand_dir: str,
    cfg_path: str,
    intake_path: str,
    stage: str,
    runner: Any,
    source_file: str,
    *,
    force: bool,
    reuse_success_checkpoint: bool = False,
) -> Tuple[bool, str, bool, str]:
    input_hash = _collection_input_hash(cfg_path, intake_path, stage, source_file)
    action, cp = _stage_action(brand_dir, stage, input_hash, force=force, paid=False)
    # Live pages can change without any local input changing. A normal pipeline
    # invocation therefore refreshes collection even when a success checkpoint
    # matches. Reuse is an explicit resume/diagnostic mode; paid stages retain
    # their existing checkpoint policy.
    if action == "skip" and not reuse_success_checkpoint:
        action = "run"
    if action == "skip":
        return True, _absolute_output(brand_dir, cp), False, str(cp.get("error") or "")
    if action == "block":
        return False, "", False, str(cp.get("error") or "단계가 blocked 상태")
    _begin_stage(brand_dir, stage, input_hash)
    try:
        output = runner(cfg_path)
    except Exception as exc:
        error = f"수집 예외: {exc}"
        _record_stage(brand_dir, stage, input_hash, "failed", error=error)
        return False, "", True, error
    if not output or not _sha256_file(output):
        # Tech without a URL is a stable, non-error terminal condition.
        if stage == "tech.collect":
            _record_stage(
                brand_dir, stage, input_hash, "skipped", output_hash="", error="URL 없음",
            )
            return True, "", True, "URL 없음"
        error = "수집 산출물 미생성"
        _record_stage(brand_dir, stage, input_hash, "failed", error=error)
        return False, "", True, error
    _record_stage(brand_dir, stage, input_hash, "success", output_path=output)
    return True, output, True, ""


def _run_judge_stage(
    brand_dir: str,
    slug: str,
    stage: str,
    kind: str,
    raw_path: str,
    model: str,
    *,
    force: bool,
) -> Tuple[bool, float, bool, str]:
    observation_hash = _audit_observation_hash(raw_path, kind)
    input_hash = _stable_hash(
        files=[
            _judge_source(kind),
            _agent_source("tech-audit-agent" if kind == "tech_audit" else "blog-audit-agent"),
        ],
        values={
            "kind": kind,
            "observation_hash": observation_hash,
            "model": model,
            "llm_fallback": settings.LLM_JUDGE_ENABLED,
        },
    )
    paid = settings.LLM_JUDGE_ENABLED
    action, cp = _stage_action(brand_dir, stage, input_hash, force=force, paid=paid)
    if action == "skip":
        return True, 0.0, False, ""
    if action == "block":
        return False, 0.0, False, cp.get("error") or "paid stage running/blocked"
    _begin_stage(brand_dir, stage, input_hash)
    ok, cost, output, error = _run_verdict(raw_path, brand_dir, slug, kind, model)
    if not ok:
        failure_status = "blocked" if _is_ambiguous_paid_outcome(error) else "failed"
        cp = _record_stage(brand_dir, stage, input_hash, failure_status, cost=cost, error=error)
        if cp["status"] == "blocked":
            error += " (자동 재시도 차단; --force 필요)"
        return False, cost, True, error
    _record_stage(brand_dir, stage, input_hash, "success", output_path=output, cost=cost)
    return True, cost, True, ""


def _mark_no_blog(brand_dir: str, tech_path: str, model: str) -> None:
    collect_hash = _stable_hash(files=[tech_path], values={"blog_found": False})
    _record_stage(brand_dir, "blog.collect", collect_hash, "skipped", output_hash="")
    judge_hash = _stable_hash(files=[tech_path, _judge_source("blog_audit")], values={"blog_found": False, "model": model})
    _record_stage(brand_dir, "blog.judge", judge_hash, "skipped", output_hash="")


def run_brand(
    cfg_path: str,
    force: bool = False,
    judge: bool = True,
    model: str = settings.JUDGE_MODEL,
    geo_allowed: bool = True,
    report_model: Optional[str] = None,
    reuse_collection_checkpoints: bool = False,
) -> Dict[str, Any]:
    brand_dir = os.path.dirname(os.path.abspath(cfg_path))
    slug = os.path.basename(brand_dir)
    summary: Dict[str, Any] = {
        "slug": slug, "ran": False, "tech": False, "blog": False,
        "geo": False, "report": False, "cost": 0.0, "skipped": None,
    }
    try:
        cfg = json.loads(Path(cfg_path).read_text(encoding="utf-8"))
    except Exception as exc:
        summary["skipped"] = f"config 오류: {exc}"
        log(f"* {slug}: {summary['skipped']}")
        return summary
    intake_path = tech_collect._latest_intake(brand_dir)
    if not intake_path or not _sha256_file(intake_path):
        summary["skipped"] = "intake 없음"
        return summary

    geo_cfg = cfg.get("geo_audit") or {}
    geo_enabled = bool(geo_cfg.get("enabled")) and judge and geo_allowed
    report_enabled = judge and settings.REPORT_ENABLED
    selected_report_model = report_model or settings.REPORT_MODEL

    with _brand_lock(brand_dir) as acquired:
        if not acquired:
            summary["skipped"] = "다른 오케스트레이터 실행 중"
            log(f"* {slug}: brand lock 사용 중, 건너뜀")
            return summary
        config_snapshot: Optional[EffectiveConfigSnapshot] = None
        if geo_enabled:
            try:
                config_snapshot = _resolve_effective_config_snapshot(cfg_path)
                cfg = config_snapshot.config
                geo_cfg = cfg.get("geo_audit") or {}
                geo_enabled = bool(geo_cfg.get("enabled")) and judge and geo_allowed
            except Exception as exc:
                summary["skipped"] = f"effective config snapshot 실패: {exc}"
                log(f"* {slug}: {summary['skipped']}")
                return summary
        state = _read_state(brand_dir)
        current_intake_hash = _intake_signature(intake_path)
        current_config_hash = f"sha256:{_sha256_file(cfg_path)}"
        current_snapshot = dict(config_snapshot.provenance) if config_snapshot is not None else None
        if (
            state.get("intake_hash") != current_intake_hash
            or state.get("config_hash") != current_config_hash
            or (
                current_snapshot is not None
                and state.get("effective_config_snapshot") != current_snapshot
            )
        ):
            state["intake_hash"] = current_intake_hash
            state["config_hash"] = current_config_hash
            if current_snapshot is not None:
                state["effective_config_snapshot"] = current_snapshot
            _write_state(brand_dir, state)
        log(f"* {slug}: 체크포인트 진단 시작")

        tech_ok, tech_path, ran, error = _run_collect_stage(
            brand_dir, cfg_path, intake_path, "tech.collect", tech_collect.run,
            str(getattr(tech_collect, "__file__", "")), force=force,
            reuse_success_checkpoint=reuse_collection_checkpoints,
        )
        summary["ran"] |= ran
        if not tech_ok or not tech_path:
            summary["skipped"] = error or "Tech 수집 실패"
            return summary
        summary["tech"] = True

        tech_judge_ok = True
        if judge:
            tech_judge_ok, cost, ran, error = _run_judge_stage(
                brand_dir, slug, "tech.judge", "tech_audit", tech_path, model, force=force,
            )
            summary["cost"] += cost
            summary["ran"] |= ran
            if not tech_judge_ok:
                log(f"  {slug}: Tech 판정 실패: {error}")

        blog_found = False
        try:
            data = json.loads(Path(tech_path).read_text(encoding="utf-8"))
            blog_found = bool((data.get("blog_discovery") or {}).get("found"))
        except Exception as exc:
            log(f"  {slug}: blog_discovery 읽기 실패: {exc}")

        blog_ok, blog_judge_ok = True, True
        if blog_found:
            blog_ok, blog_path, ran, error = _run_collect_stage(
                brand_dir, cfg_path, intake_path, "blog.collect", blog_collect.run,
                str(getattr(blog_collect, "__file__", "")), force=force,
                reuse_success_checkpoint=reuse_collection_checkpoints,
            )
            summary["ran"] |= ran
            summary["blog"] = blog_ok
            if blog_ok and judge:
                blog_judge_ok, cost, ran, error = _run_judge_stage(
                    brand_dir, slug, "blog.judge", "blog_audit", blog_path, model, force=force,
                )
                summary["cost"] += cost
                summary["ran"] |= ran
            if not blog_ok or not blog_judge_ok:
                log(f"  {slug}: Blog 단계 실패: {error}")
        else:
            _mark_no_blog(brand_dir, tech_path, model)
            log(f"  {slug}: 블로그 미감지, Blog 단계 스킵")

        judges_ok = (not judge) or (tech_judge_ok and blog_ok and blog_judge_ok)
        geo_ok = not geo_enabled
        if geo_enabled:
            geo_result = _run_geo(
                brand_dir,
                slug,
                cfg_path,
                geo_cfg,
                force=force,
                config_snapshot=config_snapshot,
            )
            summary["ran"] |= bool(geo_result["ran"])
            summary["cost"] += float(geo_result["cost"])
            summary["geo"] = bool(geo_result["ok"])
            geo_ok = bool(geo_result["ok"])
            if not geo_ok:
                log(f"  {slug}: GEO 중단: {geo_result['error']}")

        if report_enabled and judges_ok and geo_ok:
            dependencies = _report_inputs(brand_dir, include_geo=geo_enabled)
            input_hash = _stable_hash(
                files=[*dependencies, _agent_source("report-agent")],
                values={"model": selected_report_model, "agent": "report-agent", "geo_enabled": geo_enabled},
            )
            action, cp = _stage_action(brand_dir, "report", input_hash, force=force, paid=True)
            if action == "run":
                _begin_stage(brand_dir, "report", input_hash)
                summary["ran"] = True
                ok, cost, output, error = _run_report(
                    brand_dir, slug, selected_report_model, include_geo=geo_enabled,
                )
                summary["cost"] += cost
                if ok:
                    _record_stage(brand_dir, "report", input_hash, "success", output_path=output, cost=cost)
                    summary["report"] = True
                else:
                    failure_status = "blocked" if _is_ambiguous_paid_outcome(error) else "failed"
                    _record_stage(brand_dir, "report", input_hash, failure_status, cost=cost, error=error)
                    log(f"  {slug}: 통합 리포트 실패: {error}")
            elif action == "skip":
                summary["report"] = True
            else:
                log(f"  {slug}: report paid stage 차단: {cp.get('error') or cp.get('status')}")

        if not judges_ok:
            summary["skipped"] = "판정 단계 실패/차단"
        elif not geo_ok:
            summary["skipped"] = "GEO 단계 실패/차단"
        elif report_enabled and not summary["report"]:
            summary["skipped"] = "통합 리포트 실패/차단"
        elif not summary["ran"]:
            summary["skipped"] = "모든 단계 체크포인트 일치"
        _clear_last_error_if_healthy(brand_dir)
    return summary
