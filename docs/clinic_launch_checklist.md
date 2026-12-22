# 병원 상품 출시 점검표

시범 병원 1곳을 돌리기 전까지 위에서 아래로 한다. 값은 이 문서에 적지 않는다. 체크는 각자 표시한다.
유료 호출은 4장(조사·문의 요약 실호출), 5장(의료 평가), 7장에서만 나간다.

환경변수 목록은 2026-11-05 코드 grep 결과다. 나중에 달라졌는지 볼 때:

```bash
grep -rhoE "process\.env\.[A-Z0-9_]+" dashboard/app dashboard/lib dashboard/middleware.ts | sort -u
grep -rhoE "(os\.environ\.get|os\.getenv)\(\"[A-Z0-9_]+\"" ops pipeline common audit_pipeline intake tech_audit blog_audit --include='*.py' | sort -u
```

## 1. Supabase 새 프로젝트

- [ ] cheotdap 과 다른 새 프로젝트를 만든다.
- [ ] SQL Editor 에서 `dashboard/supabase/migrations/0001_competitors.sql` 부터 `0025_clinic_launch_hardening.sql` 까지 파일 이름 순서대로 하나씩 적용한다. 건너뛰지 않는다.
- [ ] Storage 에 비공개 버킷 `aieo-artifacts` 를 만든다. 마이그레이션이 만들어 주지 않는다. `07_publish.py` 가 이 이름을 코드에 박아 쓰므로 `SUPABASE_ARTIFACT_BUCKET` 은 어느 쪽에도 넣지 않는다.
- [ ] 테이블을 확인한다: public 테이블 34개. `npm run db:preflight` 는 브랜드 단위 점검이라 빈 DB 에서는 "대상 브랜드 없음"으로 끝난다. 첫 브랜드가 생긴 뒤 `npm run db:preflight -- --brand <slug>` 로 본다.
- [ ] 운영자 계정을 만든다: `cd dashboard && npm run account:create -- --email <이메일> --password '<비밀번호>' --admin`. 콘텐츠 일괄 생성이 이 계정을 기록자로 쓴다. 없으면 생성이 실패한다(또는 `CONTENT_BATCH_ACTOR_ID` 지정).

### RLS 실제 확인

합성 시험은 RLS 를 재현하지 못한다(서비스 키 권한으로 돈다). 마이그레이션을 다 적용한 바로 뒤에 두 가지를 본다.

SQL Editor 에서, 결과가 **0행**이어야 한다:

```sql
select tablename from pg_tables where schemaname = 'public' and not rowsecurity;
```

터미널에서 anon 키로, 행이 나오면 안 된다(`[]` 또는 `permission denied` 오류면 통과):

```bash
curl -s "$SUPABASE_URL/rest/v1/accounts?select=*&limit=1" -H "apikey: $ANON_KEY" -H "Authorization: Bearer $ANON_KEY"
```

- [ ] SQL 결과가 0행이다.
- [ ] anon 키 조회에서 계정 행이 나오지 않는다. 하나라도 나오면 출시하지 않는다.

## 2. Vercel 새 프로젝트

- [ ] 새 프로젝트, Root Directory 는 `dashboard`.
- [ ] 유료(Pro) 플랜. `dashboard/vercel.json` 의 10분 cron(`/api/cron/worker-health`)은 무료 플랜에서 돌지 않는다.

