#!/bin/bash
# launchd/cron이 호출하는 래퍼. 레포 루트에서 audit 오케스트레이터를 실행하고 로그를 남긴다.
# intake 가 끝난(brands/<slug>/intake/intake_*.json 이 생긴) 브랜드를 자동으로
# Tech/Blog 수집 + 판정(.md)까지 진행한다.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

if [ -d "$REPO_ROOT/.venv" ]; then
  source "$REPO_ROOT/.venv/bin/activate"
fi

LOG_DIR="$REPO_ROOT/audit_pipeline/logs"
mkdir -p "$LOG_DIR"
STAMP="$(date +%Y-%m-%d)"

# 인자 없으면 --all (intake 보유 브랜드 전체). 인자 주면 그대로 전달.
ARGS=("$@")
if [ ${#ARGS[@]} -eq 0 ]; then
  ARGS=(--all)
fi

PYTHONPATH="$REPO_ROOT" python3 -m audit_pipeline.run "${ARGS[@]}" \
  >> "$LOG_DIR/audit_${STAMP}.log" 2>&1
