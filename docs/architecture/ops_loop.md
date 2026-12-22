# 운영 루프 — 상태판 하나, 일꾼 하나, 큐 하나

**작성일**: 2026-09-02
**목적**: 고객사 5곳 관리를 "사람이 기억해서 다음 명령을 치는" 방식에서
"DB 상태를 보고 일꾼이 다음 일을 하고, 사람은 상태판 버튼만 누르는" 방식으로 바꾼다.

## 구성

| 조각 | 위치 | 역할 |
|---|---|---|
| 상태 정본 | Supabase `brand_onboarding`(0021) + `brand_ops`(0022) | 온보딩 단계 + live 이후 사이클·다음 동작 |
| 요청 큐 | Supabase `ops_requests`(0022) | 상태판 버튼이 남기는 요청. 일꾼이 다음 tick 에 집어 간다 |
| 작업 기록 | Supabase `ops_events`(0022) | 운영자 전용 기계 로그(고객 비노출; 고객용은 `brand_work_logs`) |
| 상시 일꾼 | `ops/worker.py` (launchd KeepAlive) | 5초마다 큐 선점(`HANDLERS`), 60초마다 heartbeat·tick |
| tick | `ops/tick.py` (상시 일꾼이 60초마다, launchd 매시 10분은 백업. 잠금으로 동시 1회) | 상태별 다음 동작 실행 + `brand_ops.next_action` 갱신 |
| 예산 상한 | `ops/budget_guard.py` + `spend_ledger` | 유료 사이클 시작 전 확인, 끝나면 실제 비용 기록 |
| 생존 감시 | `dashboard/app/api/cron/worker-health` (Vercel cron 10분) | heartbeat 2시간 끊기면 웹훅 알림(6시간당 1회) |
| 상태판 | `dashboard/app/page.tsx` (admin 로그인 시 루트) | 브랜드별 단계·다음 자동 동작·내가 눌러야 할 버튼 |
| 아침 요약 | `ops/tick.py --digest` (launchd 매일 08:30) | 사람이 할 일·막힘·최근 오류를 알림+메일로 |

화면(Vercel)과 일꾼(로컬)은 서로 직접 부르지 않는다. 둘 다 위 테이블만 읽고 쓴다.
그래서 일꾼을 나중에 클라우드로 옮겨도 화면은 그대로다.

## 상태 → 동작 표

`ops/tick.py tick_brand()` 와 같아야 한다. 코드는 `brand_ops.next_action` 값이고,
★ 표시는 상태판이 "내가 할 일"로 띄우는 코드(`HUMAN_ACTIONS`, 화면·일꾼 양쪽에 같은 집합).

| 온보딩 상태 | 일꾼이 하는 일 | next_action |
|---|---|---|
| created / researching | 기다림 (`onboard.ts` 가 research 실행) | wait_research |
| research_failed | — | ★ research_failed |
| awaiting_customer | 기다림. 48h 넘게 답이 없으면 48h 간격으로 고객 재촉 메일(`info_needed`, 최대 3회). 그래도 없거나 메일을 못 보내면 사람에게 | wait_customer / ★ remind_customer |
| submitted / operator_confirming | — (운영자가 `/<slug>/onboarding/confirm` 에서 확정) | ★ confirm_design |
| generating | `onboard-generate.ts` 실행 → prompts_review | generating |
| prompts_review | 고객이 대시보드의 '확인했습니다'를 눌러야 `audit_ready` (explicit, `prompts_locked_at` 저장 → 이후 질문 수정 409). 자동 승인 없음. `prompts_review_started_at` 기준 2일·5일째 고객 재촉 메일 각 1회, 7일째 운영자 알림 1회 (`ops_events` 로 멱등) | prompts_review |
| audit_ready / auditing | 로컬에 미발행 완료 run 이 있으면 **채택**(04~06만), 없으면 **새 측정**(03~06). 예산·질문 점검을 통과해 시작하면 → auditing, 끝나면 → gate | auditing |
| gate | 공개 게이트 평가(첫 측정만 거치는 잠깐의 상태). 통과 → 발행(07) → live + 결과 메일, 걸리면 → held. 여기서 죽으면 다시 재지 않고 `last_audit_run_id` 평가부터 잇는다 | gate |
| held | 아무것도 안 함(측정·재알림 없음). 사람이 공개 또는 폐기(`release_hold`) | ★ held |
| audit_ready / live (측정 전) | searchapi 크레딧이 (호출 수 × 2) 보다 적거나 키가 거부되면 시작하지 않음. 실패로 안 세고 한 번 알림, 1시간마다 재확인 | ★ engine_credit_low |
| live | `cycle_enabled` 이고 `next_audit_at` 지났으면 재측정→게이트→발행, 아니면 대기. 재측정 중에도 live 유지(대시보드를 가리지 않는다). 걸리면 → held, 고객은 지난 발행본을 계속 본다. 측정은 끝났는데 평가·발행 전에 멈춘 run 이 있으면 다시 재지 않고 잇는다 | wait_cycle / paused |
| (any) blocked_reason 있음 | 아무것도 안 함 (held 가 먼저다) | ★ blocked |