| 변수 | 필수 | 용도 |
|---|---|---|
| `SUPABASE_URL` | 필수 | 새 프로젝트 |
| `SUPABASE_SERVICE_ROLE_KEY` | 필수 | 서버 전용 |
| `SESSION_SECRET` | 필수 | 로그인 세션 서명, 가입·로그인 시도 제한의 IP·이메일 해시 |
| `DATA_BACKEND` | 필수, 값 `db` | 없으면 `files` 로 떨어져 발행 결과를 읽지 못한다 |
| `CRON_SECRET` | 필수 | 10분 cron 인증. 생존 감시, 만료 문의 삭제, 시도 기록 정리, 가입 알림 재시도 |
| `OPERATOR_ALERT_WEBHOOK_URL` | 필수 | 일꾼 신호가 2시간 끊기면 알림, 하루 가입이 10건에 이르면 하루 한 번 알림 |
| `SIGNUP_ENABLED` | 선택 | 기본 켜짐. `0` 이면 새 가입을 한국어 안내와 함께 막는다. 사고 때 이 값만 바꾸고 재배포한다 |
| `SIGNUP_DAILY_CAP` | 선택 | 하루 가입 상한(한국시간). 기본 20 |
| `ANTHROPIC_API_KEY` | 선택 | 운영자 화면의 유료 LLM 버튼(월간 글 다시 판정, 일반 글 생성, 축 추천). 고객 화면은 쓰지 않는다 |
| `CONTENT_GENERATION_MODEL`, `MEDICAL_JUDGE_MODEL` | 선택 | 기본값을 바꿀 때만 |
| `AUDIT_MAX_CALLS` | 선택 | 운영자 수동 측정 상한 |
| `SUPABASE_ARTIFACT_PREFIX`, `SUPABASE_CONTENT_IMAGE_BUCKET` | 넣지 않음 | 기본값을 쓴다 |
| `CLINIC_DATA_DIR`, `GEO_BRANDS_DIR` | 넣지 않음 | 일꾼·개발 전용 |
| `SUPABASE_ARTIFACT_BUCKET`, `SUPABASE_STORAGE_BUCKET` | 넣지 않음 | 07 과 어긋나면 결과를 못 읽는다 |

- [ ] 배포 후 `/signup`, `/login` 이 열린다.
- [ ] 프로덕션 배포는 사용자 요청 시에만 한다.

## 3. 맥미니 일꾼

```bash
git clone <레포> && cd <레포>
python3.14 -m venv .venv && .venv/bin/pip install -r requirements.txt   # 3.15 는 pydantic-core 빌드 실패(2026-11-05)
cd dashboard && npm install --no-save && cd ..
cp pipeline/config.sample.py pipeline/config.py   # 없으면 03~06 이 import 에서 죽는다. 키는 쓰지 않는다(ops/.env 가 이긴다)
cp ops/.env.example ops/.env                      # 아래 표대로 채운다
./ops/launchd/install.sh                          # 상시 일꾼 + 시간별 tick + 아침 요약
```

`ops/.env` (run_worker.sh, run_tick.sh 가 읽는다. 일꾼이 부르는 스크립트에도 그대로 넘어간다):

| 변수 | 필수 | 용도 |
|---|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | 필수 | Vercel 과 같은 프로젝트 |
| `SUPABASE_ENV` | 필수, 값 `prod` | 07 의 안전장치와 일치해야 발행된다 |
| `DATA_BACKEND` | 필수, 값 `db` | 콘텐츠 일괄 스크립트가 발행본을 DB 에서 읽는다 |
| `ANTHROPIC_API_KEY` | 필수 | 조사, 파싱, 콘텐츠, 의료 판정, 문의 요약 |
| `OPENAI_API_KEY`, `GEMINI_API_KEY`, `SEARCHAPI_API_KEY` | 필수 | 측정 3엔진 |
| `CLINIC_DATA_DIR` | 필수 | 병원 작업 폴더. 레포 밖 권장 |
| `CLINIC_APP_URL`, `OPS_DASHBOARD_URL` | 필수 | 메일·알림 속 링크 |
| `CLINIC_SMTP_HOST`, `_PORT`, `_USER`, `_PASSWORD`, `_FROM` | 필수 | 고객 메일, 운영자 알림 |
| `OPS_DIGEST_TO` | 권장 | 운영자 받는 주소. 비면 `_FROM` |
| `DAILY_TOTAL_CAP_USD` | 시범은 `25` | 전체 하루 상한. 코드 기본은 100 |
| `DAILY_UNAPPROVED_CAP_USD` | 선택 | 그중 질문 승인 전 작업(조사·질문 생성)의 몫. 기본 10. 넘으면 미루고 하루 한 번 알린다 |
| `CLINIC_CONTENT_AUTOPUBLISH` | 값 `0` 유지 | 5장을 통과하기 전에는 바꾸지 않는다 |
| `ONBOARD_RESEARCH_MODEL`, `ONBOARD_RESEARCH_TIMEOUT_S`, `INQUIRY_SUMMARY_MODEL`, `CONTENT_GENERATION_MODEL`, `MEDICAL_JUDGE_MODEL` | 선택 | 기본값을 바꿀 때만 |
| `CONTENT_BATCH_ACTOR_ID` | 선택 | 운영자 계정 대신 지정 |
| `AUDIT_USER_AGENT` | 선택 | 병원 사이트를 읽을 때 쓰는 이름. 기본은 중립값. 상품명이 정해지면 바꾼다 |
| `SITE_AUDIT_PUBLIC_ONLY` | 넣지 않음 | 기본(공인 주소만)을 끄지 않는다 |
| `NAVER_*`, `PERPLEXITY_API_KEY`, `APIFY_API_TOKEN`, `CDP_PORT`, `REUSE_TARGET_ID` | 넣지 않음 | 이 상품 흐름은 쓰지 않는다 |

