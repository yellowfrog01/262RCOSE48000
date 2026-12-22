"""Command-line entry point (``python -m audit_pipeline.run``) and run summary."""

from __future__ import annotations

import argparse
import os
from typing import List, Optional, Sequence

from audit_pipeline import settings
from audit_pipeline.brand import find_brands_with_intake, run_brand
from audit_pipeline.state import _read_state
from common.proc import log


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Audit checkpoint orchestrator")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--all", action="store_true", help="intake JSON이 있는 모든 브랜드 처리")
    group.add_argument("--brand", default="", help="brand_config.json 경로")
    parser.add_argument("--force", action="store_true", help="체크포인트를 무시하고 재실행")
    parser.add_argument(
        "--reuse-collection-checkpoints",
        "--reuse-collections",
        dest="reuse_collection_checkpoints",
        action="store_true",
        help="재개/진단용: 성공한 Tech/Blog 수집 체크포인트를 명시적으로 재사용",
    )
    parser.add_argument("--no-judge", action="store_true", help="판정/GEO/report 실행 안 함")
    parser.add_argument("--no-geo", action="store_true", help="GEO 02-06 실행 안 함")
    parser.add_argument("--model", default=settings.JUDGE_MODEL, help=f"Tech/Blog LLM fallback 모델 (기본 {settings.JUDGE_MODEL})")
    parser.add_argument(
        "--report-model", default=settings.REPORT_MODEL,
        help=f"통합 report 모델 (기본 {settings.REPORT_MODEL})",
    )
    args = parser.parse_args(argv)

    targets = (
        [cfg for _brand_dir, cfg, _intake in find_brands_with_intake()]
        if args.all else [args.brand]
    )
    total_cost, ran = 0.0, 0
    blocked: List[str] = []
    for cfg_path in targets:
        summary = run_brand(
            cfg_path, force=args.force, judge=not args.no_judge,
            model=args.model, geo_allowed=not args.no_geo, report_model=args.report_model,
            reuse_collection_checkpoints=args.reuse_collection_checkpoints,
        )
        total_cost += float(summary["cost"])
        ran += int(bool(summary["ran"]))
        skipped = str(summary.get("skipped") or "").strip()
        # A matching checkpoint is a healthy no-op. Every other skip means
        # the requested brand did not complete and must be visible to CLI/CI.
        if skipped and skipped != "모든 단계 체크포인트 일치":
            blocked.append(f"{summary.get('slug') or os.path.basename(os.path.dirname(os.path.abspath(cfg_path)))}: {skipped}")

    problems = []
    for cfg_path in targets:
        brand_dir = os.path.dirname(os.path.abspath(cfg_path))
        state = _read_state(brand_dir)
        if state.get("last_error"):
            problems.append(f"{os.path.basename(brand_dir)}: {state['last_error']}")
    if problems:
        log(f"[WARN] 실패/차단 이력 {len(problems)}건:")
        for problem in problems:
            log(f"  - {problem}")
    if blocked:
        log(f"[FAIL] 이번 실행에서 완료하지 못한 브랜드 {len(blocked)}건:")
        for problem in blocked:
            log(f"  - {problem}")
    log(f"완료. 실행 브랜드 {ran}건 / 현재 호출 비용 ${total_cost:.4f}")
    # ``last_error`` is historical diagnostic state. A caller can explicitly
    # skip that stage (for example ``--no-geo``) and still complete the work
    # requested in this invocation, so only current-run blocks control exit.
    return 1 if blocked else 0
