#!/bin/bash
# 맥미니 ops/.env 의 키·메일 값을 채운다. 값은 화면과 명령줄에 남지 않고 ssh 표준입력으로만 간다.
# Enter 만 누르면 그 항목은 지금 값을 유지한다. 다시 실행해도 된다.
#   ./ops/set_macmini_env.sh [ssh 호스트, 기본 mm]
set -euo pipefail
HOST="${1:-mm}"
ENV_FILE='~/apps/clinic-auto/ops/.env'

payload=""
ask() { # 이름 안내 [plain]
  local value
  if [ "${3:-}" = plain ]; then read -r -p "$2: " value; else read -r -s -p "$2 (입력은 보이지 않음): " value; echo; value="${value// /}"; fi
  if [ -n "$value" ]; then payload+="$1=$value"$'\n'; fi
}

ask ANTHROPIC_API_KEY "Anthropic API 키"
ask OPENAI_API_KEY "OpenAI API 키"
ask GEMINI_API_KEY "Gemini API 키"
ask SEARCHAPI_API_KEY "SearchAPI 키"
ask CLINIC_SMTP_HOST "메일 서버(예: smtp.gmail.com)" plain
ask CLINIC_SMTP_PORT "메일 포트(465 또는 587)" plain
ask CLINIC_SMTP_USER "메일 계정" plain
ask CLINIC_SMTP_PASSWORD "메일 비밀번호 또는 앱 비밀번호"
ask CLINIC_SMTP_FROM "보내는 주소" plain
ask OPS_DIGEST_TO "운영자 알림 받을 주소" plain

printf '%s' "$payload" | ssh "$HOST" "ENV_FILE=$ENV_FILE /usr/bin/python3 -c '
import os, sys
path = os.environ[\"ENV_FILE\"]
new = dict(l.split(\"=\", 1) for l in sys.stdin.read().splitlines() if \"=\" in l)
lines = open(path, encoding=\"utf-8\").read().splitlines()
out, seen = [], set()
for line in lines:
    name = line.split(\"=\", 1)[0]
    if name in new:
        out.append(name + \"=\" + new[name]); seen.add(name)
    else:
        out.append(line)
out += [n + \"=\" + v for n, v in new.items() if n not in seen]
with open(path, \"w\", encoding=\"utf-8\") as f:
    f.write(\"\\n\".join(out) + \"\\n\")
os.chmod(path, 0o600)
print(\"저장 완료:\", len(new), \"개 항목\")
'"