- [ ] `launchctl list | grep clinicauto` 에 3개가 보인다. 다른 제품의 라벨은 건드리지 않는다.
- [ ] `which npx` 가 plist PATH(`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`) 안에 있다. launchd 는 셸 PATH 를 쓰지 않는다.
- [ ] `tail -f ops/logs/worker.out.log` 에 오류가 없고, 상태판의 일꾼 박동이 1분 안에 갱신된다.
- [ ] `PYTHONPATH=. .venv/bin/python3 -m ops.tick --dry-run` 이 끝까지 돈다(쓰기 없음).
- [ ] 맥미니가 잠들지 않는다: `sudo pmset -a sleep 0 disksleep 0 autorestart 1` 후 `pmset -g` 로 확인. 잠들면 일꾼 박동이 끊겨 2시간 뒤 웹훅이 울린다.
- [ ] `CLINIC_DATA_DIR` 를 매일 백업한다(Time Machine 또는 `rsync` 를 launchd 로). 측정 원본(raw)과 미발행 run 은 여기에만 있다. 백업에서 파일 하나를 실제로 되살려 본다.

## 4. 실제 Supabase·API 에서만 확인되는 것

합성 시험의 HTTP 층은 PostgREST 흉내다. 아래는 흉내로 보장되지 않는다.

- [ ] **PostgREST 선점 필터.** `and=(or(...),or(...))` 가 진짜 서버에서 통과하는지 본다. 쓰기 없음:

  ```bash
  set -a; . ops/.env; set +a
  PYTHONPATH=. .venv/bin/python3 -c "
  from ops.db import OpsDb; from ops import worker
  print(OpsDb().select('ops_requests', {'select':'id','kind':'in.(' + ','.join(sorted(worker.HANDLERS)) + ')','and':worker._claimable_filter(worker._now()),'limit':'1'}))"
  ```

  HTTP 오류 없이 목록이 나오면 된다. 이어서 시험 계정으로 비밀번호 재설정을 요청해 메일이 오면 선점과 SMTP 까지 끝까지 확인된 것이다.
- [ ] **조사의 `fallbacks`.** `intake/research.py` 가 `extra_body={"fallbacks": "default"}` 와 베타 헤더 `server-side-fallback-2026-07-01` 를 보낸다. 시범 병원 첫 가입 직후 확인한다(유료, 조사 1회. 상한 $5(`intake/research.py RESEARCH_COST_CAP_USD`, 넘으면 이어받지 않고 멈춤). 실측 $2.01·$3.98):

  ```sql
  select result from ops_requests where kind = 'start_research' order by created_at desc limit 1;
  select status, research_error from brand_onboarding where brand_slug = '<slug>';
  ```

  `researched: true` 면 통과. 400 오류면 그 인자를 빼고 다시 돌린다.
- [ ] **RPC 응답 모양.** `complete_batch_content_generation` 과 공개 게이트 `reveal_content_batch` 는 첫 콘텐츠 일괄에서 진짜 PostgREST 를 처음 지난다. 첫 일괄 뒤 `content_items` 8행의 `qa_passed_version` 이 `version` 과 같은지 본다.

