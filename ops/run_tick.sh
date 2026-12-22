#!/bin/bash
# launchd 가 부르는 래퍼. 레포 루트에서 ops.tick 을 실행하고 날짜별 로그를 남긴다.
#   ./ops/run_tick.sh            # 1 tick
#   ./ops/run_tick.sh --digest   # 아침 요약
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"
if [ -f ops/.env ]; then set -a; . ops/.env; set +a; fi
PY="$REPO_ROOT/.venv/bin/python3"
[ -x "$PY" ] || PY=python3
LOG_DIR="$REPO_ROOT/ops/logs"
mkdir -p "$LOG_DIR"
STAMP="$(date +%Y-%m-%d)"
echo "=== $(date '+%F %T') ops.tick $* ===" >> "$LOG_DIR/tick_${STAMP}.log"
PYTHONPATH="$REPO_ROOT" "$PY" -m ops.tick "$@" >> "$LOG_DIR/tick_${STAMP}.log" 2>&1
echo "=== exit $? ===" >> "$LOG_DIR/tick_${STAMP}.log"
