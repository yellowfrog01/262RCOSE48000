"""GEO 02-06 stages: pipeline subprocess runner, cost gates, and checkpointed _run_geo."""

from __future__ import annotations

import json
import math
import os
import shutil
import subprocess
import sys
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from audit_pipeline import settings
from audit_pipeline.budget import (
    _estimate_geo_cost,
    _generation_actual_cost,
    _geo_run_cost,
    _parse_invocation_cost,
    _parsed_invocation_id,
    _remaining_geo_budget,
)
from audit_pipeline.config_snapshot import (
    EffectiveConfigSnapshot,
    _attach_config_provenance,
    _resolve_effective_config_snapshot,
)
from audit_pipeline.dashboard_artifacts import (
    DASHBOARD_ARTIFACT_CONTRACT_VERSION,
    DashboardArtifactError,
    fresh_staging_tree,
    seed_ranking_tree,
    validate_aggregate_tree,
    validate_dashboard_tree,
    validate_ranking_tree,
)
from audit_pipeline.geo_runs import (
    _dashboard_scope_specs,
    _materialize_run_raw_all,
    _new_run_id,
    _path_is_within,
    _publish_result_data_aliases,
    _resolve_latest_run_id,
    _select_run_trace_raw,
    _split_parsed_engine_views,
    _sync_dashboard_aliases,
)
from audit_pipeline.inputs import (
    _audit_runtime_snapshot,
    _parser_runtime_contract,
    _prompt_execution_contract_sha256,
)
from audit_pipeline.parsed_contract import _validate_parsed_output
from audit_pipeline.settings import (
    AMBIGUOUS_PAID_OUTCOME,
    EFFECTIVE_CONFIG_SNAPSHOT_ENV,
    EFFECTIVE_CONFIG_SNAPSHOT_PREFIX,
    GEO_DEFAULT_MAX_CALLS,
    GEO_DEFAULT_MAX_COST_USD,
    GEO_MAX_CALLS,
    GEO_PARSE_SCOPE_VERSION,
)
from audit_pipeline.state import (
    _absolute_output,
    _atomic_copy,
    _atomic_write_text,
    _begin_stage,
    _checkpoint,
    _read_state,
    _record_stage,
    _sha256_file,
    _sha256_path,
    _stable_hash,
    _stage_action,
    _sync_tree,
    _write_state,
)
from common.proc import log
from pipeline.run_paths import is_safe_run_id, resolve_run_dir
from tech_audit import collect as tech_collect


def _run_pipeline_step(script: str, cfg_path: str, extra: Optional[List[str]] = None) -> Tuple[bool, str]:
    cmd = [sys.executable, os.path.join(settings.REPO_ROOT, "pipeline", script), "--brand", cfg_path]
    cmd += extra or []
    env = os.environ.copy()
    env.pop(EFFECTIVE_CONFIG_SNAPSHOT_ENV, None)
    snapshot_name = os.path.basename(cfg_path)
    snapshot_sha = _sha256_file(cfg_path)
    if snapshot_name.startswith(EFFECTIVE_CONFIG_SNAPSHOT_PREFIX) and snapshot_sha:
        env[EFFECTIVE_CONFIG_SNAPSHOT_ENV] = snapshot_sha
    try:
        proc = subprocess.run(
            cmd,
            cwd=settings.REPO_ROOT,
            capture_output=True,
            text=True,
            timeout=settings.GEO_STEP_TIMEOUT_S,
            env=env,
        )
    except subprocess.TimeoutExpired:
        return False, f"타임아웃 {settings.GEO_STEP_TIMEOUT_S}s"
    if proc.returncode == 0 and script == "02_generate_prompts.py":
        if "GENERATION_RUN_STATUS=success" not in (proc.stdout or ""):
            if "GENERATION_PAID_START" in (proc.stdout or ""):
                return False, (
                    f"{AMBIGUOUS_PAID_OUTCOME} GEO 02 success marker 누락; "
                    "generation 비용 원장을 확인한 뒤 --force 필요"
                )
            return False, "GEO 02 terminal success marker 누락"
    if proc.returncode == 0 and script == "03_run_audit.py":
        if "AUDIT_RUN_STATUS=success" not in (proc.stdout or ""):
            if "AUDIT_PAID_START" in (proc.stdout or ""):
                return False, (
                    f"{AMBIGUOUS_PAID_OUTCOME} GEO 03 success marker 누락; "
                    "in-flight API 과금 여부를 확인한 뒤 --force 필요"
                )
            return False, "GEO 03 terminal success marker 누락"
    if proc.returncode != 0:
        stdout = proc.stdout or ""
        stderr = proc.stderr or ""
        combined = f"{stderr}\n{stdout}"
        if AMBIGUOUS_PAID_OUTCOME in combined:
            detail = combined[combined.index(AMBIGUOUS_PAID_OUTCOME):].splitlines()[0]
            return False, detail[:400]
        if (
            script == "03_run_audit.py"
            and "AUDIT_PAID_START" in stdout
            and "AUDIT_RUN_STATUS=" not in stdout
        ):
            return False, (
                f"{AMBIGUOUS_PAID_OUTCOME} GEO 03 비정상 종료; "
                "in-flight API 과금 여부를 확인한 뒤 --force 필요"
            )
        if (
            script == "02_generate_prompts.py"
            and "GENERATION_PAID_START" in stdout
            and "GENERATION_RUN_STATUS=" not in stdout
        ):
            return False, (
                f"{AMBIGUOUS_PAID_OUTCOME} GEO 02 비정상 종료; "
                "generation 비용 원장을 확인한 뒤 --force 필요"
            )
        tail = (proc.stderr or proc.stdout or "").strip().splitlines()
        return False, " / ".join(tail[-3:])[:400] or f"exit={proc.returncode}"
    return True, ""