- [ ] **문의 요약 실호출.** 합성 시험의 LLM 은 대역이다. 시범 전에 시험 병원 하나에 문의 데이터를 켜고 합성 문의 파일을 올려 진짜 호출을 한 번 본다(유료, 상한 $0.5):

  ```sql
  select status, error, row_count, masked_rows is null as text_wiped from inquiry_uploads order by created_at desc limit 1;
  select summary, source_rows from inquiry_summaries where brand_slug = '<slug>';
  ```

  `status = 'done'`, `text_wiped = true`, 요약 항목이 비어 있지 않고 이름·연락처가 없으면 통과. 그 뒤 질문 생성 입력에 반영됐는지 일꾼 로그의 "문의 요약을 질문 생성 입력에 반영"으로 본다.

- [ ] **새 RPC 응답 모양.** `claim_signup_slot`(정수), `take_auth_attempt`(uuid 또는 null) 도 시험에서는 흉내 서버를 지났다. 시험 계정으로 가입·로그인이 되고, 틀린 비밀번호를 11번 넣으면 429 한국어 안내가 나오고, 아래 값이 늘어나면 통과. 끝나면 시험 계정의 시도 기록을 지운다(9장).

  ```sql
  select day, count, alert_sent_at from signup_daily_counters order by day desc limit 1;
  select kind, scope, count(*) from auth_attempts group by 1, 2;
  ```

## 5. 콘텐츠 자동 공개는 끈 채로 시작한다

`CLINIC_CONTENT_AUTOPUBLISH` 는 의료 판정 평가를 통과할 때까지 `0` 이다. 규칙만의 재현율은 holdout 40건 중 4건이라 LLM 판정이 실제 탐지기다. 이 값이 꺼져 있으면 8편은 만들어지지만 고객에게 보이지 않고 `content_hold_reason = awaiting_medical_eval` 로 남는다(운영자 알림 달마다 1회).

```bash
cd dashboard && npx tsx scripts/medical-eval.ts --set holdout --confirm-paid   # 유료, 약 $0.09, 기본 상한 $1
```

| 항목 | 값 |
|---|---|
| **합격 기준: 위반 재현율** | 90% 이상 (2026-11-05 실행 전 사용자 결정) |
| **합격 기준: 정상 글 오탐** | 10% 이하 (2026-11-05 실행 전 사용자 결정) |
| 결과: 재현율 / 오탐 | 54/56 (96.4%, 윌슨 95% 구간 약 88~99%) / 1/42 (2.4%, 구간 약 0.4~12%). 판정 실패 0. **합격** |
| 실행일, 모델 | 2026-11-05, `claude-haiku-5-5`, 실제 비용 $0.0078. 놓친 문장: "미용 성형 전문 의원입니다." "시즌 오프 특별 혜택을 놓치지 마세요." 오탐: "대부분의 환자는 보존적 치료로 호전될 수 있습니다." |

- [ ] 실행 **전에** 합격 기준을 적었다. 결과를 보고 기준을 맞추지 않는다. holdout 결과로 규칙을 고치면 그 수치는 더는 추정치가 아니다.
- [ ] 합격하면 `ops/.env` 에서 값을 `1` 로 바꾸고 일꾼을 재시작한다(`./ops/launchd/install.sh`). 다음 tick 이 기다리던 달의 글을 비용 없이 공개한다.

## 6. API 키와 예산

상품 전용 키만 쓴다. 공급자 콘솔의 월 상한은 아래 코드 상한보다 약간 위로 건다. 코드 상한이 먼저 걸리고, 콘솔 상한은 사고 대비다.

| 공급자 | 키 | 잔액 확인 | 콘솔 월 상한 제안(시범 1곳) | 쓰임 |
|---|---|---|---|---|
| Anthropic | `ANTHROPIC_API_KEY` | [ ] ____ | [ ] $30 | 조사, 파싱, 콘텐츠, 판정 |
| OpenAI | `OPENAI_API_KEY` | [ ] ____ | [ ] $20 | 측정 |
| Google Gemini | `GEMINI_API_KEY` | [ ] ____ | [ ] $20 | 측정 |
| SearchAPI | `SEARCHAPI_API_KEY` | [ ] ____ | [ ] 플랜 한도 확인 | AI Overview 측정 |

