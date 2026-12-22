#!/bin/bash
# launchd 템플릿 설치·재설치. plist 의 __REPO_ROOT__/__HOME__ 를 이 맥 경로로 채운다.
# 레포 위치가 바뀌면(폴더 이름 변경 등) 다시 실행하면 된다.
#   ./ops/launchd/install.sh                          # 기본: 상시 일꾼 + 시간별 tick(백업) + 아침 요약
#   ./ops/launchd/install.sh pipeline/launchd/com.clinicauto.demand-snapshot.plist   # 다른 템플릿 지정
#   ./ops/launchd/install.sh --uninstall [plist ...]
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEST="$HOME/Library/LaunchAgents"

UNINSTALL=0
if [ "${1:-}" = "--uninstall" ]; then UNINSTALL=1; shift; fi
if [ "$#" -eq 0 ]; then
  set -- ops/launchd/com.clinicauto.worker.plist ops/launchd/com.clinicauto.ops-tick.plist ops/launchd/com.clinicauto.ops-digest.plist
fi

for rel in "$@"; do
  src="$REPO_ROOT/${rel#"$REPO_ROOT"/}"
  label="$(basename "$src" .plist)"
  target="$DEST/$label.plist"
  launchctl unload -w "$target" 2>/dev/null || true
  if [ "$UNINSTALL" = 1 ]; then
    rm -f "$target"
    echo "제거: $label"
    continue
  fi
  mkdir -p "$DEST" "$REPO_ROOT/ops/logs"
  sed -e "s#__REPO_ROOT__#$REPO_ROOT#g" -e "s#__HOME__#$HOME#g" "$src" > "$target"
  plutil -lint -s "$target"
  launchctl load -w "$target"
  echo "설치: $label → $REPO_ROOT"
done