유료 단계는 `audit_pipeline.run._run_geo` 를 그대로 쓴다(체크포인트·비용 게이트·brand lock).
일꾼이 더한 것은 두 가지다.

- `geo_cfg.adopt_run_id`: 이미 끝난 run 을 03 체크포인트로 채택(02가 손편집 prompts.csv 를 채택하는 것과 같은 정책).
- 새 사이클 시작 전 지난 사이클의 `geo.*` 성공 체크포인트를 `.audit_state.json.history` 로 옮긴다
  (입력 해시가 같으면 "이미 성공"으로 건너뛰기 때문). 실패/실행중 체크포인트가 있으면 건드리지 않는다.

실행 상한은 `brand_ops.max_calls` / `max_cost_usd` (기본 180콜 / $8). 상태판 `set_limits` 요청으로 바꾼다.
상태 전이를 한 곳(tick·일꾼)에서 `next_action` 도 그 상태의 기본값으로 바로 맞춘다(상태판이 한 tick 늦지 않게).
tick 은 하루 한 번 24시간 지난 `auth_attempts`·`signup_attempts` 를 지운다(Vercel cron 과 같은 기한).
운영자 알림(`notify.alert_operator`)은 `OPERATOR_ALERT_WEBHOOK_URL` 웹훅과 메일 둘 다 시도한다.
실패한 브랜드는 1시간 뒤 다시 시도하고(`retry_wait`), 연속 3회 실패하면 `blocked_reason` 이 채워지고 운영자에게
바로 한 번 알리며, 사람이 `unblock` 을 누를 때까지 자동 재시도하지 않는다(unblock = 다음 1회 `--force`).
force 1회권은 `_run_geo` 직전에 DB 에서 지운다. 그 뒤 프로세스가 죽으면 재시작은 `running` 체크포인트에서 막힌다.

### 엔진 점검과 엔진 실패 (2026-11-08, 첫 시범 QA A1·A2·C15)

- 측정 전(`engines_ready`, `ops/engine_preflight.py`): 엔진에 searchapi 가 있으면 무료 계정 API `GET /api/v1/me` 의
  `remaining_credits` 를 본다. 확인 자체가 실패하면 막지 않는다. 03 은 429 로 끝난 호출이 한 엔진에서 3번 연달아면
  (문구에 credit 이 있으면 즉시) 그 엔진을 회로차단해 나머지 호출을 건너뛴다.
- 측정 뒤(`engine_failures`): manifest 에서 커버리지 미달 엔진, 요청했는데 run 에 없는 엔진을 찾는다. 하나라도 있으면
  **자동 발행하지 않는다.** 크레딧·키 원인이거나 연속 3번째면 held(`held_reason` 이 `엔진 실패:` 로 시작) + 알림,
  429·일시 오류면 바로 알리고 1시간 뒤 같은 run 을 잇는다(성공한 호출은 다시 부르지 않는다).
- 운영자 선택(보류 중에도 받는 `run_audit` 요청 `payload.mode`):
  `resume_failed` = 같은 run 재개, `publish_partial` = 같은 run 을 성공 엔진만으로 마저 집계해 이번 달만 발행
  (`audit_runs.engines`·`notes`, `publish.partial_engines:<run_id>` 이벤트에 남는다. `brand_ops.engines` 는 그대로).
  엔진 실패 보류에는 `release_hold` 의 공개·재점검을 거절한다. 폐기는 실패 체크포인트도 history 로 옮긴다.
- 엔진 목록을 바꿔도(`set_limits` engines, 보드의 "측정 엔진 바꾸기") 실패로 멈춘 run 이 새 목록을 모두 쟀으면 새 run 대신
  그 run 을 잇는다(`resumable_failed_run`). 03 `--budget-usd` 는 그 run 의 **누적** 상한이다.

### 공개 게이트 (`ops/gate.py`)