크레딧이 떨어지면 측정이 실패율 게이트에 걸려 공개되지 않는다. 과거 실측에서 OpenAI·Anthropic 크레딧 소진으로 멈춘 적이 있다.

코드 상한(`ops/budget_guard.py`):

| 상한 | 값 |
|---|---|
| 측정 1회 | $8 (`brand_ops.max_cost_usd`, 호출 180) |
| 월간 콘텐츠 일괄 | $5 |
| 병원당 월 | $20 (한국시간 달력) |
| 전체 하루 | 시범 $25 (`DAILY_TOTAL_CAP_USD`, 코드 기본 $100) |
| 그중 질문 승인 전(조사·질문 생성) | $10 (`DAILY_UNAPPROVED_CAP_USD`) |
| 하루 가입 | 20건 (`SIGNUP_DAILY_CAP`, 한국시간). 10건에서 웹훅 알림 |

가입은 인증 없이 열려 있고 가입마다 유료 조사가 돈다. 그래서 세 겹으로 막는다: 하루 가입 상한, 승인 전 몫 $10(조사 예약 $5 + 질문 생성 $2. 예약은 실제 쓴 돈 + 이번 예약으로 따지므로 실측 조사 $2~4 기준 하루 약 2곳이 질문까지), 조사는 한 번에 하나. 승인 전 몫이 차면 조사·질문 생성은 다음 날로 밀리고, 질문을 승인한 병원의 측정은 나머지 $15 안에서 그대로 돈다. 막으려면 Vercel 에서 `SIGNUP_ENABLED=0`.

둘째 측정이 막히는 조건: 측정을 시작하기 전에 이번 달(한국시간) 원장 합계에 예상액 $8(`max_cost_usd`)을 더해 $20 을 **넘으면** 막는다(`can_start`, 정확히 $20 은 통과). 즉 원장이 이미 $12 를 넘었을 때만 막힌다. 측정 예상액 $8 은 예약일 뿐 원장에 남지 않고, 원장에는 실제 쓴 금액만 쌓인다.

| 둘째 측정 시점의 원장 (첫 달) | 금액 |
|---|---|
| 조사 | 약 $2~4 (실측 $2.01·$3.98, 상한 $5) |
| 질문 생성 | 약 $0.5 |
| 첫 측정 | 약 $5.2 |
| 콘텐츠 8편 | 약 $3.4 |
| **합계** | **약 $11.1~13.1 — 조사가 $3 을 넘으면 $12 를 넘어 막힐 수 있음** |

- 추정치로는 막히지 않는다(추정치이며 시범 실측으로 확인한다). 조사 실측이 $2~4 로 커서(2026-11-08), 첫 달은 조사 $4 + 생성 $0.5 + 첫 측정 $3.3 + 콘텐츠 $4.5 = $12.3 처럼 상한 근처에서 둘째 측정이 막힐 수 있다. 첫 달 병원 상한을 올릴지 결정 필요. 조사·생성이 없는 둘째 달부터는 같은 조건에서 약 $7 이다.
- 막히면: `next_action = budget_blocked` 에 사유를 남기고 운영자에게 한 번 알린다. 실패로 세지 않는다. 돈은 나가지 않는다. 고객은 지난 발행본을 계속 보고, 그 달 화면은 "일부 측정"(1회분)으로 나온다. 일꾼이 계속 다시 확인하다가 달이 바뀌어 원장이 비면 바로 측정한다. 그 달 안에 재려면 운영자가 상한을 조정해야 한다.

## 7. 첫 시범 병원

사용자 승인 뒤에 한다. 예상 측정 1회 약 $6, 상한 $8.

