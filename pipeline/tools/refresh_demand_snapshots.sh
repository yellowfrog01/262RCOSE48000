#!/bin/bash
# 실검색량 스냅샷 정기 갱신 — 회전 패널/측정 사이클과 같은 주기로 돈다.
#
# 왜 주기를 맞추나: 검색광고 API 는 시계열을 주지 않아서 추세를 우리 스냅샷 차분으로
# 만든다. 즉 **스냅샷 간격이 곧 추세의 해상도**다. 측정 사이클(월 1회)과 어긋나면
# 추세와 지표가 다른 시간축에 놓여 DiD 해석이 흐트러진다.
# docs/PERIODIC_OPERATIONS_PLAN.md 의 Cycle C(매월 1일 03:00)에 맞춘다.
#
#   pipeline/tools/refresh_demand_snapshots.sh            # 전 브랜드
#   pipeline/tools/refresh_demand_snapshots.sh slug1 slug2 # 지정 브랜드만
#
# 재실행 안전: 같은 날 두 번 돌아도 이력은 하루 1건으로 덮어쓴다(update_history).

set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
PY=.venv-research/bin/python3
TOOL=pipeline/tools/mine_keyword_volume_to_brand.py
HINTS="${DEMAND_MAX_KEYWORDS:-100}"

[ -x "$PY" ] || { echo "✗ $PY 없음"; exit 1; }

# 자격증명이 없으면 브랜드를 돌기 전에 멈춘다 — N번 401 을 반복해봐야 소용없다.
if ! $PY "$TOOL" --check >/dev/null 2>&1; then
  echo "✗ 검색광고 자격증명 실패. 진단: $PY $TOOL --check"
  exit 2
fi

LIST=pipeline/demand_snapshot_brands.txt
if [ "$#" -gt 0 ]; then
  SLUGS=("$@")
elif [ -f "$LIST" ]; then
  # 활성 브랜드 목록(주석·빈 줄 제외). 추세는 반복 측정하는 브랜드에서만 의미가 있다 —
  # 한 번 찍고 끝나는 prospect_* 179곳까지 긁으면 안 쓸 이력만 쌓인다.
  SLUGS=()
  while IFS= read -r line; do
    line="${line%%#*}"; line="$(echo "$line" | tr -d '[:space:]')"
    [ -n "$line" ] && SLUGS+=("$line")
  done < "$LIST"
else
  SLUGS=()
  for cfg in brands/*/brand_config.json; do
    [ -f "$cfg" ] || continue
    d=$(dirname "$cfg")
    [ -f "$d/keywords.json" ] && SLUGS+=("$(basename "$d")")
  done
fi

[ "${#SLUGS[@]}" -gt 0 ] || { echo "✗ 대상 브랜드 0곳 ($LIST 확인)"; exit 1; }

echo "════ 실검색량 스냅샷 $(date '+%Y-%m-%d %H:%M') · 대상 ${#SLUGS[@]}곳 · 힌트 ${HINTS} ════"
ok=0; fail=0
for slug in "${SLUGS[@]}"; do
  cfg="brands/$slug/brand_config.json"
  [ -f "$cfg" ] || { echo "SKIP $slug (config 없음)"; continue; }
  echo "──── $slug"
  if $PY "$TOOL" "brands/$slug" --max-keywords "$HINTS" --yes 2>&1 | tail -3; then
    ok=$((ok + 1))
  else
    fail=$((fail + 1))
    echo "  ⚠️ $slug 실패 (계속 진행)"
  fi
done
echo "════ 완료: 성공 $ok · 실패 $fail ════"
