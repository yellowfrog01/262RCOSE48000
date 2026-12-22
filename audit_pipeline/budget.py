"""GEO cost estimation, actual-cost ledgers (02/03/04), and remaining-budget gate."""

from __future__ import annotations

import csv
import json
import math
import os
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from audit_pipeline.geo_runs import _path_is_within
from audit_pipeline.inputs import _parser_runtime_contract
from audit_pipeline.settings import _pipeline_import_path
from audit_pipeline.state import _checkpoint


def _geo_run_cost(run_dir: str) -> float:
    jsonl_cost = 0.0
    jsonl_path = os.path.join(run_dir, "responses.jsonl")
    try:
        manifest = json.loads(Path(run_dir, "manifest.json").read_text(encoding="utf-8"))
        entry = ((manifest.get("artifacts") or {}).get("responses_jsonl") or "")
        rel = entry if isinstance(entry, str) else (entry or {}).get("path")
        candidate = os.path.abspath(os.path.join(run_dir, str(rel))) if rel else ""
        if candidate and _path_is_within(run_dir, candidate):
            jsonl_path = candidate
    except Exception:
        pass
    try:
        with open(jsonl_path, "r", encoding="utf-8") as handle:
            for line in handle:
                try:
                    jsonl_cost += float((json.loads(line) or {}).get("cost_usd") or 0.0)
                except (json.JSONDecodeError, TypeError, ValueError):
                    continue
    except OSError:
        pass
    if jsonl_cost > 0:
        return jsonl_cost
    try:
        manifest = json.loads(Path(run_dir, "manifest.json").read_text(encoding="utf-8"))
        return float((manifest.get("budget") or {}).get("spent_usd") or 0.0)
    except Exception:
        return 0.0


def _estimate_geo_cost(
    brand_dir: str,
    max_calls: int,
    *,
    include_generation: bool = False,
    brand_config: Optional[Dict[str, Any]] = None,
    engine_filter: str = "",
    use_existing_prompts: bool = True,
) -> Dict[str, Any]:
    """선택된 first-N CallPlan 기준 예상비용. 기본은 03+04, 02 실행 전엔 02 포함."""
    _pipeline_import_path()
    from cost_utils import estimate_geo_run
    estimate = estimate_geo_run(
        brand_dir,
        max_calls,
        include_generation=include_generation,
        include_parse=_parser_runtime_contract()["has_parser_key"],
        brand_config=brand_config,
        engine_filter=engine_filter,
        use_existing_prompts=use_existing_prompts,
    )
    stages = estimate.get("stages") or {}
    scope = "02+03+04" if include_generation else "03+04"
    return {
        "cost_usd": float(estimate.get("total_usd") or 0.0),
        "basis": f"층화 CallPlan {scope} 예상",
        "stages": stages,
        "usable": bool(estimate.get("usable")),
        "blocked_reason": estimate.get("blocked_reason"),
    }


def _generation_actual_cost(brand_dir: str, invocation_id: str = "") -> float:
    _pipeline_import_path()
    from cost_utils import actual_generation_cost

    value = float(actual_generation_cost(brand_dir, invocation_id) or 0.0)
    if not math.isfinite(value) or value < 0:
        raise ValueError("02 generation 비용 원장이 유효하지 않음")
    return value


def _parsed_invocation_id(parsed_path: str) -> str:
    try:
        with open(parsed_path, newline="", encoding="utf-8-sig") as handle:
            values = {
                str(row.get("parse_invocation_id") or "").strip()
                for row in csv.DictReader(handle)
            }
    except OSError:
        return ""
    return next(iter(values)) if len(values) == 1 and "" not in values else ""


def _parse_invocation_cost(
    parsed_path: str, previous_invocation_id: str = ""
) -> Tuple[bool, float, str]:
    """Read paid usage owned by this exact parser invocation from one CSV."""
    try:
        with open(parsed_path, newline="", encoding="utf-8-sig") as handle:
            reader = csv.DictReader(handle)
            if "parse_estimated_cost_usd" not in set(reader.fieldnames or []):
                return False, 0.0, "parse invocation 비용 컬럼 누락"
            rows = list(reader)
    except OSError as exc:
        return False, 0.0, f"parse invocation 원장 읽기 실패: {exc}"
    invocation_ids = {
        str(row.get("parse_invocation_id") or "").strip() for row in rows
    }
    if len(invocation_ids) != 1 or "" in invocation_ids:
        return False, 0.0, "parse invocation id 누락/불일치"
    invocation_id = next(iter(invocation_ids))
    if previous_invocation_id and invocation_id == previous_invocation_id:
        return False, 0.0, "parser가 이번 호출의 invocation 원장을 갱신하지 않음"
    total = 0.0
    for row in rows:
        reused = str(row.get("parse_reused") or "").strip().upper()
        if reused not in {"Y", "N"}:
            return False, 0.0, "parse_reused 계약 누락/오류"
        if reused == "Y":
            continue
        raw_cost = row.get("parse_estimated_cost_usd")
        if (
            str(row.get("parser_mode") or "").strip() == "llm_structured_output"
            and (raw_cost is None or not str(raw_cost).strip())
        ):
            return False, 0.0, "신규 LLM parse invocation 비용 누락"
        try:
            row_cost = float(raw_cost or 0.0)
        except (TypeError, ValueError):
            return False, 0.0, "parse invocation 비용 형식 오류"
        if not math.isfinite(row_cost) or row_cost < 0:
            return False, 0.0, "parse invocation 비용은 finite 0 이상이어야 함"
        total += row_cost
    return True, max(0.0, total), ""


def _remaining_geo_budget(brand_dir: str, max_cost_usd: float) -> float:
    """Remaining hard budget across paid GEO 02/03/04 checkpoints."""
    if not math.isfinite(max_cost_usd) or max_cost_usd < 0:
        raise ValueError("max_cost_usd는 finite 0 이상이어야 함")
    spent = 0.0
    for stage in ("geo.02", "geo.03", "geo.04"):
        value = float(_checkpoint(brand_dir, stage).get("cost") or 0.0)
        if not math.isfinite(value) or value < 0:
            raise ValueError(f"{stage} checkpoint 비용이 유효하지 않음")
        spent += value
    return max_cost_usd - spent