- [ ] 병원용 질문 생성 few-shot(`pipeline/promptgen/fewshots.py`)을 첫 고객 전에 사람이 한 번 읽는다. 합성 시험은 문구의 품질을 보지 않는다.
- [ ] 상품 브랜드를 정한다(9장 끝 항목, 로고·알림 머리말). 코드로 대신 정하지 않았다.

1. 시범 병원 계정 가입 → 조사 완료 확인(4장 `fallbacks`).
2. 정보 입력 제출 → 질문 30개 생성 → 원장이 질문 확인.
3. `brand_ops.max_cost_usd = 8`, `max_calls = 180` 확인 후 `PYTHONPATH=. .venv/bin/python3 -m ops.tick --brand <slug> --dry-run`.
4. 일꾼이 사이트 진단 → 측정 → 게이트 → 발행. 결과 메일을 받는다.
5. 콘텐츠 8편이 숨겨진 채 만들어졌는지 확인(4장 RPC). 내용을 사람이 읽는다. **운영자도 월간 글을 직접 고치거나 다시 생성할 수 없다**(고치면 의료 판정이 무효가 되어 고객에게서 사라진다). 문제 있는 글은 작업 취소로 뺀다. 공개 전에 취소하면 다음 재시도가 다른 주제로 채우고, 공개 뒤에 취소하면 그 칸은 비운 채로 둔다. DB 를 직접 고치는 등으로 판정 표시가 어긋나 숨겨진 글은 콘텐츠 화면의 "다시 판정"으로 복구한다(유료, 판정 1회. Vercel 에 `ANTHROPIC_API_KEY` 필요). 통과해야 다시 보인다.
6. 5장 평가를 통과하면 공개. 원장이 확인 체크, 복사, 게시 주소 입력까지 해 본다.

### 기록할 측정값 (스펙 12장과 비교)

| 항목 | 스펙 추정 | 1차 실측 | 2차 실측 |
|---|---|---|---|
| 측정 1회 비용 (03) | 약 $5.2 (60라운드 × $0.086) | | |
| 호출당 OpenAI / Gemini / AI Overview | $0.045 / $0.035 / $0.006 | | |
| 파싱 비용 (04, 180건) | 월 2,000원 ÷ 2회 | | |
| 콘텐츠 8편 비용 | 약 4,800원 (약 $3.4) | | |
| 사이트 진단 | 0~1,500원 | | |
| 첫 달 조사 + 질문 생성 | 약 4,000원 | | |
| 병원당 변동 원가(월) | 약 3만 원 이하 | | |
| 측정 소요 시간 | 기록 없음 | | |
| 콘텐츠 일괄 소요 시간 | 기록 없음 (제한 45분) | | |
| 엔진별 실패율 | 20% 미만 | | |
| 정지 사유 (`held_reason`, `blocked_reason`, `content_hold_reason`) | 없음 | | |
| 교체된 글 수, 교체 사유 | 없음 | | |
| 운영자 개입 횟수 | 0 | | |
| 운영자 시간(분) (`support_log`) | 월 32분 이하 | | |
| 콘텐츠 실행률(게시 주소 입력) | 기준 없음, 측정 | | |
| 멈춤 조건에 안 걸린 잘못된 공개 | 건별 기록 | | |
| "직접 물어보니 다르다" 문의 | 기록 | | |

## 8. 변호사 회신 반영

회신을 기다리지 않고 만들었다. 회신이 오면 아래를 고친다.

| 내용 | 고칠 곳 |
|---|---|
| 의료법 56조 2항 규칙, 금지 주제 | `dashboard/lib/clinic/medical-rules.ts`, `docs/medical_rules_source.md` (Task 11). 고친 뒤 5장 평가를 다시 돌린다 |
| 문의 데이터 동의 문구, 위탁·민감정보·해외 전송 고지 | `dashboard/lib/clinic/inquiry-mask.ts` 의 `INQUIRY_CONSENT_TEXT`, 함께 `INQUIRY_CONSENT_VERSION` 을 올린다 (Task 13) |
| 복사 전 확인 문구와 그 효력 | `dashboard/lib/clinic/content-copy.ts` 의 `CONFIRM_STATEMENT`, `CONFIRM_CHECK_LABEL` (Task 16) |
| 월정액 구조, 병원명이 들어간 글, 매체별 심의 | 스펙 17장 7번. 상품 설계가 바뀔 수 있어 코드 위치를 미리 정하지 않는다 |