사람의 검수 대신 측정 결과가 고객에게 보이기 전에 통과해야 하는 자동 점검이다. `evaluate_measurement_gate` 는 파일만
읽고(DB·네트워크 없음) 필요한 파일을 못 읽으면 막는다(`gate input unreadable`). 아래 중 하나라도 걸리면 보류한다.

- 엔진별 실패율 20% 이상. 실패 = 계획 호출 − 쓸 수 있는 응답 − AI Overview 미노출. 안 돈 호출·검색 불가 답변도 실패다.
  searchapi 의 `empty` 는 AI Overview 가 안 뜬 것이라 실패가 아니며 따로 센다(03 의 커버리지 판정도 같다).
  본문을 가져오다 실패한 호출(page_token)은 `empty` 가 아니라 `error` 다.
- AI Overview 미노출 50% 이상, 또는 지난 발행 run 보다 30%p 이상 증가. 실측 기준 0~12% 라 수집 문제로 본다.
- 브랜드 언급률이 지난 발행 run 과 달라짐. 중립(NEUTRAL) 질문만, 양쪽 run 에 다 있는 엔진만 본다(전체·엔진별). 윌슨 95% 구간이
  겹치지 않으면 오차 범위 밖이다. 양쪽 표본 30 이상일 때만, 지난 run 이 로컬에 없으면 비교를 건너뛰고 `gate.evaluated` 이벤트
  notes 에 적는다. 첫 측정은 비교가 없다.
- 병원 인식 오류. 중립 질문 답변에서 브랜드 언급 앞뒤 80자(같은 줄) 안에 지명(`ops/korean_places.py`)이 나오는데 `location_tiers` 지역도,
  그 지역을 품는 시·도도 없는 답변이 5건 이상이고 지명이 나온 답변의 절반 이상. 지역을 말하지 않은 답변은 증거로 치지 않는다.
  브랜드·경쟁사 이름은 지우고 본다(이름 속 지명은 위치가 아니다). 설정 지역이 전부 사전에 없으면 시·도를 몰라 이 점검을 건너뛰고 notes 에 적는다.
- run 비용(03 + 04)이 `MEASURE_CAP_USD` 초과.

보류되면 `brand_ops.held_reason`(운영자 전용, 고객 화면에 안 나감)을 쓰고, 상태를 held 로 옮기고, 운영자에게 run 당 한 번 알린다.
어디서 왔는지는 `gate.held:<run_id>` 이벤트 payload `origin`(first/live)에 남는다. 첫 측정 병원의 고객 화면은 gate·held 모두
"결과를 확인하고 있습니다"만 보여 준다. 보류 중에는 `run_audit`·`postprocess_publish` 요청도 거절한다.

`release_hold` 요청(brand lock 안에서 처리, 잠겨 있으면 미룸)의 `payload.action`:

- `publish`(기본): 보류된 run 을 발행하고 live. 이미 발행된 run 이면 07 을 다시 부르지 않는다. 일반 발행과 같이 결과 메일이 나간다.
- `discard`: run 에 `.gate_discarded` 표시를 남겨 다시 채택되지 않게 한다. 발행본이 있으면 live 로, 없으면 audit_ready 로 간다
  (다음 tick 이 예산 점검을 거쳐 새로 측정한다). `next_audit_at` = 지금 + 주기.
- `recheck`: 보류 중인 run 에 공개 점검을 다시 돌린다(`tick.gate_locked`). 통과하면 발행·live, 아니면 새 사유로 계속 보류.
  병원 운영 보드(`dashboard/components/clinic/AdminClinicBoard.tsx`, `/api/admin/clinics/[brand]/hold`)의 "재점검" 버튼.

발행 뒤 고객 메일은 `results_ready` 를 run 당 한 번 보낸다(`results_ready.mailed:<run_id>` 이벤트). `report_due_run_id` 는 이제
"결과 메일이 아직 안 나간 run" 이다. 메일이 실패하면 값이 남아 다음 tick 이 다시 시도하고 운영자에게는 한 번만 알린다.

### 일꾼 밖에서 끝난 run

대시보드 버튼이나 수동 실행으로 성공한 run 은 일꾼이 `last_audit_run_id` 를 받아 적지 못했으므로 끝난 사이클로 치지 않는다
(`reset_geo_checkpoints` 가 체크포인트를 남긴다). 다음 사이클의 `_run_geo` 는 성공 체크포인트를 건너뛰어 돈을 쓰지 않고 그 run 을 돌려준다.
아직 발행되지 않았으면 게이트를 거쳐 발행하고, 이미 발행됐으면 다시 평가·발행하지 않고 기록만 맞춘다. 어느 쪽이든 `next_audit_at` 이
지금부터 한 주기 뒤로 밀려 다음 실제 측정이 그만큼 늦어진다.

