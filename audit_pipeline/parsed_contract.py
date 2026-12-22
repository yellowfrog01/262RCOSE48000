"""GEO 04 parsed_results.csv contract validation (row set, M0-B fields, rank, usage)."""

from __future__ import annotations

import csv
import json
import math
import re
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from audit_pipeline.settings import (
    AMBIGUOUS_PAID_OUTCOME,
    PARSED_METRIC_REQUIRED_FIELDS,
    PARSED_SCHEMA_VERSION,
)


def _validate_parsed_output(parsed_path: str, raw_path: str) -> Tuple[bool, str]:
    """Validate GEO 04's exact row set before recording a success checkpoint."""
    try:
        raw_payload = json.loads(Path(raw_path).read_text(encoding="utf-8"))
        if not isinstance(raw_payload, list):
            return False, "raw response root가 array가 아님"
        with open(parsed_path, newline="", encoding="utf-8-sig") as handle:
            reader = csv.DictReader(handle)
            fields = set(reader.fieldnames or [])
            required = {
                "engine",
                "prompt_id",
                "run_number",
                "parse_failed",
                "parse_cost_ambiguous",
                "parser_mode",
                "parse_invocation_id",
                "parse_reused",
            } | PARSED_METRIC_REQUIRED_FIELDS
            if not required.issubset(fields):
                return False, "parsed_results.csv 필수 parser 계약 컬럼 누락"
            parsed_rows = list(reader)
    except (OSError, json.JSONDecodeError, csv.Error) as exc:
        return False, f"parsed 결과 검증 실패: {exc}"

    nonempty_contract_fields = {
        "run_id",
        "call_key",
        "analysis_intent_id",
        "intent_fallback_used",
        "analysis_contract_version",
        "prompt_analysis_contract_status",
        "execution_surface",
        "api_product",
        "search_policy",
        "fanout_observation_status",
        "retrieval_observation_status",
        "citation_observation_status",
        "owned_cited_state",
        "owned_retrieved_state",
    }
    for row in parsed_rows:
        prompt_contract_status = str(
            row.get("prompt_analysis_contract_status") or ""
        ).strip()
        if prompt_contract_status not in {"complete", "degraded_contract"}:
            return False, (
                "parsed_results.csv M0-B prompt 계약 상태 오류: "
                f"{prompt_contract_status or '(blank)'}"
            )
        required_values = set(nonempty_contract_fields)
        if prompt_contract_status == "complete":
            required_values.update({"is_longtail", "lang"})
        missing_values = sorted(
            field
            for field in required_values
            if not str(row.get(field) or "").strip()
        )
        if missing_values:
            return False, (
                "parsed_results.csv M0-B 계약 값 누락: "
                + ", ".join(missing_values)
            )

    def key(row: Dict[str, Any]) -> Tuple[str, str, str]:
        return (
            str(row.get("engine") or "").strip().lower(),
            str(row.get("prompt_id") or "").strip(),
            str(row.get("run_number") or "").strip(),
        )

    raw_keys = [key(row) for row in raw_payload if isinstance(row, dict)]
    parsed_keys = [key(row) for row in parsed_rows]
    if len(raw_keys) != len(raw_payload):
        return False, "raw response 행 형식 오류"
    if any(not prompt_id or not run_number for _engine, prompt_id, run_number in raw_keys):
        return False, "raw response key 필드 누락"
    if len(set(raw_keys)) != len(raw_keys) or len(set(parsed_keys)) != len(parsed_keys):
        return False, "raw/parsed response key 중복"
    if parsed_keys != raw_keys:
        return False, "parsed row set/order가 현재 raw와 불일치"

    def rank_value(row: Dict[str, Any], field: str) -> Tuple[bool, Optional[int]]:
        raw_value = str(row.get(field) or "").strip()
        if not raw_value:
            return True, None
        if re.fullmatch(r"[0-9]+", raw_value) is None:
            return False, None
        value = int(raw_value)
        return value >= 1, value

    rank_contract_fields = (
        "mention_brand",
        "our_brand_recommended",
        "our_brand_top1",
        "our_brand_top3",
        "target_competitor_mentioned",
        "target_competitor_recommended",
        "target_competitor_top1",
    )
    for row_number, row in enumerate(parsed_rows, start=2):
        for field in rank_contract_fields:
            if str(row.get(field) or "").strip().upper() not in {"Y", "N"}:
                return False, f"parsed rank 계약 오류: {field}은 Y/N이어야 함 (CSV {row_number}행)"

        our_rank_valid, our_rank = rank_value(row, "our_brand_rank")
        target_rank_valid, target_rank = rank_value(row, "target_competitor_rank")
        if not our_rank_valid:
            return False, f"parsed rank 계약 오류: our_brand_rank는 빈값 또는 양의 정수여야 함 (CSV {row_number}행)"
        if not target_rank_valid:
            return False, f"parsed rank 계약 오류: target_competitor_rank는 빈값 또는 양의 정수여야 함 (CSV {row_number}행)"

        our_top1 = str(row.get("our_brand_top1") or "").strip().upper()
        our_top3 = str(row.get("our_brand_top3") or "").strip().upper()
        if our_top1 == "Y" and our_rank != 1:
            return False, f"parsed rank 계약 오류: our_brand_top1=Y이면 rank=1이어야 함 (CSV {row_number}행)"
        if our_top1 == "Y" and our_top3 != "Y":
            return False, f"parsed rank 계약 오류: our_brand_top1=Y이면 top3=Y이어야 함 (CSV {row_number}행)"
        if our_top3 == "Y" and (our_rank is None or our_rank > 3):
            return False, f"parsed rank 계약 오류: our_brand_top3=Y이면 rank는 1..3이어야 함 (CSV {row_number}행)"
        if our_rank is not None and (
            str(row.get("mention_brand") or "").strip().upper() != "Y"
            or str(row.get("our_brand_recommended") or "").strip().upper() != "Y"
        ):
            return False, f"parsed rank 계약 오류: 우리 브랜드 rank는 mention/recommended=Y를 요구함 (CSV {row_number}행)"

        target_top1 = str(row.get("target_competitor_top1") or "").strip().upper()
        if target_top1 == "Y" and target_rank != 1:
            return False, f"parsed rank 계약 오류: target_competitor_top1=Y이면 rank=1이어야 함 (CSV {row_number}행)"
        if target_rank is not None and (
            str(row.get("target_competitor_mentioned") or "").strip().upper() != "Y"
            or str(row.get("target_competitor_recommended") or "").strip().upper() != "Y"
        ):
            return False, f"parsed rank 계약 오류: 경쟁 브랜드 rank는 mentioned/recommended=Y를 요구함 (CSV {row_number}행)"

    valid_modes = {"llm_structured_output", "text_matching_only"}
    invalid_modes = [
        row.get("prompt_id")
        for row in parsed_rows
        if str(row.get("parser_mode") or "").strip() not in valid_modes
    ]
    if invalid_modes:
        return False, f"parser_mode 누락/오류 {len(invalid_modes)}건"
    invocation_ids = {
        str(row.get("parse_invocation_id") or "").strip() for row in parsed_rows
    }
    if len(invocation_ids) != 1 or "" in invocation_ids:
        return False, "parse invocation id 누락/불일치"
    if any(
        str(row.get("parse_reused") or "").strip().upper() not in {"Y", "N"}
        for row in parsed_rows
    ):
        return False, "parse_reused 계약 누락/오류"
    if any(
        str(row.get("parse_cost_ambiguous") or "").strip().upper() not in {"Y", "N"}
        for row in parsed_rows
    ):
        return False, "parse_cost_ambiguous 계약 누락/오류"
    schema_versions = {
        str(row.get("parsed_schema_version") or "").strip() for row in parsed_rows
    }
    if schema_versions != {PARSED_SCHEMA_VERSION}:
        return False, "parsed schema version 누락/불일치"
    for row in parsed_rows:
        if (
            str(row.get("parse_reused") or "").strip().upper() != "N"
            or str(row.get("parser_mode") or "").strip() != "llm_structured_output"
        ):
            continue
        if not str(row.get("parser_model") or "").strip():
            return False, "신규 LLM parser_model 누락"
        try:
            tokens = [
                int(str(row.get(field) or "0"))
                for field in (
                    "parse_input_tokens",
                    "parse_output_tokens",
                    "parse_cache_read_tokens",
                    "parse_cache_write_tokens",
                )
            ]
            row_cost = float(str(row.get("parse_estimated_cost_usd") or ""))
        except (TypeError, ValueError):
            return False, "신규 LLM parser usage/cost 형식 오류"
        if any(value < 0 for value in tokens) or not math.isfinite(row_cost) or row_cost < 0:
            return False, "신규 LLM parser usage/cost 값 오류"
        if tokens[0] + tokens[2] + tokens[3] <= 0 or tokens[1] <= 0:
            return False, "신규 LLM parser usage 원장 누락"
    ambiguous = [
        row.get("prompt_id")
        for row in parsed_rows
        if str(row.get("parse_cost_ambiguous") or "").strip().upper() == "Y"
    ]
    if ambiguous:
        return (
            False,
            f"{AMBIGUOUS_PAID_OUTCOME} parser API 과금 여부 불명 "
            f"{len(ambiguous)}건; 공급자 원장을 확인한 뒤 --force 필요",
        )
    failed = [
        row.get("prompt_id")
        for row in parsed_rows
        if str(row.get("parse_failed") or "").strip().upper() != "N"
    ]
    if failed:
        return False, f"parse_failed {len(failed)}건; 성공 행만 재사용해 재시도 필요"
    return True, ""