def _pipeline_script(name: str) -> str:
    return os.path.join(settings.REPO_ROOT, "pipeline", name)


def _geo_failure(
    brand_dir: str,
    stage: str,
    input_hash: str,
    error: str,
    *,
    run_id: str = "",
    cost: float = 0.0,
) -> str:
    status = "blocked" if str(error or "").startswith(AMBIGUOUS_PAID_OUTCOME) else "failed"
    cp = _record_stage(
        brand_dir, stage, input_hash, status, run_id=run_id, cost=cost, error=error,
    )
    suffix = " (자동 재시도 차단; --force 필요)" if cp["status"] == "blocked" else ""
    return f"{stage}: {error}{suffix}"



def _run_geo(
    brand_dir: str,
    slug: str,
    cfg_path: str,
    geo_cfg: Dict[str, Any],
    *,
    force: bool = False,
    config_snapshot: Optional[EffectiveConfigSnapshot] = None,
) -> Dict[str, Any]:
    """Run content-checkpointed GEO stages and return an outcome dictionary."""
    result: Dict[str, Any] = {"ok": False, "error": "", "cost": 0.0, "ran": False, "run_id": ""}
    try:
        raw_max_calls = geo_cfg.get("max_calls", GEO_DEFAULT_MAX_CALLS)
        if isinstance(raw_max_calls, bool):
            raise ValueError("max_calls는 boolean이 아닌 정수여야 함")
        max_calls = int(raw_max_calls)
        if isinstance(raw_max_calls, float) and not raw_max_calls.is_integer():
            raise ValueError("max_calls는 정수여야 함")
        if max_calls <= 0 or max_calls > GEO_MAX_CALLS:
            raise ValueError(f"max_calls는 1..{GEO_MAX_CALLS} 범위여야 함")

        raw_max_cost = geo_cfg.get("max_cost_usd", GEO_DEFAULT_MAX_COST_USD)
        if isinstance(raw_max_cost, bool):
            raise ValueError("max_cost_usd는 boolean이 아닌 숫자여야 함")
        max_cost = float(raw_max_cost)
        if not math.isfinite(max_cost) or max_cost <= 0:
            raise ValueError("max_cost_usd는 finite 0 초과여야 함")
    except (TypeError, ValueError, OverflowError) as exc:
        result["error"] = f"geo preflight 설정 오류: {exc}"
        return result
    engines = str(geo_cfg.get("engines", "") or "")
    effective_cfg_path = config_snapshot.path if config_snapshot is not None else cfg_path
    if config_snapshot is not None:
        brand_cfg = config_snapshot.config
    else:
        try:
            brand_cfg = json.loads(Path(effective_cfg_path).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            brand_cfg = {}
    parser_runtime = _parser_runtime_contract()
    intake_path = tech_collect._latest_intake(brand_dir)
    results_dir = os.path.join(brand_dir, "results")
    runs_dir = os.path.join(results_dir, "runs")
    prompts_path = os.path.join(brand_dir, "prompts.csv")

    # 02: preserve a manually tuned prompts.csv unless regeneration is explicit.
    step = "geo.02"
    preserve_existing = os.path.isfile(prompts_path) and not geo_cfg.get("regenerate_prompts")
    input_hash = _stable_hash(
        files=[
            effective_cfg_path,
            intake_path,
            _pipeline_script("02_generate_prompts.py"),
            prompts_path if preserve_existing else None,
        ],
        values={"seed": 42, "regenerate": bool(geo_cfg.get("regenerate_prompts"))},
    )
    action, cp = _stage_action(brand_dir, step, input_hash, force=force, paid=True)
    if action == "block":
        result["error"] = f"{step}: {cp.get('error') or 'running/blocked paid stage'}"
        return result
    if action == "run":
        if os.path.isfile(prompts_path) and not geo_cfg.get("regenerate_prompts"):
            _record_stage(brand_dir, step, input_hash, "success", output_path=prompts_path)
            log("  GEO 02: 기존 prompts.csv를 체크포인트로 채택")
        else:
            # 전체 예산 게이트: 유료 02를 시작하기 전에 02+03+04 총 예상비용을 검사한다.
            try:
                if not parser_runtime.get("has_parser_key"):
                    raise ValueError("ANTHROPIC_API_KEY가 없어 02 prompt generation을 실행할 수 없음")
                if max_cost <= 0:
                    raise ValueError("자동 실행 max_cost_usd는 0보다 커야 함")
                estimate = _estimate_geo_cost(
                    brand_dir,
                    max_calls,
                    include_generation=True,
                    brand_config=brand_cfg,
                    engine_filter=engines,
                    use_existing_prompts=preserve_existing,
                )
                estimated_total = float(estimate.get("cost_usd") or 0.0)
                if not estimate.get("usable", True):
                    raise ValueError(
                        f"실행 가능한 정확 CallPlan 없음: {estimate.get('blocked_reason') or 'unknown'}"
                    )
                if estimated_total > max_cost:
                    raise ValueError(
                        f"02+03+04 예상비용 ${estimated_total:.4f} > 상한 ${max_cost:.4f}"
                        f" ({estimate.get('basis', '?')})"
                    )
                log(f"  GEO 02: 전체 예상비용 ${estimated_total:.4f} <= 상한 ${max_cost:.4f}")
                generation_budget = _remaining_geo_budget(brand_dir, max_cost)
                if generation_budget <= 0:
                    raise ValueError("02 잔여 예산이 없음")
            except Exception as exc:
                result["error"] = _geo_failure(brand_dir, step, input_hash, f"비용 게이트 실패: {exc}")
                return result
            _begin_stage(brand_dir, step, input_hash)
            result["ran"] = True
            generation_invocation_id = (
                f"{datetime.now().strftime('%Y%m%d-%H%M%S-%f')}-{os.getpid()}"
            )
            generation_extra = [
                "--budget-usd", f"{generation_budget:.8f}",
                "--invocation-id", generation_invocation_id,
            ]
            if geo_cfg.get("regenerate_prompts"):
                generation_extra.append("--force")
            ok, error = _run_pipeline_step(
                "02_generate_prompts.py",
                effective_cfg_path,
                generation_extra,
            )
            try:
                generation_cost = _generation_actual_cost(
                    brand_dir, generation_invocation_id
                )
            except Exception as exc:
                generation_cost = 0.0
                error = (
                    f"{AMBIGUOUS_PAID_OUTCOME} 02 비용 원장 검증 실패: {exc}; "
                    "공급자 원장 확인 후 --force 필요"
                )
                ok = False
            result["cost"] += generation_cost
            if not ok or not _sha256_file(prompts_path):
                if AMBIGUOUS_PAID_OUTCOME in str(error) and not str(error).startswith(
                    AMBIGUOUS_PAID_OUTCOME
                ):
                    error = str(error)[str(error).index(AMBIGUOUS_PAID_OUTCOME):]
                result["error"] = _geo_failure(
                    brand_dir,
                    step,
                    input_hash,
                    error or "prompts.csv 미생성",
                    cost=generation_cost,
                )
                return result
            _record_stage(
                brand_dir, step, input_hash, "success",
                output_path=prompts_path, cost=generation_cost,
            )
            log(f"  GEO 02: 프롬프트 생성 완료 (실비용 ${generation_cost:.4f})")

    # 03: allocate the run id before the call. A failed/timeout call is resumed
    # with that exact id on the next orchestration invocation.
    step = "geo.03"
    input_hash = _stable_hash(
        files=[effective_cfg_path, _pipeline_script("03_run_audit.py")],
        values={
            "max_calls": max_calls,
            "runtime": _audit_runtime_snapshot(brand_cfg, geo_cfg),
            "prompt_execution_contract_sha256": (
                _prompt_execution_contract_sha256(prompts_path)
            ),
        },
    )
    action, cp = _stage_action(brand_dir, step, input_hash, force=force, paid=True)
    adopt_run_id = str(geo_cfg.get("adopt_run_id") or "")
    if adopt_run_id and action == "run":
        # 이미 끝난 run(대시보드/수동 03 실행)을 03 체크포인트로 채택한다. 02가 손편집
        # prompts.csv 를 채택하는 것과 같은 정책 — 유료 03 을 다시 부르지 않고 04~06 만
        # 이어 간다. ops/tick.py 가 "발행만 남은" 브랜드를 처리할 때 쓴다.
        adopt_dir = resolve_run_dir(runs_dir, adopt_run_id, require_directory=True)
        adopt_raw = _select_run_trace_raw(adopt_dir) if adopt_dir else ""
        if not adopt_dir or not adopt_raw:
            result["error"] = f"{step}: 채택할 run 이 없거나 responses.jsonl 이 없음: {adopt_run_id!r}"
            return result
        cp = _record_stage(
            brand_dir, step, input_hash, "success",
            output_path=adopt_raw, run_id=adopt_run_id,
        )
        action = "skip"
        log(f"  GEO 03: 기존 run 채택 (run_id={adopt_run_id})")
    if action == "block":
        result["error"] = f"{step}: {cp.get('error') or 'running/blocked paid stage'}"
        return result
    geo03_ran = action == "run"
    geo03_cost = 0.0
    if action == "skip":
        run_id = str(cp.get("run_id") or "")
        run_dir = resolve_run_dir(runs_dir, run_id, require_directory=True)
        checkpoint_raw = _absolute_output(brand_dir, cp)
        if not run_dir or not _path_is_within(run_dir, checkpoint_raw):
            result["error"] = _geo_failure(
                brand_dir,
                step,
                input_hash,
                f"안전하지 않은 run_id/체크포인트 경로: {run_id!r}",
                run_id=run_id if is_safe_run_id(run_id) else "",
            )
            return result
    else:
        try:
            if max_calls <= 0:
                raise ValueError("자동 실행 max_calls는 1 이상이어야 함")
            if max_cost <= 0:
                raise ValueError("자동 실행 max_cost_usd는 0보다 커야 함")
            estimate = _estimate_geo_cost(
                brand_dir,
                max_calls,
                brand_config=brand_cfg,
                engine_filter=engines,
                use_existing_prompts=True,
            )
            estimated_cost = float(estimate["cost_usd"])
            if not estimate.get("usable", True):
                raise ValueError(
                    f"실행 가능한 정확 CallPlan 없음: {estimate.get('blocked_reason') or 'unknown'}"
                )
            if estimated_cost <= 0 and not geo_cfg.get("allow_unpriced"):
                raise ValueError("0달러/미등록 단가 추정; allow_unpriced=true가 필요")
            # 재개 포함: 02 실비용(checkpoint 누적)을 상한에서 차감한 잔여 예산으로 검사한다.
            spent_generation = float(_checkpoint(brand_dir, "geo.02").get("cost") or 0.0)
            if spent_generation + estimated_cost > max_cost:
                raise ValueError(
                    f"02 실비용 ${spent_generation:.4f} + 예상 ${estimated_cost:.4f}"
                    f" > 상한 ${max_cost:.4f} ({estimate.get('basis', '?')})"
                )
            # 04 예상비용은 예약분으로 남기고, 03 run 누적 상한(--budget-usd)을 산출한다.
            reserved_parse = float((estimate.get("stages") or {}).get("04_parse") or 0.0)
            audit_budget = max(0.0, max_cost - spent_generation - reserved_parse)
            log(
                f"  GEO 03: 예상비용 ${spent_generation + estimated_cost:.4f}"
                f" <= 상한 ${max_cost:.4f} (03 budget ${audit_budget:.4f})"
            )
        except Exception as exc:
            result["error"] = _geo_failure(brand_dir, step, input_hash, f"비용 게이트 실패: {exc}")
            return result

        checkpoint_run_id = str(cp.get("run_id") or "")
        if (
            cp.get("input_hash") == input_hash
            and cp.get("status") in {"failed", "blocked", "running"}
            and resolve_run_dir(runs_dir, checkpoint_run_id)
        ):
            run_id = checkpoint_run_id
        else:
            requested = str(geo_cfg.get("resume") or "")
            if requested == "latest":
                requested = _resolve_latest_run_id(results_dir)
            run_id = requested or _new_run_id(runs_dir, slug)
        run_dir = resolve_run_dir(runs_dir, run_id)
        if not run_dir:
            result["error"] = _geo_failure(
                brand_dir,
                step,
                input_hash,
                f"안전하지 않은 run_id: {run_id!r}",
            )
            return result
        result["run_id"] = run_id
        _begin_stage(brand_dir, step, input_hash, run_id=run_id)
        result["ran"] = True
        extra = [
            "--max-calls", str(max_calls),
            "--resume", run_id,
            "--budget-usd", f"{audit_budget:.4f}",
            "--run-scoped-only",
        ]
        if force:
            extra.append("--allow-ambiguous-retry")
        if engines:
            extra += ["--engines", engines]
        ok, error = _run_pipeline_step("03_run_audit.py", effective_cfg_path, extra)
        if not ok and str(error).startswith("타임아웃"):
            error = (
                f"{AMBIGUOUS_PAID_OUTCOME} GEO 03 process timeout; "
                "in-flight API 과금 여부를 확인한 뒤 --force 필요"
            )
        cumulative_run_cost = _geo_run_cost(run_dir)
        # 엔진 목록을 줄여 같은 run 을 재개하면 입력 해시가 바뀐다. 그 run 에서 이미 센 비용을
        # 다시 세지 않도록 run_id 가 같으면 지난 체크포인트 비용을 뺀다.
        prior_checkpoint_cost = (
            float(cp.get("cost") or 0.0)
            if cp.get("input_hash") == input_hash or (run_id and str(cp.get("run_id") or "") == run_id)
            else 0.0
        )
        geo03_cost = max(0.0, cumulative_run_cost - prior_checkpoint_cost)
        result["cost"] += geo03_cost
        if not ok:
            result["error"] = _geo_failure(
                brand_dir,
                step,
                input_hash,
                error or "run별 raw 응답 미생성",
                run_id=run_id,
                cost=geo03_cost,
            )
            return result

    try:
        raw_path, primary_raw_path, raw_by_engine = _materialize_run_raw_all(run_dir)
        primary_engine = next(
            engine for engine, engine_path in raw_by_engine
            if engine_path == primary_raw_path
        )
    except (OSError, ValueError) as exc:
        result["error"] = _geo_failure(
            brand_dir,
            step,
            input_hash,
            f"전 엔진 raw 통합 실패: {exc}",
            run_id=run_id,
            cost=geo03_cost,
        )
        return result
    # raw_all is a deterministic, free view over run-scoped engine artifacts.
    # Refresh the proof even on a skipped paid stage so a materializer-only
    # change cannot leave the checkpoint hash stale for the next invocation.
    _record_stage(
        brand_dir,
        step,
        input_hash,
        "success",
        output_path=raw_path,
        run_id=run_id,
        cost=geo03_cost,
    )
    if geo03_ran:
        log(f"  GEO 03: 엔진 감사 완료 (run_id={run_id})")

    if not run_id or not raw_path or not _sha256_file(raw_path):
        result["error"] = f"{step}: 성공 체크포인트의 run별 raw 산출물 없음"
        return result
    result["run_id"] = run_id
    run_dir = resolve_run_dir(runs_dir, run_id, require_directory=True)
    if not run_dir or not _path_is_within(run_dir, raw_path):
        result["error"] = _geo_failure(
            brand_dir,
            step,
            input_hash,
            f"안전하지 않은 run 경로: {run_id!r}",
            run_id=run_id if is_safe_run_id(run_id) else "",
        )
        return result
    trace_raw_path = _select_run_trace_raw(run_dir)
    if not trace_raw_path or not _path_is_within(run_dir, trace_raw_path):
        result["error"] = _geo_failure(
            brand_dir,
            step,
            input_hash,
            f"선택 run의 responses.jsonl trace 원천 없음: {run_id!r}",
            run_id=run_id,
        )
        return result
    try:
        _attach_config_provenance(run_dir, config_snapshot)
    except Exception as exc:
        result["error"] = _geo_failure(
            brand_dir, step, input_hash, str(exc), run_id=run_id,
        )
        return result
    parsed_all_path = os.path.join(run_dir, "parsed_results_all.csv")
    run_dashboard = os.path.join(run_dir, "dashboard")
    canonical_dashboard = os.path.join(results_dir, "dashboard")

    # 04: custom run paths isolate retries. Canonical files are updated only
    # after the stage validates its output.
    step = "geo.04"
    input_hash = _stable_hash(
        files=[
            effective_cfg_path,
            raw_path,
            prompts_path,
            _pipeline_script("04_parse_responses.py"),
            _pipeline_script("tools/parser_postprocess.py"),
            _pipeline_script("tools/brand_normalize.py"),
            _pipeline_script("tools/reclassify_brand_sentiment.py"),
        ],
        values={
            "run_id": run_id,
            "parser_runtime": parser_runtime,
            "parse_scope": GEO_PARSE_SCOPE_VERSION,
        },
    )
    action, cp = _stage_action(brand_dir, step, input_hash, force=force, paid=True)
    if action == "block":
        result["error"] = f"{step}: {cp.get('error') or 'running/blocked paid stage'}"
        return result
    parse_cost = 0.0
    if action == "run":
        try:
            parse_budget = _remaining_geo_budget(brand_dir, max_cost)
        except (TypeError, ValueError) as exc:
            result["error"] = _geo_failure(
                brand_dir, step, input_hash, f"04 잔여 예산 계산 실패: {exc}", run_id=run_id,
            )
            return result
        if parser_runtime.get("has_parser_key") and parse_budget <= 0:
            result["error"] = _geo_failure(
                brand_dir,
                step,
                input_hash,
                "04 잔여 예산이 없어 parser API를 호출하지 않음",
                run_id=run_id,
            )
            return result
        _begin_stage(brand_dir, step, input_hash, run_id=run_id)
        result["ran"] = True
        legacy_primary_parsed = os.path.join(run_dir, "parsed_results.csv")
        if (
            not os.path.isfile(parsed_all_path)
            and os.path.isfile(legacy_primary_parsed)
        ):
            # First all-engine migration can reuse exact primary rows; the parser
            # drops anything that does not match the current combined raw.
            _atomic_copy(legacy_primary_parsed, parsed_all_path)
        previous_invocation_id = _parsed_invocation_id(parsed_all_path)
        ok, error = _run_pipeline_step(
            "04_parse_responses.py",
            effective_cfg_path,
            [
                "--raw", raw_path,
                "--parsed", parsed_all_path,
                "--prompts", prompts_path,
                "--budget-usd", f"{max(0.0, parse_budget):.8f}",
            ],
        )
        invocation_ok, parse_cost, invocation_error = _parse_invocation_cost(
            parsed_all_path, previous_invocation_id
        )
        result["cost"] += parse_cost
        parsed_ok, parsed_error = _validate_parsed_output(parsed_all_path, raw_path)
        if not ok or not _sha256_file(parsed_all_path) or not parsed_ok or not invocation_ok:
            failure_error = (
                parsed_error
                or (error if not ok else "")
                or invocation_error
                or "run별 parsed_results_all.csv 미생성"
            )
            if not invocation_ok and parser_runtime.get("has_parser_key"):
                failure_error = (
                    f"{AMBIGUOUS_PAID_OUTCOME} GEO 04 invocation 원장 미갱신; "
                    f"과금 여부를 확인한 뒤 --force 필요 ({failure_error})"
                )
            result["error"] = _geo_failure(
                brand_dir,
                step,
                input_hash,
                failure_error,
                run_id=run_id, cost=parse_cost,
            )
            return result
        _record_stage(
            brand_dir, step, input_hash, "success",
            output_path=parsed_all_path, run_id=run_id, cost=parse_cost,
        )

    parsed_ok, parsed_error = _validate_parsed_output(parsed_all_path, raw_path)
    if not parsed_ok:
        result["error"] = _geo_failure(
            brand_dir,
            step,
            input_hash,
            parsed_error or "통합 parsed 결과 검증 실패",
            run_id=run_id,
            cost=parse_cost,
        )
        return result
    try:
        parsed_views = _split_parsed_engine_views(
            parsed_all_path,
            raw_path,
            primary_engine,
            raw_by_engine,
            run_dir,
            results_dir,
        )
    except (OSError, ValueError) as exc:
        result["error"] = _geo_failure(
            brand_dir,
            step,
            input_hash,
            f"엔진별 parsed view 생성 실패: {exc}",
            run_id=run_id,
            cost=parse_cost,
        )
        return result
    if action == "run":
        log(
            f"  GEO 04: {len(parsed_views) - 1}개 엔진 파싱 완료 "
            f"(실비용 ${parse_cost:.4f})"
        )

    try:
        dashboard_specs = _dashboard_scope_specs(
            parsed_views, run_dir, results_dir
        )
    except ValueError as exc:
        result["error"] = _geo_failure(
            brand_dir, "geo.05", "", str(exc), run_id=run_id
        )
        return result
    engine_scope_count = len([scope for scope in parsed_views if scope != "all"])
    scope_files = [
        value
        for spec in dashboard_specs
        for value in (spec["parsed"], spec["raw"])
    ]
    run_dashboard_all = os.path.join(run_dir, "dashboard_all")
    canonical_dashboard_all = os.path.join(results_dir, "dashboard_all")
    checkpoint_dashboard = (
        run_dashboard_all if engine_scope_count > 1 else run_dashboard
    )

    # 05 and 06 are independent checkpoints. Failure in either cannot reach
    # paid 03/04. Each scope is derived from the same all-engine parse invocation.
    step = "geo.05"
    input_hash = _stable_hash(
        files=[
            effective_cfg_path,
            prompts_path,
            trace_raw_path,
            *scope_files,
            _pipeline_script("05_aggregate_dashboard.py"),
            _pipeline_script("tools/call_trace.py"),
            _pipeline_script("tools/diagnostic_bottlenecks.py"),
            _pipeline_script("tools/stability_metrics.py"),
        ],
        values={
            "run_id": run_id,
            "artifact_contract": DASHBOARD_ARTIFACT_CONTRACT_VERSION,
            "parse_scope": GEO_PARSE_SCOPE_VERSION,
            "dashboard_scopes": [spec["scope"] for spec in dashboard_specs],
        },
    )
    action, cp = _stage_action(brand_dir, step, input_hash, force=force, paid=False)
    geo05_artifact_hashes: Dict[str, Dict[str, str]] = {}
    if action == "skip":
        try:
            for spec in dashboard_specs:
                tree = validate_dashboard_tree(
                    spec["run_dashboard"],
                    spec["parsed"],
                    spec["raw"],
                    trace_raw_path,
                )
                geo05_artifact_hashes[spec["scope"]] = tree.aggregate_hashes
            (
                run_dashboard,
                canonical_dashboard,
                run_dashboard_all,
                canonical_dashboard_all,
            ) = _sync_dashboard_aliases(
                dashboard_specs, primary_engine, run_dir, results_dir
            )
        except (DashboardArtifactError, OSError, ValueError, shutil.Error):
            action = "run"
    if action == "block":
        result["error"] = f"{step}: {cp.get('error') or 'blocked'}"
        return result
    if action == "run":
        _begin_stage(brand_dir, step, input_hash, run_id=run_id)
        result["ran"] = True
        try:
            for spec in dashboard_specs:
                scope = spec["scope"]
                with fresh_staging_tree(run_dir, f"{step}.{scope}") as staging_dashboard:
                    ok, error = _run_pipeline_step(
                        "05_aggregate_dashboard.py",
                        effective_cfg_path,
                        [
                            "--raw", spec["raw"],
                            "--trace-raw", trace_raw_path,
                            "--parsed", spec["parsed"],
                            "--output-dir", staging_dashboard,
                        ],
                    )
                    if not ok:
                        result["error"] = _geo_failure(
                            brand_dir,
                            step,
                            input_hash,
                            error or f"{scope} dashboard 집계 실패",
                            run_id=run_id,
                        )
                        return result
                    aggregate_dashboard = validate_aggregate_tree(
                        staging_dashboard,
                        spec["parsed"],
                        spec["raw"],
                        trace_raw_path,
                    )
                    geo05_artifact_hashes[scope] = aggregate_dashboard.hashes
                    _sync_tree(staging_dashboard, spec["run_dashboard"])
            (
                run_dashboard,
                canonical_dashboard,
                run_dashboard_all,
                canonical_dashboard_all,
            ) = _sync_dashboard_aliases(
                dashboard_specs, primary_engine, run_dir, results_dir
            )
        except (DashboardArtifactError, OSError, ValueError, shutil.Error) as exc:
            result["error"] = _geo_failure(
                brand_dir,
                step,
                input_hash,
                str(exc) or "run별 dashboard summary/manifest 미생성",
                run_id=run_id,
            )
            return result
        checkpoint_dashboard = (
            run_dashboard_all if engine_scope_count > 1 else run_dashboard
        )
        _record_stage(
            brand_dir,
            step,
            input_hash,
            "success",
            output_path=checkpoint_dashboard,
            run_id=run_id,
        )
        log(f"  GEO 05: {engine_scope_count}개 엔진+전체 대시보드 집계 완료")

    step = "geo.06"
    geo05_checkpoint = _checkpoint(brand_dir, "geo.05")
    input_hash = _stable_hash(
        files=[
            effective_cfg_path,
            trace_raw_path,
            *scope_files,
            _pipeline_script("06_brand_ranking.py"),
        ],
        values={
            "run_id": run_id,
            "geo05_input_hash": geo05_checkpoint.get("input_hash"),
            "artifact_contract": DASHBOARD_ARTIFACT_CONTRACT_VERSION,
            "parse_scope": GEO_PARSE_SCOPE_VERSION,
            "dashboard_scopes": [spec["scope"] for spec in dashboard_specs],
        },
    )
    action, cp = _stage_action(brand_dir, step, input_hash, force=force, paid=False)
    if action == "skip":
        try:
            for spec in dashboard_specs:
                validate_ranking_tree(
                    spec["run_dashboard"],
                    spec["parsed"],
                    spec["raw"],
                    geo05_artifact_hashes[spec["scope"]],
                    trace_raw_path,
                )
            (
                run_dashboard,
                canonical_dashboard,
                run_dashboard_all,
                canonical_dashboard_all,
            ) = _sync_dashboard_aliases(
                dashboard_specs, primary_engine, run_dir, results_dir
            )
        except (DashboardArtifactError, KeyError, OSError, ValueError, shutil.Error):
            action = "run"
    if action == "block":
        result["error"] = f"{step}: {cp.get('error') or 'blocked'}"
        return result
    if action == "run":
        _begin_stage(brand_dir, step, input_hash, run_id=run_id)
        result["ran"] = True
        try:
            for spec in dashboard_specs:
                scope = spec["scope"]
                with fresh_staging_tree(run_dir, f"{step}.{scope}") as staging_dashboard:
                    aggregate_tree = seed_ranking_tree(
                        spec["run_dashboard"],
                        staging_dashboard,
                        spec["parsed"],
                        spec["raw"],
                        trace_raw_path,
                    )
                    ok, error = _run_pipeline_step(
                        "06_brand_ranking.py",
                        effective_cfg_path,
                        [
                            "--raw", spec["raw"],
                            "--parsed", spec["parsed"],
                            "--output-dir", staging_dashboard,
                        ],
                    )
                    if not ok:
                        result["error"] = _geo_failure(
                            brand_dir,
                            step,
                            input_hash,
                            error or f"{scope} brand ranking 집계 실패",
                            run_id=run_id,
                        )
                        return result
                    validate_ranking_tree(
                        staging_dashboard,
                        spec["parsed"],
                        spec["raw"],
                        aggregate_tree.hashes,
                        trace_raw_path,
                    )
                    _sync_tree(staging_dashboard, spec["run_dashboard"])
            (
                run_dashboard,
                canonical_dashboard,
                run_dashboard_all,
                canonical_dashboard_all,
            ) = _sync_dashboard_aliases(
                dashboard_specs, primary_engine, run_dir, results_dir
            )
        except (DashboardArtifactError, OSError, ValueError, shutil.Error) as exc:
            result["error"] = _geo_failure(
                brand_dir,
                step,
                input_hash,
                str(exc) or "run별 brand ranking 미생성",
                run_id=run_id,
            )
            return result
        checkpoint_dashboard = (
            run_dashboard_all if engine_scope_count > 1 else run_dashboard
        )
        _record_stage(
            brand_dir,
            step,
            input_hash,
            "success",
            output_path=checkpoint_dashboard,
            run_id=run_id,
        )
        # geo.06 adds files to every tree; refresh geo.05's checkpoint proof.
        _record_stage(
            brand_dir,
            "geo.05",
            str(geo05_checkpoint.get("input_hash") or ""),
            "success",
            output_path=checkpoint_dashboard,
            run_id=run_id,
        )
        log(f"  GEO 06: {engine_scope_count}개 엔진+전체 브랜드 랭킹 완료")

    recovered = any(
        _sha256_path(spec["canonical_dashboard"])
        != _sha256_path(spec["run_dashboard"])
        for spec in dashboard_specs
    )
    try:
        # Canonical aliases move only after every run-scoped raw, parsed, 05,
        # and 06 artifact has validated. This prevents a failed later engine
        # from leaving a mixed old/new customer-facing result set.
        _publish_result_data_aliases(
            parsed_views,
            primary_engine,
            run_dir,
            run_id,
            results_dir,
        )
        (
            run_dashboard,
            canonical_dashboard,
            run_dashboard_all,
            canonical_dashboard_all,
        ) = _sync_dashboard_aliases(
            dashboard_specs,
            primary_engine,
            run_dir,
            results_dir,
            publish_canonical=True,
        )
        # Commit marker last: readers that resolve the latest run never observe
        # a pointer to a run whose compatibility aliases are unpublished.
        _atomic_write_text(os.path.join(results_dir, "latest_run.txt"), run_id)
    except (OSError, ValueError, shutil.Error) as exc:
        result["error"] = _geo_failure(
            brand_dir,
            "geo.06",
            input_hash,
            f"검증 완료 산출물 발행 실패: {exc}",
            run_id=run_id,
        )
        return result
    if recovered:
        log("  GEO canonical raw/parsed/dashboard views를 run 체크포인트에서 복구")

    result["ok"] = True
    return result


def run_geo(brand_dir: str, slug: str, cfg_path: str, geo_cfg: Dict[str, Any]) -> Tuple[bool, str]:
    try:
        snapshot = _resolve_effective_config_snapshot(cfg_path)
        state = _read_state(brand_dir)
        state["effective_config_snapshot"] = dict(snapshot.provenance)
        _write_state(brand_dir, state)
    except Exception as exc:
        return False, f"effective config snapshot 실패: {exc}"
    outcome = _run_geo(
        brand_dir, slug, cfg_path, geo_cfg, config_snapshot=snapshot,
    )
    return bool(outcome["ok"]), str(outcome["error"])