### 예산 상한 (`budget_guard.can_start`)

사이클 시작 전에 `max_cost_usd` 를 예상액으로 지금까지의 지출에 더해 본다. 1회 $8, 병원당 월 $20,
전체 하루 `DAILY_TOTAL_CAP_USD`(기본 $100). 월·일 경계는 한국시간이다. 원장을 읽지 못하면 막는다.
막히면 `next_action = budget_blocked` 에 사유를 남기고 운영자에게 한 번 알린다. 실패로 세지 않는다.

### 상시 일꾼의 요청 처리

`start_research`·`send_password_reset`·`process_inquiries`·`release_hold`·`generate_content` 는 tick 이 아니라
상시 일꾼이 처리한다. 조건부 PATCH 로 선점하고, 선점이 15분 넘게 갱신되지 않으면 다시 가져간다. 핸들러가 살아
있는 동안은 60초마다 연장한다. 최대 3회 시도한다. `ops_requests.payload` 의 토큰은 성공·최종 실패 때 지운다.
`HANDLERS` 에 없는 종류는 선점하지 않고 pending 으로 둔다.

## 사람이 누르는 버튼 (ops_requests.kind)

| 버튼 | kind | 일꾼이 하는 일 |
|---|---|---|
| 재점검 / 공개 해제 / 폐기 | release_hold | 공개 게이트 참고. 상시 일꾼이 처리 |
| (쓰지 않음, 호환용) | report_sent | `report_due_run_id` 비움. 사람 단계 아님, 결과 메일이 자동으로 나간다 |
| 리마인드 보냈음 | reminder_sent | `last_reminder_at` 기록 |
| 막힘 해제 | unblock | 실패 카운트 0, `force_next=true` |
| 지금 측정 | run_audit | 즉시 새 측정→발행 (상한 안에서) |
| 실패 엔진만 재개 / 이번 달만 성공 엔진으로 발행 | run_audit (`mode=resume_failed`/`publish_partial`) | 엔진 실패 보류에서만. 같은 run 을 잇는다 |
| 측정 엔진 바꾸기 | set_limits (`engines`) | 03 API 엔진만 받는다 |
| 로컬 run 발행만 | postprocess_publish | 미발행 run 채택 → 04~07. 없으면 실패로 기록(새 측정으로 넘어가지 않음) |
| 정기 재측정 멈춤/재개 | pause_cycle / resume_cycle | `cycle_enabled` |
| (API 전용) | set_limits | max_calls / max_cost_usd / audit_interval_days / next_audit_at |

## 여전히 사람이 하는 일

카톡 발송(API 없음), 고객 답변을 보고 측정 설계 확정, 사이트 수정 권한 협상, 조사 실패 재시도, 공개 보류된 결과의 공개·폐기.

## 운영

```bash
# 설치 (1회). 먼저 ops/.env.example 을 ops/.env 로 복사해 채운다
./ops/launchd/install.sh

# 수동
PYTHONPATH=. .venv/bin/python3 -m ops.tick --dry-run     # 계획만
PYTHONPATH=. .venv/bin/python3 -m ops.tick --brand x     # 한 브랜드
PYTHONPATH=. .venv/bin/python3 -m ops.tick --digest --no-send

# 로그
tail -f ops/logs/tick_$(date +%F).log
tail -f ops/logs/worker.out.log
```

전제: `dashboard/supabase/migrations/0022_brand_ops.sql`·`0024_clinic_auto.sql` 이 운영 DB에 적용돼 있어야 한다.
Vercel 환경변수 전체와 설치 순서는 `docs/clinic_launch_checklist.md`.
없으면 상태판은 "아직 쓸 수 없음" 안내만 띄우고, 일꾼은 첫 select 에서 실패한다.

## 폐기된 것

- `audit_pipeline/launchd/com.clinicauto.audit.plist` 의 `intake_*.json` 기반 브랜드 발견은 이 루프로 대체된다
  (메일 인테이크 흐름 자체가 2026-09-01 폐기). tech/blog 재진단은 아직 이 루프에 없다(온보딩 스킬이 1회 수행).
- `docs/PERIODIC_OPERATIONS_PLAN.md`(2026-06-24)는 당시 브랜드 기준의 스냅샷이다.
