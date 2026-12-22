#!/bin/bash
# launchd 가 부르는 상시 일꾼 래퍼. ops/.env 를 읽고 exec 로 넘겨 SIGTERM 이 파이썬에 바로 닿게 한다.
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"
if [ -f ops/.env ]; then set -a; . ops/.env; set +a; fi
PY="$REPO_ROOT/.venv/bin/python3"
[ -x "$PY" ] || PY=python3
export PYTHONPATH="$REPO_ROOT"
exec "$PY" -u -m ops.worker