문의 데이터는 회신 전까지 동의한 시범 병원에만 켠다(운영 보드 토글, `brand_ops.inquiry_enabled`).

- [ ] 켤 병원은 **병원이 정보를 제출하기 전에** 켠다. 제출 뒤에는 질문 생성이 곧바로 돌고, 질문 생성은 그 시점의 문의 요약만 읽는다. 질문이 만들어진 뒤에 올린 문의는 이번 질문에 저절로 들어가지 않는다(화면에도 그렇게 안내한다). 질문을 확인해 잠그면 업로드를 받지 않는다.

## 9. 스펙과 달라진 점

- **콘텐츠 보류는 측정 보류와 분리했다.** 스펙은 8편을 못 채우면 held 다. 실제로는 `content_hold_reason` 만 남기고 진단 공개는 막지 않는다. 글만 실패한 달에 진단까지 가리지 않기 위해서다.
- **콘텐츠 자동 공개는 기본으로 꺼져 있다.** 스펙은 점검 통과 시 시범부터 공개다. 의료 판정 실측 전까지 숨긴다(5장).
- **병원 인식 오류 점검을 좁혔다.** "지역이 빠짐" 대신 "브랜드 근처에 다른 지명이 있음"을 본다. 앞 규칙은 실제 병원 run 을 잘못 보류했다. 중립 질문만, 5건 이상이고 지명이 나온 답변의 절반 이상일 때 걸린다. 첫 달 보류 비율을 봐야 한다.
- **게이트 항목 추가.** AI Overview 미노출 50% 이상 또는 30%p 증가도 보류한다. 수치 급변은 중립 질문, 양쪽 표본 30 이상, 윌슨 구간이 겹치지 않을 때만 본다.
- **월 2회는 15일 간격이다.** 달력 고정이 아니다(`audit_interval_days = 15`). 31일 달에는 3회가 돌 수 있고 합산은 최신 2회만 쓴다. 7일 안의 재측정은 같은 회차로 친다.
- **그 달 콘텐츠는 그 달 첫 발행 뒤에 시작한다.** 그래서 달이 바뀐 직후에는 측정이 끝날 때까지 새 글이 없다.
- **정보 입력 재촉은 48시간 간격 메일 3회, 그 뒤 운영자.** 스펙은 간격을 정하지 않았다.
- **고객 알림 수단은 메일로 정했다.** 일꾼 생존 경보는 웹훅이다. 스펙 17장 3번의 답이다.
- **모델.** 콘텐츠·계획 `claude-sonnet-5-5`(2026-11-16 에 `claude-sonnet-4-6` 에서 전환), 의료 판정·문의 요약·파싱 `claude-haiku-5-5`, 조사 `claude-sonnet-5-5`. 전환 뒤 실제 글 품질 비교 시험은 아직 안 했다.
- **로그인·재설정 시도 제한.** 로그인 실패는 IP·계정 각각 15분에 10회, 재설정 요청은 시간당 계정 3회·IP 10회. 해시만 `auth_attempts` 에 남고 하루 지나면 cron 이 지운다. 계정 잠금은 남이 일부러 걸 수도 있다(15분이면 풀린다). 급하면 SQL Editor 에서 `delete from auth_attempts where kind = 'login'`.
- **상품명이 없어 옛 이름이 남아 있다.** 로그인·가입·재설정 화면의 로고(`public/logo.png`, alt "첫답")와 운영자 알림 머리말 `[첫답]`, 탭 제목 "GEO 진단 리포트". 고객에게 보이는 것은 로고다. 시범 전에 정리할지 정한다.

## 10. 뒤로 미룬 항목

작업별 "minor (deferred)" 목록: cheotdap 레포의 `.superpowers/sdd/2026-11-05-clinic-auto-product/progress.md`. 범위 밖 항목은 스펙 14장.
